use crate::{
    auth::{AttemptLimit, Config, Principal, Sessions, header_value, random_token},
    operation::{self, Run},
    package::{Deployment, Policy, asset_bytes, hash},
    store::Store,
    telemetry::{Telemetry, typed_value},
};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, HeaderValue, Request, StatusCode, header},
    middleware::{self, Next},
    response::{
        IntoResponse, Response, Sse,
        sse::{Event as SseEvent, KeepAlive},
    },
    routing::{get, patch, post},
};
use chrono::{DateTime, Utc};
use futures_util::stream;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    convert::Infallible,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore, watch};
use tokio::time::{self as tokio_time, Interval, MissedTickBehavior};
use tower_http::services::{ServeDir, ServeFile};
use url::form_urlencoded::Serializer;

const BACKEND: &str = "axum-tokio";

pub struct App {
    deployment: Arc<Deployment>,
    config: Config,
    telemetry: Telemetry,
    store: Store,
    sessions: Sessions,
    login_limit: AttemptLimit,
    pin_limit: AttemptLimit,
    verification_slots: Semaphore,
    command_limit: AttemptLimit,
    command_lock: Mutex<HashMap<String, Run>>,
    stream_slots: Arc<Semaphore>,
    shutdown: watch::Sender<bool>,
    snapshot: Value,
}

impl App {
    pub fn new(
        deployment: Arc<Deployment>,
        config: Config,
        telemetry: Telemetry,
        store: Store,
    ) -> Arc<Self> {
        let snapshot = dashboard_snapshot(&deployment);
        Arc::new(Self {
            deployment,
            config,
            telemetry,
            store,
            sessions: Sessions::default(),
            login_limit: AttemptLimit::new(),
            pin_limit: AttemptLimit::new(),
            verification_slots: Semaphore::new(2),
            command_limit: AttemptLimit::new(),
            command_lock: Mutex::new(HashMap::new()),
            stream_slots: Arc::new(Semaphore::new(64)),
            shutdown: watch::Sender::new(false),
            snapshot,
        })
    }

    pub fn close_streams(&self) {
        self.shutdown.send_replace(true);
    }

    async fn active(&self) -> ApiResult<()> {
        match self.store.active(&self.deployment).await {
            Ok(true) => Ok(()),
            Ok(false) => Err(ApiError(
                StatusCode::CONFLICT,
                "DEPLOYMENT_VERSION_CHANGED",
                "A different published version is active.",
            )),
            Err(_) => Err(ApiError::unavailable()),
        }
    }

    async fn principal(&self, headers: &HeaderMap, csrf: bool) -> ApiResult<Principal> {
        let principal = self.sessions.principal(headers).await.ok_or(ApiError(
            StatusCode::UNAUTHORIZED,
            "SESSION_REQUIRED",
            "Sign in to open this runtime.",
        ))?;
        if csrf && !principal.csrf_valid(headers, &self.config) {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "CSRF_INVALID",
                "Invalid request origin or CSRF token.",
            ));
        }
        Ok(principal)
    }

    async fn authorized(&self, headers: &HeaderMap, csrf: bool) -> ApiResult<Principal> {
        let principal = self.principal(headers, csrf).await?;
        if !principal.unlocked {
            return Err(ApiError(
                StatusCode::LOCKED,
                "PROJECT_LOCKED",
                "Project PIN is required.",
            ));
        }
        self.active().await?;
        Ok(principal)
    }

    async fn scoped(
        &self,
        headers: &HeaderMap,
        supplied: Option<&str>,
        csrf: bool,
    ) -> ApiResult<Principal> {
        let principal = self.authorized(headers, csrf).await?;
        let token = supplied
            .or_else(|| header_value(headers, "x-runtime-token"))
            .unwrap_or("");
        if !self.sessions.runtime_valid(&principal.key, token).await {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "RUNTIME_SESSION_INVALID",
                "Runtime session is invalid or expired.",
            ));
        }
        Ok(principal)
    }

    fn project(&self, project_id: &str) -> ApiResult<()> {
        if self.deployment.project.id == project_id {
            Ok(())
        } else {
            Err(ApiError::not_found())
        }
    }

    async fn authorize_simulation(
        &self,
        project_id: &str,
        headers: &HeaderMap,
        token: &str,
    ) -> ApiResult<()> {
        self.project(project_id)?;
        if self.deployment.policy != Policy::Simulation {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "RUNTIME_MONITOR_ONLY",
                "Commands are disabled in Monitor Only.",
            ));
        }
        self.scoped(headers, Some(token), true).await?;
        if !self.command_limit.admit(120, Duration::from_secs(60)).await {
            return Err(ApiError::limited());
        }
        Ok(())
    }

    async fn replay_command(&self, request_id: &str, key: &str) -> ApiResult<Option<Value>> {
        match self
            .store
            .command(&self.deployment, request_id)
            .await
            .map_err(|_| ApiError::unavailable())?
        {
            Some((previous_key, result)) if previous_key == key => Ok(Some(result)),
            Some(_) => Err(ApiError(
                StatusCode::CONFLICT,
                "REQUEST_ID_CONFLICT",
                "This request ID is already in use.",
            )),
            None => Ok(None),
        }
    }
}

pub fn router(app: Arc<App>, dist: PathBuf) -> Router {
    let index = ServeFile::new(dist.join("index.html"));
    let dashboard = format!("/runtime/{}", app.deployment.project.slug);
    Router::new()
        .route_service("/", index.clone())
        .route_service(&dashboard, index)
        .nest_service("/assets", ServeDir::new(dist.join("assets")))
        .route("/{file}", get(static_resource))
        .route("/health/live", get(live))
        .route("/health/ready", get(ready))
        .route("/api/health", get(ready))
        .route("/api/runtime-info", get(info))
        .route("/api/auth", get(auth).post(login).delete(logout))
        .route("/api/runtime", get(snapshot))
        .route("/api/projects", patch(unlock))
        .route("/api/runtime-session", post(session))
        .route("/api/runtime-telemetry", get(telemetry))
        .route("/api/runtime-events", get(telemetry_stream))
        .route("/api/elements", get(asset))
        .route("/api/telemetry", get(history))
        .route("/api/commands", get(commands).post(run_command))
        .route("/api/simulation-sequence", post(simulation_sequence))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(middleware::from_fn_with_state(
            app.config.secure,
            security_headers,
        ))
        .layer(axum::Extension(dist))
        .with_state(app)
}

async fn security_headers(
    State(secure): State<bool>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let private =
        request.uri().path().starts_with("/api/") || request.uri().path().starts_with("/health/");
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if !headers.contains_key(header::CONTENT_SECURITY_POLICY) {
        headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"));
    }
    if secure {
        headers.insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static("max-age=31536000"),
        );
    }
    if private {
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
    }
    response
}

// All top-level public files are an explicit allowlist from the hosted Vite bundle.
async fn static_resource(
    axum::Extension(dist): axum::Extension<PathBuf>,
    axum::extract::Path(file): axum::extract::Path<String>,
) -> ApiResult<Response> {
    let mime = match file.as_str() {
        "check.svg" | "open-new-window (1).svg" | "warning-triangle.svg" => "image/svg+xml",
        "logo-sb.png" => "image/png",
        "grindstone-license.txt" | "lucide-license.txt" => "text/plain; charset=utf-8",
        _ => return Err(ApiError::not_found()),
    };
    let bytes = tokio::fs::read(dist.join(&file))
        .await
        .map_err(|_| ApiError::not_found())?;
    Ok(([(header::CONTENT_TYPE, mime)], bytes).into_response())
}

type ApiResult<T> = Result<T, ApiError>;

struct ApiError(StatusCode, &'static str, &'static str);

impl ApiError {
    fn not_found() -> Self {
        Self(
            StatusCode::NOT_FOUND,
            "RUNTIME_ROUTE_UNAVAILABLE",
            "Runtime route or resource is unavailable.",
        )
    }
    fn unavailable() -> Self {
        Self(
            StatusCode::SERVICE_UNAVAILABLE,
            "HOSTED_RUNTIME_UNAVAILABLE",
            "Runtime storage is temporarily unavailable.",
        )
    }
    fn limited() -> Self {
        Self(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMITED",
            "Try again in a moment.",
        )
    }
    fn invalid() -> Self {
        Self(
            StatusCode::UNPROCESSABLE_ENTITY,
            "COMMAND_PAYLOAD_INVALID",
            "The command does not match the published configuration.",
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"code": self.1, "error": self.2}))).into_response()
    }
}

async fn live() -> Json<Value> {
    Json(json!({"ok":true, "backend": BACKEND}))
}

async fn ready(State(app): State<Arc<App>>) -> ApiResult<Json<Value>> {
    app.active().await?;
    Ok(Json(
        json!({"ok":true, "backend":BACKEND, "policy":app.deployment.policy.name(), "version":app.deployment.version_number}),
    ))
}

async fn info(State(app): State<Arc<App>>) -> Json<Value> {
    Json(
        json!({"slug":app.deployment.project.slug, "projectType":app.deployment.project.project_type,
        "policy":app.deployment.policy.name(), "engineVersion":app.deployment.engine_version, "backend":BACKEND}),
    )
}

fn user(app: &App) -> Value {
    let simulation = app.deployment.policy == Policy::Simulation;
    json!({"id":"runtime-operator", "email":app.config.email,"displayName":"Runtime User",
        "workspaceId":app.deployment.project.workspace_id, "role":if simulation {"OPERATOR"} else {"VIEWER"},
        "capabilities":if simulation {vec!["runtime.view","command.execute"]} else {vec!["runtime.view"]}})
}

async fn auth(State(app): State<Arc<App>>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    app.principal(&headers, false).await?;
    Ok(Json(json!({"user": user(&app)})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    email: String,
    password: String,
}

async fn login(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<Login>,
) -> ApiResult<Response> {
    if header_value(&headers, "origin") != Some(app.config.origin.as_str()) {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "ORIGIN_INVALID",
            "Invalid request origin.",
        ));
    }
    if !app.login_limit.admit(12, Duration::from_secs(60)).await {
        return Err(ApiError::limited());
    }
    let _slot = app
        .verification_slots
        .try_acquire()
        .map_err(|_| ApiError::limited())?;
    if body.password.len() > 256
        || !app.config.password_valid(body.password).await
        || body.email.trim().to_lowercase() != app.config.email
    {
        return Err(ApiError(
            StatusCode::UNAUTHORIZED,
            "INVALID_CREDENTIALS",
            "Email or password is invalid.",
        ));
    }
    app.active().await?;
    if let Some(old) = app.sessions.principal(&headers).await {
        app.sessions.revoke(&old.key).await;
    }
    let cookies = app
        .sessions
        .issue(&app.config)
        .await
        .map_err(|_| ApiError::unavailable())?;
    with_cookies(json!({"user":user(&app)}), cookies)
}

async fn logout(State(app): State<Arc<App>>, headers: HeaderMap) -> ApiResult<Response> {
    let principal = app.principal(&headers, true).await?;
    app.sessions.revoke(&principal.key).await;
    with_cookies(json!({"ok":true}), app.config.cookies("", "", 0))
}

fn with_cookies(body: Value, cookies: [String; 2]) -> ApiResult<Response> {
    let mut response = Json(body).into_response();
    for cookie in cookies {
        response.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_str(&cookie).map_err(|_| ApiError::unavailable())?,
        );
    }
    Ok(response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Unlock {
    project_id: String,
    action: String,
    pin: String,
}

async fn unlock(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<Unlock>,
) -> ApiResult<Json<Value>> {
    app.project(&body.project_id)?;
    if body.action != "unlock" {
        return Err(ApiError::not_found());
    }
    let principal = app.principal(&headers, true).await?;
    app.active().await?;
    if !app.pin_limit.admit(12, Duration::from_secs(600)).await {
        return Err(ApiError::limited());
    }
    let _slot = app
        .verification_slots
        .try_acquire()
        .map_err(|_| ApiError::limited())?;
    if body.pin.len() != 6 || !app.config.pin_valid(body.pin).await {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "PROJECT_PIN_INVALID",
            "Invalid project PIN.",
        ));
    }
    app.sessions.unlock(&principal.key).await;
    Ok(Json(json!({"ok":true})))
}

fn profile(policy: Policy) -> Value {
    let simulation = policy == Policy::Simulation;
    json!({"id":if simulation {"simulation"} else {"monitor"}, "label":if simulation {"SIMULATION"} else {"MONITOR ONLY"},
        "description":if simulation {"Controls affect simulated values in this runtime."} else {"Read-only ThingsBoard telemetry."},
        "commandEnabled":simulation, "liveTelemetry":!simulation})
}

fn asset_url(project: &str, id: &str) -> String {
    let query = Serializer::new(String::new())
        .append_pair("projectId", project)
        .append_pair("assetId", id)
        .finish();
    format!("/api/elements?{query}")
}

fn dashboard_snapshot(deployment: &Deployment) -> Value {
    let svg_id = deployment.schema["project"]["svgAssetId"].as_str();
    let svg = deployment
        .assets
        .iter()
        .find(|asset| Some(asset.id.as_str()) == svg_id)
        .map(|asset| &asset.content);
    let images = deployment.assets.iter().filter(|asset| asset.kind == "design-image").map(|asset| (asset.id.clone(), json!({
        "id": asset.id, "name":asset.metadata["fileName"], "mimeType":asset.metadata["mimeType"],
        "width":asset.metadata["width"], "height":asset.metadata["height"], "src":asset_url(&deployment.project.id, &asset.id),
    }))).collect::<Map<String, Value>>();
    json!({"projectId":deployment.project.id, "version":deployment.version_number, "versionId":deployment.version_id,
        "schema": deployment.schema, "svg":svg, "designAssets":images, "environment":"production",
        "profile":profile(deployment.policy), "history":{}, "historyStorage":{"enabled":false,"state":"disabled"},
        "deployment":{"policy":deployment.policy.name(), "backend":BACKEND}})
}

#[derive(Deserialize)]
struct Slug {
    slug: String,
}

async fn snapshot(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<Slug>,
) -> ApiResult<Response> {
    if query.slug != app.deployment.project.slug {
        return Err(ApiError::not_found());
    }
    let authorization = app.authorized(&headers, false).await;
    if matches!(authorization, Err(ApiError(StatusCode::LOCKED, _, _))) {
        return Ok((StatusCode::LOCKED, Json(json!({"error":"Project PIN is required.","code":"PROJECT_LOCKED","projectId":app.deployment.project.id}))).into_response());
    }
    authorization?;
    let now = Utc::now();
    let mut values = app.deployment.schema["tags"].as_array().into_iter().flatten().filter_map(|tag| {
        let id = tag["id"].as_str()?;
        let mock = app.deployment.schema["dataSources"].as_array().into_iter().flatten().any(|source| source["id"] == tag["sourceId"] && source["type"] == "mock");
        let available = app.deployment.policy == Policy::Simulation || mock;
        let value = match tag["dataType"].as_str().unwrap_or_default() {
            "number" => json!(0), "boolean" => json!(false), "datetime" => json!(now.to_rfc3339()), _ => json!(""),
        };
        Some((id.to_owned(), json!({"value":value, "timestamp":now.to_rfc3339(),"quality":if available {"good"} else {"disconnected"},"sequence":0})))
    }).collect::<Map<String, Value>>();
    let mut targets = Map::new();
    if app.deployment.policy == Policy::Simulation {
        let commands = app
            .store
            .simulation_state(&app.deployment)
            .await
            .map_err(|_| ApiError::unavailable())?;
        for event in &commands {
            apply_simulation_event(event, now, &mut values, &mut targets);
        }
    } else {
        for mut event in app.telemetry.snapshot().await.0 {
            if let Some(id) = event["tagId"].as_str().map(str::to_owned) {
                event["timestamp"] = event["sourceTimestamp"].clone();
                values.insert(id, event);
            }
        }
    }
    let mut body = app.snapshot.clone();
    body["values"] = Value::Object(values);
    body["simulationTargets"] = Value::Object(targets);
    Ok(Json(body).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectQuery {
    project_id: String,
}

async fn session(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<ProjectQuery>,
) -> ApiResult<Json<Value>> {
    app.project(&body.project_id)?;
    let principal = app.authorized(&headers, true).await?;
    let (token, expires) = app
        .sessions
        .runtime(&principal.key)
        .await
        .map_err(|_| ApiError::unavailable())?;
    let telemetry = if app.deployment.policy == Policy::Simulation {
        json!({"mode":"simulation", "intervalMs":500, "visualIntervalMs":500, "bridge":{"mode":"local","available":false}})
    } else {
        json!({"mode":if app.telemetry.supports_stream() {"sse"} else {"poll"}, "intervalMs":app.telemetry.interval_ms})
    };
    Ok(Json(
        json!({"token":token, "expiresAt":expires,"profile":profile(app.deployment.policy), "stream":null, "telemetry":telemetry,
        "capabilities":user(&app)["capabilities"], "deployment":{"policy":app.deployment.policy.name(),"backend":BACKEND}}),
    ))
}

async fn telemetry(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<ProjectQuery>,
) -> ApiResult<Json<Value>> {
    app.project(&query.project_id)?;
    app.scoped(&headers, None, false).await?;
    if app.deployment.policy != Policy::MonitorOnly {
        return Err(ApiError::not_found());
    }
    let (events, healthy) = app.telemetry.snapshot().await;
    Ok(Json(
        json!({"events":events,"state":if healthy {"online"} else {"degraded"},"polledAt":Utc::now().to_rfc3339()}),
    ))
}

async fn telemetry_stream(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<ProjectQuery>,
) -> ApiResult<Response> {
    app.project(&query.project_id)?;
    if header_value(&headers, "origin").is_some_and(|origin| origin != app.config.origin)
        || header_value(&headers, "sec-fetch-site")
            .is_some_and(|site| !matches!(site, "same-origin" | "none"))
    {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "ORIGIN_INVALID",
            "Invalid request origin.",
        ));
    }
    app.authorized(&headers, false).await?;
    let updates = app.telemetry.updates().ok_or_else(ApiError::not_found)?;
    let permit = app
        .stream_slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::limited())?;
    let mut refresh = tokio_time::interval(Duration::from_secs(1));
    refresh.set_missed_tick_behavior(MissedTickBehavior::Skip);
    // The first snapshot is emitted immediately. Subsequent ticks check freshness.
    refresh.tick().await;
    let shutdown = app.shutdown.subscribe();
    let events = stream::unfold(
        TelemetryStream {
            app,
            headers,
            updates,
            shutdown,
            refresh,
            _permit: permit,
            previous: HashMap::new(),
            last_online: None,
            next_auth: Instant::now() + Duration::from_secs(30),
        },
        |mut state| async move {
            state
                .next_event()
                .await
                .map(|event| (Ok::<_, Infallible>(event), state))
        },
    );
    let mut response = Sse::new(events)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response();
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    Ok(response)
}

struct TelemetryStream {
    app: Arc<App>,
    headers: HeaderMap,
    updates: watch::Receiver<()>,
    shutdown: watch::Receiver<bool>,
    refresh: Interval,
    _permit: OwnedSemaphorePermit,
    previous: HashMap<String, (Option<i64>, String)>,
    last_online: Option<bool>,
    next_auth: Instant,
}

impl TelemetryStream {
    async fn next_event(&mut self) -> Option<SseEvent> {
        loop {
            if *self.shutdown.borrow() {
                return None;
            }
            if self.last_online.is_some() {
                tokio::select! {
                    biased;
                    _ = self.shutdown.changed() => return None,
                    _ = self.refresh.tick() => {},
                    changed = self.updates.changed() => {
                        changed.ok()?;
                        tokio_time::sleep(Duration::from_millis(40)).await;
                        self.updates.borrow_and_update();
                    }
                }
            }
            if Instant::now() >= self.next_auth {
                self.app.authorized(&self.headers, false).await.ok()?;
                self.next_auth = Instant::now() + Duration::from_secs(30);
            }
            let (mut events, online) = self.app.telemetry.snapshot().await;
            events.retain(|event| {
                let (Some(id), Some(quality)) =
                    (event["tagId"].as_str(), event["quality"].as_str())
                else {
                    return false;
                };
                let timestamp = event["sourceTimestamp"].as_i64();
                if self
                    .previous
                    .get(id)
                    .is_some_and(|(time, state)| *time == timestamp && state == quality)
                {
                    return false;
                }
                self.previous
                    .insert(id.to_owned(), (timestamp, quality.to_owned()));
                true
            });
            if self.last_online == Some(online) && events.is_empty() {
                continue;
            }
            self.last_online = Some(online);
            return Some(
                SseEvent::default().event("telemetry").data(
                    json!({
                        "events":events,"state":if online {"online"} else {"degraded"},
                    })
                    .to_string(),
                ),
            );
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetQuery {
    project_id: String,
    asset_id: String,
}

async fn asset(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<AssetQuery>,
) -> ApiResult<Response> {
    app.project(&query.project_id)?;
    app.authorized(&headers, false).await?;
    let asset = app
        .deployment
        .assets
        .iter()
        .find(|asset| asset.id == query.asset_id && asset.kind == "design-image")
        .ok_or_else(ApiError::not_found)?;
    let (mime, bytes) = asset_bytes(asset).map_err(|_| ApiError::not_found())?;
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            ),
        ],
        bytes,
    )
        .into_response())
}

async fn history(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<ProjectQuery>,
) -> ApiResult<Json<Value>> {
    app.project(&query.project_id)?;
    app.authorized(&headers, false).await?;
    Ok(Json(
        json!({"history":{}, "storage":{"enabled":false,"state":"disabled"}}),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandQuery {
    project_id: String,
    request_id: Option<String>,
}

async fn commands(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<CommandQuery>,
) -> ApiResult<Json<Value>> {
    app.project(&query.project_id)?;
    app.scoped(&headers, None, false).await?;
    if app.deployment.policy == Policy::MonitorOnly {
        return Ok(Json(json!({"commands":[]})));
    }
    if let Some(id) = query.request_id {
        return app
            .store
            .command(&app.deployment, &id)
            .await
            .map_err(|_| ApiError::unavailable())?
            .map(|(_, result)| Json(result))
            .ok_or_else(ApiError::not_found);
    }
    let recent = app
        .store
        .recent_commands(&app.deployment)
        .await
        .map_err(|_| ApiError::unavailable())?;
    Ok(Json(json!({"commands":recent})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandInput {
    project_id: String,
    runtime_token: String,
    request_id: String,
    component_id: String,
    #[serde(default)]
    confirmed: bool,
    value: Option<Value>,
}

async fn run_command(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<CommandInput>,
) -> ApiResult<Json<Value>> {
    app.authorize_simulation(&body.project_id, &headers, &body.runtime_token)
        .await?;
    if !safe_request_id(&body.request_id) {
        return Err(ApiError::invalid());
    }
    let key = hash(json!([body.component_id, body.confirmed, body.value]).to_string());
    let mut running = app.command_lock.lock().await;
    if let Some(result) = app.replay_command(&body.request_id, &key).await? {
        return Ok(Json(result));
    }
    let schema = &app.deployment.schema;
    let component =
        operation::component(schema, &body.component_id).ok_or_else(ApiError::not_found)?;
    let properties = &component["properties"];
    if !operation::role_allows(component)
        || properties["confirmation"] == "single" && !body.confirmed
    {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "COMMAND_NOT_ALLOWED",
            "This control requires a different role or confirmation.",
        ));
    }
    let tag = schema["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|tag| {
            tag["id"] == component["binding"]["tagId"]
                && matches!(tag["access"].as_str(), Some("write" | "read-write"))
        })
        .ok_or_else(ApiError::invalid)?;
    let tag_id = tag["id"].as_str().ok_or_else(ApiError::invalid)?;
    let feedback = properties["feedbackTagId"]
        .as_str()
        .filter(|id| !id.is_empty());
    if component["type"] == "operation-shifter" {
        let requested = body.value.as_ref().ok_or_else(ApiError::invalid)?;
        let mode = operation::requested_mode(requested).ok_or_else(ApiError::invalid)?;
        if !matches!(tag["dataType"].as_str(), Some("string" | "enum")) {
            return Err(ApiError::invalid());
        }
        let run = if mode == "auto" {
            let selection = requested
                .get("enabledStepIds")
                .map(|ids| operation::selected_ids(ids).ok_or_else(ApiError::invalid))
                .transpose()?;
            let steps = operation::steps(schema, component, selection.as_ref())
                .map_err(sequence_invalid)?;
            Some(Run {
                id: random_token().map_err(|_| ApiError::unavailable())?,
                operation_request_id: body.request_id.clone(),
                owner: hash(&body.runtime_token),
                steps,
                next: 0,
                due: None,
            })
        } else {
            None
        };
        let steps = run.as_ref().map(|run| run.steps.as_slice()).unwrap_or(&[]);
        let reset = mode == "reset";
        let changes = reset.then(|| operation::reset_changes(schema, component));
        let now = Utc::now().to_rfc3339();
        let result = json!({"ok":true,"status":"acknowledged","message":format!("{} simulation mode acknowledged.", mode.to_uppercase()),
            "requestId":body.request_id,"componentId":body.component_id,"tagId":tag_id,"feedbackTagId":feedback,
            "value":{"mode":mode,"sequence":steps,"shutdown":reset,"steady":reset},"changes":changes,
            "createdAt":now,"completedAt":now,"executionMode":"mock"});
        app.store
            .save_command(&app.deployment, &body.request_id, &key, &result)
            .await
            .map_err(|_| ApiError::unavailable())?;
        if let Some(run) = run {
            running.insert(body.component_id, run);
        } else {
            running.remove(&body.component_id);
        }
        return Ok(Json(result));
    }
    if let Some(supervisor) = operation::supervisor(schema, &body.component_id) {
        let shift = app
            .store
            .last_component_command(&app.deployment, supervisor)
            .await
            .map_err(|_| ApiError::unavailable())?;
        if shift
            .as_ref()
            .is_some_and(|event| matches!(event["value"]["mode"].as_str(), Some("auto" | "reset")))
        {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "OPERATION_INTERLOCKED",
                "Select Manual before using this supervised control.",
            ));
        }
    }
    let current = if body.value.is_none()
        && properties["action"].as_str().unwrap_or("toggle-boolean") == "toggle-boolean"
    {
        app.store
            .last_tag_command(&app.deployment, tag_id)
            .await
            .map_err(|_| ApiError::unavailable())?
            .and_then(|event| current_simulation_value(&event, Utc::now(), Some(tag_id)).as_bool())
            .unwrap_or(false)
    } else {
        false
    };
    let (value, pulse_ms) = simulation_value(component, tag, body.value.as_ref(), current)?;
    let now = Utc::now().to_rfc3339();
    let result = json!({"ok":true,"status":"acknowledged","message":"Simulation command acknowledged.",
        "requestId":body.request_id,"componentId":body.component_id,"tagId":tag["id"],"feedbackTagId":feedback,
        "rampTargetTagId":(component["type"] == "tuning-slider").then(|| feedback.or_else(|| tag["id"].as_str())).flatten(),
        "value":value,"resetAfterMs":pulse_ms,"createdAt":now,"completedAt":now,"executionMode":"mock"});
    app.store
        .save_command(&app.deployment, &body.request_id, &key, &result)
        .await
        .map_err(|_| ApiError::unavailable())?;
    Ok(Json(result))
}

fn safe_request_id(value: &str) -> bool {
    (8..=100).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn sequence_invalid(message: &'static str) -> ApiError {
    ApiError(
        StatusCode::UNPROCESSABLE_ENTITY,
        "SIMULATION_SEQUENCE_INVALID",
        message,
    )
}

fn sequence_inactive() -> ApiError {
    ApiError(
        StatusCode::CONFLICT,
        "SIMULATION_SEQUENCE_NOT_ACTIVE",
        "This simulation sequence is no longer the active AUTO command.",
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum SequenceAction {
    Start,
    Step,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SequenceInput {
    action: SequenceAction,
    project_id: String,
    runtime_token: String,
    operation_component_id: String,
    operation_request_id: String,
    enabled_step_ids: Value,
    run_id: Option<String>,
    request_id: Option<String>,
    step_id: Option<String>,
}

async fn simulation_sequence(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<SequenceInput>,
) -> ApiResult<Response> {
    app.authorize_simulation(&body.project_id, &headers, &body.runtime_token)
        .await?;
    if !safe_request_id(&body.operation_request_id) {
        return Err(ApiError::invalid());
    }
    let selection =
        operation::selected_ids(&body.enabled_step_ids).ok_or_else(ApiError::invalid)?;
    let mut running = app.command_lock.lock().await;
    let run = running
        .get_mut(&body.operation_component_id)
        .filter(|run| {
            run.operation_request_id == body.operation_request_id
                && run.owner == hash(&body.runtime_token)
        })
        .ok_or_else(sequence_inactive)?;

    if matches!(body.action, SequenceAction::Start) {
        let schema = &app.deployment.schema;
        let operation = operation::component(schema, &body.operation_component_id)
            .ok_or_else(sequence_inactive)?;
        let selected =
            operation::steps(schema, operation, Some(&selection)).map_err(sequence_invalid)?;
        if selected != run.steps {
            return Err(sequence_inactive());
        }
        run.start();
        return Ok((
            StatusCode::CREATED,
            Json(json!({"ok":true,"execution":"runtime-simulation",
            "runId":run.id,"operationComponentId":body.operation_component_id,"steps":run.steps})),
        )
            .into_response());
    }

    let run_id = body
        .run_id
        .as_deref()
        .filter(|id| *id == run.id)
        .ok_or_else(sequence_inactive)?;
    let request_id = body
        .request_id
        .as_deref()
        .filter(|id| safe_request_id(id))
        .ok_or_else(ApiError::invalid)?;
    let step_id = body.step_id.as_deref().ok_or_else(ApiError::invalid)?;
    if run
        .steps
        .iter()
        .any(|step| !selection.contains(step.id.as_str()))
    {
        return Err(sequence_inactive());
    }
    let key = hash(json!(["simulation-sequence-step", run_id, step_id, run.owner]).to_string());
    if let Some(mut result) = app.replay_command(request_id, &key).await? {
        if run
            .steps
            .get(run.next)
            .is_some_and(|step| step.id == step_id)
        {
            run.acknowledge_step();
        }
        result["replayed"] = json!(true);
        return Ok(Json(result).into_response());
    }
    let step = run
        .steps
        .get(run.next)
        .filter(|step| step.id == step_id)
        .ok_or(ApiError(
            StatusCode::CONFLICT,
            "SIMULATION_SEQUENCE_STEP_OUT_OF_ORDER",
            "Only the next configured AUTO step can be executed.",
        ))?;
    let due = run.due.ok_or_else(sequence_inactive)?;
    if Instant::now() < due {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "SIMULATION_SEQUENCE_STEP_NOT_DUE",
            "The configured AUTO step delay has not elapsed.",
        ));
    }
    let mut changes = Map::new();
    changes.insert(step.tag_id.clone(), json!(step.value));
    if let Some(feedback) = &step.feedback_tag_id {
        changes.insert(feedback.clone(), json!(step.value));
    }
    let now = Utc::now().to_rfc3339();
    let result = json!({"ok":true,"status":"acknowledged","message":"Simulation AUTO step acknowledged.",
        "requestId":request_id,"componentId":step.component_id,"tagId":step.tag_id,"feedbackTagId":step.feedback_tag_id,
        "value":step.value,"changes":changes,"runId":run_id,"stepId":step_id,"replayed":false,
        "createdAt":now,"completedAt":now,"executionMode":"mock"});
    app.store
        .save_command(&app.deployment, request_id, &key, &result)
        .await
        .map_err(|_| ApiError::unavailable())?;
    run.acknowledge_step();
    Ok(Json(result).into_response())
}

fn simulation_value(
    component: &Value,
    tag: &Value,
    input: Option<&Value>,
    current: bool,
) -> ApiResult<(Value, Option<u64>)> {
    let properties = &component["properties"];
    let kind = tag["dataType"].as_str().ok_or_else(ApiError::invalid)?;
    match component["type"].as_str() {
        Some("control-button") => match properties["action"].as_str().unwrap_or("toggle-boolean") {
            "toggle-boolean" if kind == "boolean" => {
                let intent = input.map_or(Ok(!current), |value| {
                    value.as_bool().ok_or_else(ApiError::invalid)
                })?;
                Ok((json!(intent), None))
            }
            "pulse" if kind == "boolean" => Ok((
                json!(true),
                Some(
                    properties["pulseMs"]
                        .as_u64()
                        .unwrap_or(300)
                        .clamp(20, 60_000),
                ),
            )),
            "set-value" => {
                let value =
                    typed_value(&properties["payload"], kind).ok_or_else(ApiError::invalid)?;
                if kind == "number" {
                    check_tuning(
                        tag,
                        properties,
                        value.as_f64().ok_or_else(ApiError::invalid)?,
                        false,
                    )?;
                }
                Ok((value, None))
            }
            _ => Err(ApiError::invalid()),
        },
        Some("tuning-slider") if kind == "number" => {
            let value = input
                .and_then(Value::as_f64)
                .ok_or_else(ApiError::invalid)?;
            check_tuning(tag, properties, value, true)?;
            Ok((json!(value), None))
        }
        _ => Err(ApiError::invalid()),
    }
}

fn check_tuning(tag: &Value, properties: &Value, value: f64, slider: bool) -> ApiResult<()> {
    let constraints = &tag["writeConstraints"];
    let engineering = &tag["engineering"];
    let mut min = constraints["min"]
        .as_f64()
        .or_else(|| engineering["min"].as_f64())
        .unwrap_or(0.);
    let mut max = constraints["max"]
        .as_f64()
        .or_else(|| engineering["max"].as_f64())
        .unwrap_or(100.);
    let mut step = constraints["step"].as_f64().unwrap_or(1.);
    if slider && properties["rangeMode"] == "custom" {
        min = min.max(properties["min"].as_f64().ok_or_else(ApiError::invalid)?);
        max = max.min(properties["max"].as_f64().ok_or_else(ApiError::invalid)?);
        if let Some(custom) = properties["step"].as_f64() {
            step = step.max(custom);
        }
    }
    if !(max > min && step > 0. && value >= min && value <= max) {
        return Err(ApiError::invalid());
    }
    let steps = (value - min) / step;
    if (steps - steps.round()).abs() > 1e-7 {
        return Err(ApiError::invalid());
    }
    Ok(())
}

fn apply_simulation_event(
    event: &Value,
    now: DateTime<Utc>,
    values: &mut Map<String, Value>,
    targets: &mut Map<String, Value>,
) {
    let Some(id) = event["tagId"].as_str() else {
        return;
    };
    let value = current_simulation_value(event, now, None);
    let sample =
        json!({"value":value,"timestamp":event["createdAt"],"quality":"good","sequence":0});
    if id != event["rampTargetTagId"].as_str().unwrap_or("") {
        values.insert(id.into(), sample.clone());
    }
    if let Some(ramp) = event["rampTargetTagId"].as_str() {
        targets.insert(ramp.into(), value);
    } else if let Some(feedback) = event["feedbackTagId"].as_str() {
        values.insert(feedback.into(), sample);
    }
    if let Some(changes) = event["changes"].as_object() {
        for (tag, value) in changes {
            values.insert(
                tag.clone(),
                json!({"value":value,"timestamp":event["createdAt"],"quality":"good","sequence":0}),
            );
        }
    }
}

fn current_simulation_value(event: &Value, now: DateTime<Utc>, tag_id: Option<&str>) -> Value {
    if let Some(value) = tag_id.and_then(|tag| event["changes"].get(tag)) {
        return value.clone();
    }
    if let Some(ms) = event["resetAfterMs"].as_i64() {
        if event["createdAt"]
            .as_str()
            .and_then(|time| DateTime::parse_from_rfc3339(time).ok())
            .is_none_or(|created| now.timestamp_millis() - created.timestamp_millis() >= ms)
        {
            return json!(false);
        }
    }
    event["value"]
        .get("mode")
        .unwrap_or(&event["value"])
        .clone()
}
