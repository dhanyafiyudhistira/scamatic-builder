use crate::{
    mqtt::Mqtt,
    package::{Deployment, Policy},
};
use anyhow::{Context, Result, ensure};
use chrono::{DateTime, Utc};
use reqwest::{Client, RequestBuilder, StatusCode, redirect};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    env,
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{RwLock, watch},
    time::{MissedTickBehavior, interval},
};
use url::Url;

const MAX_RESPONSE: usize = 1024 * 1024;

#[derive(Clone)]
struct Tag {
    id: String,
    path: String,
    data_type: String,
    stale_after_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Credential {
    jwt: String,
    refresh_token: Option<String>,
}

struct Feed {
    endpoint: Url,
    refresh_endpoint: Url,
    credential: Credential,
    tags: Vec<Tag>,
}

#[derive(Default)]
struct FeedStatus {
    events: Vec<Value>,
    online: bool,
}

#[derive(Default)]
pub struct Telemetry {
    feeds: Vec<Arc<RwLock<FeedStatus>>>,
    mqtt: Option<Mqtt>,
    pub interval_ms: u64,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for Telemetry {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

impl Telemetry {
    pub fn start(deployment: &Deployment) -> Result<Self> {
        if deployment.policy == Policy::Simulation {
            return Ok(Self::default());
        }
        let interval_ms = env::var("CONNECTOR_POLL_INTERVAL_MS")
            .unwrap_or_else(|_| "5000".into())
            .parse::<u64>()
            .context("Invalid CONNECTOR_POLL_INTERVAL_MS")?;
        ensure!(
            (1000..=30_000).contains(&interval_ms),
            "Poll interval must be 1,000–30,000 ms"
        );
        ensure!(
            deployment.connectors.len() <= 32,
            "Hosted runtime supports up to 32 ThingsBoard connections"
        );
        let mut telemetry = Self {
            interval_ms,
            feeds: Vec::new(),
            mqtt: Mqtt::start(deployment)?,
            tasks: Vec::new(),
        };
        if deployment.connectors.is_empty() {
            return Ok(telemetry);
        }
        let allow = env::var("CONNECTOR_ALLOWED_HOSTS").unwrap_or_default();
        let allowed: BTreeSet<_> = allow
            .split(',')
            .map(|host| host.trim().to_ascii_lowercase())
            .collect();
        let credentials: HashMap<String, Credential> = serde_json::from_str(
            &env::var("RUNTIME_THINGSBOARD_CREDENTIALS").unwrap_or_else(|_| "{}".into()),
        )
        .map_err(|_| anyhow::anyhow!("Invalid ThingsBoard credential JSON"))?;
        let client = Client::builder()
            .timeout(Duration::from_secs(4))
            .redirect(redirect::Policy::none())
            .https_only(true)
            .pool_max_idle_per_host(2)
            .build()?;
        for connector in &deployment.connectors {
            let base = Url::parse(&connector.config.server_url)
                .map_err(|_| anyhow::anyhow!("Invalid ThingsBoard endpoint"))?;
            ensure!(
                base.scheme() == "https"
                    && base.host_str().is_some_and(|host| allowed.contains(host))
                    && base.username().is_empty()
                    && base.password().is_none()
                    && base.query().is_none()
                    && base.fragment().is_none(),
                "ThingsBoard endpoint must use HTTPS and an explicitly allowed hostname"
            );
            let credentials_key = format!("{}:{}", connector.id, connector.environment_ref);
            let credential = credentials
                .get(&credentials_key)
                .or_else(|| credentials.get(&connector.id))
                .context("Missing target ThingsBoard credential")?;
            ensure!(
                !credential.jwt.is_empty()
                    && credential.jwt.len() <= 8192
                    && credential
                        .refresh_token
                        .as_ref()
                        .is_none_or(|token| token.len() <= 8192),
                "Invalid target ThingsBoard credential"
            );
            let source_ids: BTreeSet<_> = deployment.schema["dataSources"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|source| {
                    source["connectorRef"] == connector.id
                        && source["environmentRef"].as_str().unwrap_or("staging")
                            == connector.environment_ref
                })
                .filter_map(|source| source["id"].as_str())
                .collect();
            let tags: Vec<_> = deployment.schema["tags"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|tag| {
                    matches!(tag["access"].as_str(), Some("read" | "read-write"))
                        && tag["sourceId"]
                            .as_str()
                            .is_some_and(|id| source_ids.contains(id))
                })
                .filter_map(|tag| {
                    Some(Tag {
                        id: tag["id"].as_str()?.into(),
                        path: tag["path"].as_str()?.into(),
                        data_type: tag["dataType"].as_str()?.into(),
                        stale_after_ms: tag["staleAfterMs"]
                            .as_i64()
                            .unwrap_or(30_000)
                            .clamp(1000, 86_400_000),
                    })
                })
                .collect();
            ensure!(
                tags.iter().all(|tag| !tag.path.is_empty()
                    && tag.path.len() <= 255
                    && !tag.path.contains(',')),
                "Unsupported ThingsBoard telemetry key"
            );
            if tags.is_empty() {
                continue;
            }
            let feed = Feed {
                endpoint: endpoint(
                    &base,
                    &[
                        "api",
                        "plugins",
                        "telemetry",
                        "DEVICE",
                        &connector.config.device_id,
                        "values",
                        "timeseries",
                    ],
                )?,
                refresh_endpoint: endpoint(&base, &["api", "auth", "token"])?,
                credential: Credential {
                    jwt: credential.jwt.clone(),
                    refresh_token: credential.refresh_token.clone(),
                },
                tags,
            };
            let state = Arc::new(RwLock::new(FeedStatus::default()));
            telemetry.tasks.push(tokio::spawn(poll(
                client.clone(),
                feed,
                state.clone(),
                Duration::from_millis(interval_ms),
            )));
            telemetry.feeds.push(state);
        }
        Ok(telemetry)
    }

    pub async fn snapshot(&self) -> (Vec<Value>, bool) {
        let mut events = Vec::new();
        let mut healthy = true;
        if let Some(mqtt) = &self.mqtt {
            let (data, online) = mqtt.snapshot().await;
            events = data;
            healthy = online;
        }
        for feed in &self.feeds {
            let state = feed.read().await;
            healthy &= state.online;
            events.extend_from_slice(&state.events);
        }
        (events, healthy)
    }

    pub fn supports_stream(&self) -> bool {
        self.mqtt.is_some()
    }

    pub fn updates(&self) -> Option<watch::Receiver<()>> {
        self.mqtt.as_ref().map(Mqtt::subscribe)
    }
}

fn endpoint(base: &Url, parts: &[&str]) -> Result<Url> {
    let mut result = base.clone();
    result
        .path_segments_mut()
        .map_err(|_| anyhow::anyhow!("Invalid ThingsBoard endpoint path"))?
        .pop_if_empty()
        .extend(parts.iter().copied());
    Ok(result)
}

async fn response(request: RequestBuilder) -> Result<Value, Option<StatusCode>> {
    let mut response = request.send().await.map_err(|_| None)?;
    if !response.status().is_success() {
        return Err(Some(response.status()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| None)? {
        if chunk.len() > MAX_RESPONSE.saturating_sub(bytes.len()) {
            return Err(None);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| None)
}

async fn poll(client: Client, mut feed: Feed, state: Arc<RwLock<FeedStatus>>, delay: Duration) {
    let keys: Vec<_> = feed
        .tags
        .iter()
        .map(|tag| tag.path.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut ticks = interval(delay);
    ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut previous: HashMap<String, Value> = HashMap::new();
    loop {
        ticks.tick().await;
        let mut latest = serde_json::Map::new();
        let mut online = true;
        for batch in keys.chunks(32) {
            let query = batch.join(",");
            let request = |jwt: &str| {
                client
                    .get(feed.endpoint.clone())
                    .query(&[("keys", &query)])
                    .header("X-Authorization", format!("Bearer {jwt}"))
            };
            let mut result = response(request(&feed.credential.jwt)).await;
            if matches!(result, Err(Some(StatusCode::UNAUTHORIZED))) {
                if let Some(token) = &feed.credential.refresh_token {
                    if let Ok(value) = response(
                        client
                            .post(feed.refresh_endpoint.clone())
                            .json(&json!({"refreshToken":token})),
                    )
                    .await
                    {
                        if let Some(jwt) = value["token"]
                            .as_str()
                            .filter(|jwt| !jwt.is_empty() && jwt.len() <= 8192)
                        {
                            feed.credential.jwt = jwt.into();
                            if let Some(refresh) = value["refreshToken"]
                                .as_str()
                                .filter(|token| !token.is_empty() && token.len() <= 8192)
                            {
                                feed.credential.refresh_token = Some(refresh.into());
                            }
                            result = response(request(&feed.credential.jwt)).await;
                        }
                    }
                }
            }
            match result {
                Ok(Value::Object(values)) => latest.extend(values),
                _ => online = false,
            };
        }
        let now = Utc::now().timestamp_millis();
        let events = feed
            .tags
            .iter()
            .map(|tag| {
                if let Some(sample) = latest.get(&tag.path).and_then(|samples| samples.get(0)) {
                    if let Some(value) = make_event(tag, sample, now) {
                        previous.insert(tag.id.clone(), value);
                    }
                }
                let mut prior = previous
                    .get(&tag.id)
                    .cloned()
                    .unwrap_or_else(|| json!({"tagId":tag.id, "value":null}));
                if !online {
                    prior["quality"] = json!("disconnected");
                } else if prior["sourceTimestamp"]
                    .as_i64()
                    .is_none_or(|ts| now.saturating_sub(ts) > tag.stale_after_ms)
                {
                    prior["quality"] = json!("stale");
                }
                prior
            })
            .collect();
        *state.write().await = FeedStatus { events, online };
    }
}

fn make_event(tag: &Tag, sample: &Value, now: i64) -> Option<Value> {
    let timestamp = sample["ts"]
        .as_i64()
        .filter(|value| DateTime::from_timestamp_millis(*value).is_some())?;
    let value = typed_value(&sample["value"], &tag.data_type)?;
    Some(
        json!({"tagId": tag.id, "value": value, "quality": "good", "sourceTimestamp": timestamp, "receivedAt": now, "sequence": timestamp}),
    )
}

pub fn typed_value(value: &Value, data_type: &str) -> Option<Value> {
    match data_type {
        "number" => {
            let number = value
                .as_f64()
                .or_else(|| value.as_str()?.trim().parse().ok())?;
            serde_json::Number::from_f64(number).map(Value::Number)
        }
        "boolean" => value
            .as_bool()
            .or_else(
                || match value.as_str()?.trim().to_ascii_lowercase().as_str() {
                    "true" | "1" | "on" => Some(true),
                    "false" | "0" | "off" => Some(false),
                    _ => None,
                },
            )
            .map(Value::Bool),
        "datetime" => value
            .as_str()
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
            .map(|value| json!(value.to_rfc3339())),
        "string" | "enum" => value
            .as_str()
            .filter(|text| text.len() <= 8192)
            .map(|text| json!(text)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        extract::Query,
        http::HeaderMap,
        routing::{get, post},
    };

    #[tokio::test]
    async fn poll_refreshes_auth_and_shares_typed_samples_for_duplicate_keys() {
        let app = Router::new()
            .route("/telemetry", get(|headers: HeaderMap, Query(query): Query<HashMap<String, String>>| async move {
                assert_eq!(query["keys"], "Tank Level");
                if headers.get("X-Authorization").and_then(|header| header.to_str().ok()) != Some("Bearer new-jwt") {
                    return Err(StatusCode::UNAUTHORIZED);
                }
                Ok(Json(json!({"Tank Level":[{"value":"28.5", "ts":Utc::now().timestamp_millis()}]})))
            }))
            .route("/refresh", post(|Json(body): Json<Value>| async move {
                assert_eq!(body["refreshToken"], "old-refresh-token");
                Json(json!({"token":"new-jwt", "refreshToken":"new-refresh-token"}))
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let create_tag = |id: &str| Tag {
            id: id.into(),
            path: "Tank Level".into(),
            data_type: "number".into(),
            stale_after_ms: 30_000,
        };
        let feed = Feed {
            endpoint: base.join("telemetry").unwrap(),
            refresh_endpoint: base.join("refresh").unwrap(),
            credential: Credential {
                jwt: "expired-jwt".into(),
                refresh_token: Some("old-refresh-token".into()),
            },
            tags: vec![create_tag("gauge"), create_tag("trend")],
        };
        let status = Arc::new(RwLock::new(FeedStatus::default()));
        let poller = tokio::spawn(poll(
            Client::new(),
            feed,
            status.clone(),
            Duration::from_secs(5),
        ));
        tokio::time::timeout(Duration::from_secs(3), async {
            while !status.read().await.online {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let status = status.read().await;
        assert_eq!(status.events.len(), 2);
        assert_eq!(status.events[0]["tagId"], "gauge");
        assert_eq!(status.events[1]["tagId"], "trend");
        for event in &status.events {
            assert_eq!(event["quality"], "good");
            assert_eq!(event["value"], 28.5);
        }
        poller.abort();
        server.abort();
    }
}
