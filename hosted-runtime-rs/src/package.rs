use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, path::Path};

const PACKAGE_LIMIT: u64 = 20 * 1024 * 1024;
const RUNTIME_BUNDLE: &str = "scamatic-runtime-bundle/v1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Bundle {
    format: String,
    engine_version: String,
    deployment_id: String,
    generated_at: String,
    policy: Policy,
    payload: Box<RawValue>,
    payload_checksum: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Policy {
    Simulation,
    MonitorOnly,
}

impl Policy {
    pub fn name(self) -> &'static str {
        match self {
            Self::Simulation => "simulation",
            Self::MonitorOnly => "monitor-only",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Project {
    pub id: String,
    pub workspace_id: String,
    pub name: String,
    pub slug: String,
    pub project_type: String,
    pub pin_required: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Version {
    id: String,
    number: i64,
    schema: Box<RawValue>,
    checksum: String,
    source_checksum: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Asset {
    #[serde(rename = "_id")]
    pub id: String,
    pub project_id: String,
    pub kind: String,
    pub content: String,
    checksum: String,
    byte_length: usize,
    pub metadata: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Connector {
    pub id: String,
    pub environment_ref: String,
    pub config: ConnectorConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectorConfig {
    pub server_url: String,
    pub device_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Payload {
    project: Project,
    version: Version,
    assets: Vec<Asset>,
    connectors: Vec<Connector>,
}

pub struct Deployment {
    pub engine_version: String,
    pub deployment_id: String,
    pub payload_checksum: String,
    pub policy: Policy,
    pub project: Project,
    pub version_id: String,
    pub version_number: i64,
    pub schema: Value,
    pub assets: Vec<Asset>,
    pub connectors: Vec<Connector>,
}

pub fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}

pub async fn read(root: &Path) -> Result<Deployment> {
    let path = root.join("deployment.json");
    let size = tokio::fs::metadata(&path)
        .await
        .context("deployment.json is missing")?
        .len();
    ensure!(
        size <= PACKAGE_LIMIT,
        "Deployment exceeds the runtime size limit"
    );
    let expected = tokio::fs::read_to_string(root.join("deployment.sha256")).await?;
    let bytes = tokio::fs::read(path).await?;
    ensure!(
        hash(&bytes) == expected.trim(),
        "Deployment file checksum mismatch"
    );
    parse(&bytes)
}

pub fn parse(bytes: &[u8]) -> Result<Deployment> {
    let bundle: Bundle = serde_json::from_slice(bytes).context("Invalid deployment format")?;
    ensure!(
        bundle.format == RUNTIME_BUNDLE
            && !bundle.engine_version.is_empty()
            && !bundle.generated_at.is_empty(),
        "Unsupported runtime package"
    );
    ensure!(
        hash(bundle.payload.get()) == bundle.payload_checksum,
        "Deployment payload checksum mismatch"
    );
    let payload: Payload = serde_json::from_str(bundle.payload.get())?;
    ensure!(
        hash(payload.version.schema.get()) == payload.version.checksum,
        "Published schema checksum mismatch"
    );
    let schema: Value = serde_json::from_str(payload.version.schema.get())?;
    let project = &payload.project;
    let version = &payload.version;
    let prefix = match project.project_type.as_str() {
        "scada" => "scada",
        "iot-dashboard" => "iot",
        _ => bail!("Unsupported runtime project type"),
    };
    ensure!(
        !project.id.is_empty()
            && !project.name.is_empty()
            && !project.slug.is_empty()
            && project
                .slug
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            && schema["project"]["id"] == project.id
            && schema["project"]["slug"] == project.slug
            && schema["project"]["projectType"] == project.project_type
            && version.number > 0
            && !version.id.is_empty()
            && version.source_checksum.len() == 64
            && bundle.deployment_id == format!("{prefix}-{}", &hash(&project.id)[..24])
            && project.workspace_id == format!("hosted-{}", bundle.deployment_id),
        "Published project or version identity is invalid"
    );
    let published = schema["project"]["runtimeProfile"]
        .as_str()
        .unwrap_or_default();
    ensure!(
        matches!(
            (bundle.policy, published),
            (Policy::Simulation, "simulation") | (Policy::MonitorOnly, "monitor" | "real")
        ),
        "Deployment policy does not match the published profile"
    );
    let components = schema["components"]
        .as_array()
        .context("Published components are required")?;
    let tags = schema["tags"]
        .as_array()
        .context("Published tags are required")?;
    let sources = schema["dataSources"]
        .as_array()
        .context("Published data sources are required")?;
    ensure!(
        components.len() <= 10_000 && tags.len() <= 10_000,
        "Project exceeds hosted runtime capacity"
    );
    let schematic = schema["project"]["svgAssetId"]
        .as_str()
        .filter(|id| !id.is_empty());
    ensure!(
        prefix != "scada" || schematic.is_some(),
        "SCADA publication is missing its schematic"
    );
    let mut required: HashSet<&str> = components
        .iter()
        .filter_map(|component| {
            (component["type"] == "design-image")
                .then(|| component["properties"]["assetId"].as_str())
                .flatten()
        })
        .collect();
    required.extend(schematic);
    ensure!(
        payload.assets.len() <= 64,
        "Runtime has too many published assets"
    );
    for asset in &payload.assets {
        ensure!(
            required.remove(asset.id.as_str())
                && asset.project_id == project.id
                && hash(&asset.content) == asset.checksum,
            "Published asset integrity check failed"
        );
        if Some(asset.id.as_str()) == schematic {
            ensure!(
                asset.kind == "svg" && asset.byte_length == asset.content.len(),
                "Invalid schematic asset"
            );
        } else {
            ensure!(asset.kind == "design-image", "Unsupported hosted asset");
            asset_bytes(asset)?;
        }
    }
    ensure!(
        required.is_empty(),
        "Published asset inventory is incomplete"
    );

    let mut expected_connectors: HashSet<(&str, &str)> = HashSet::new();
    for source in sources {
        if source["type"] == "mqtt" {
            ensure!(
                published == "monitor"
                    && source["id"].as_str().is_some_and(|id| !id.is_empty())
                    && source["connectorRef"].is_null()
                    && source["mqttTopic"]
                        .as_str()
                        .is_some_and(crate::mqtt::valid_topic),
                "MQTT requires a Monitor Only publication with an exact topic"
            );
            continue;
        }
        if source["type"] == "mock"
            || (bundle.policy == Policy::Simulation && source["type"] == "thingsboard")
        {
            continue;
        }
        ensure!(
            source["type"] == "thingsboard",
            "Unsupported hosted data source"
        );
        expected_connectors.insert((
            source["connectorRef"]
                .as_str()
                .context("Missing ThingsBoard connector")?,
            source["environmentRef"].as_str().unwrap_or("staging"),
        ));
    }
    for connector in &payload.connectors {
        ensure!(
            expected_connectors
                .remove(&(connector.id.as_str(), connector.environment_ref.as_str())),
            "Unexpected connector configuration"
        );
        ensure!(
            !connector.config.device_id.is_empty(),
            "Missing ThingsBoard device"
        );
    }
    ensure!(
        expected_connectors.is_empty(),
        "ThingsBoard connector configuration is incomplete"
    );
    Ok(Deployment {
        engine_version: bundle.engine_version,
        deployment_id: bundle.deployment_id,
        payload_checksum: bundle.payload_checksum,
        policy: bundle.policy,
        project: payload.project,
        version_id: payload.version.id,
        version_number: payload.version.number,
        schema,
        assets: payload.assets,
        connectors: payload.connectors,
    })
}

pub fn asset_bytes(asset: &Asset) -> Result<(&str, Vec<u8>)> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let mime = asset.metadata["mimeType"]
        .as_str()
        .context("Missing published design image MIME type")?;
    let data = match mime {
        "image/svg+xml" => asset.content.as_bytes().to_vec(),
        "image/png" | "image/jpeg" => STANDARD.decode(&asset.content)?,
        _ => bail!("Unsupported published design image MIME type"),
    };
    ensure!(
        data.len() == asset.byte_length,
        "Published design image size mismatch"
    );
    Ok((mime, data))
}
