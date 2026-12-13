use crate::{auth::random_token, package::Deployment, telemetry::typed_value};
use anyhow::{Context, Result, ensure};
use chrono::Utc;
use rumqttc::{
    AsyncClient, Event, Incoming, MqttOptions, QoS, SubscribeFilter, SubscribeReasonCode, Transport,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{collections::HashMap, env, net::IpAddr, sync::Arc, time::Duration};
use tokio::{
    sync::{RwLock, watch},
    task::JoinHandle,
};
use url::Url;

const MAX_PACKET: usize = 64 * 1024;

#[derive(Debug)]
struct Tag {
    id: String,
    key: String,
    data_type: String,
    stale_after_ms: Option<i64>,
}

#[derive(Deserialize)]
struct Frame {
    ts: i64,
    values: Map<String, Value>,
}

struct Sample {
    value: Value,
    timestamp: i64,
    received_at: i64,
    generation: u64,
}

#[derive(Default)]
struct FeedState {
    online: bool,
    generation: u64,
    samples: HashMap<String, Sample>,
}

pub struct Mqtt {
    topics: Arc<HashMap<String, Vec<Tag>>>,
    state: Arc<RwLock<FeedState>>,
    updates: watch::Sender<()>,
    task: JoinHandle<()>,
}

impl Drop for Mqtt {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub fn valid_topic(topic: &str) -> bool {
    !topic.is_empty()
        && topic.len() <= 200
        && !topic.starts_with('$')
        && topic
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'_' | b'-' | b'.'))
}

impl Mqtt {
    pub fn start(deployment: &Deployment) -> Result<Option<Self>> {
        let sources: HashMap<_, _> = deployment.schema["dataSources"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|source| source["type"] == "mqtt")
            .map(|source| {
                let id = source["id"]
                    .as_str()
                    .context("MQTT source is missing an ID")?;
                let topic = source["mqttTopic"]
                    .as_str()
                    .filter(|topic| valid_topic(topic))
                    .context("Invalid published MQTT topic")?;
                Ok((id, topic))
            })
            .collect::<Result<_>>()?;
        if sources.is_empty() {
            return Ok(None);
        }
        ensure!(
            sources.len() <= 8,
            "At most eight MQTT sources are supported"
        );

        let mut topics: HashMap<String, Vec<Tag>> = sources
            .values()
            .map(|topic| (topic.to_string(), Vec::new()))
            .collect();
        for tag in deployment.schema["tags"].as_array().into_iter().flatten() {
            if !matches!(tag["access"].as_str(), Some("read" | "read-write")) {
                continue;
            }
            let Some(topic) = tag["sourceId"].as_str().and_then(|id| sources.get(id)) else {
                continue;
            };
            let stale_after_ms = (tag["freshnessMode"] != "event-driven").then(|| {
                tag["staleAfterMs"]
                    .as_i64()
                    .unwrap_or(30_000)
                    .clamp(1000, 86_400_000)
            });
            let mapped = Tag {
                id: tag["id"]
                    .as_str()
                    .context("MQTT tag is missing an ID")?
                    .into(),
                key: tag["path"]
                    .as_str()
                    .filter(|key| !key.is_empty() && key.len() <= 255)
                    .context("MQTT tag key is invalid")?
                    .into(),
                data_type: tag["dataType"]
                    .as_str()
                    .context("MQTT tag is missing its type")?
                    .into(),
                stale_after_ms,
            };
            topics.entry((*topic).to_owned()).or_default().push(mapped);
        }
        ensure!(
            topics.values().map(Vec::len).sum::<usize>() <= 1024,
            "At most 1,024 readable MQTT tags are supported"
        );
        let client_id = format!("scamatic-{}", &random_token()?[..16]);
        let options = mqtt_options(client_id)?;
        let topics = Arc::new(topics);
        let state = Arc::new(RwLock::new(FeedState::default()));
        let (updates, _) = watch::channel(());
        let task = tokio::spawn(run(options, topics.clone(), state.clone(), updates.clone()));
        Ok(Some(Self {
            topics,
            state,
            updates,
            task,
        }))
    }

    pub fn subscribe(&self) -> watch::Receiver<()> {
        self.updates.subscribe()
    }

    pub async fn snapshot(&self) -> (Vec<Value>, bool) {
        let state = self.state.read().await;
        let now = Utc::now().timestamp_millis();
        let events = self.topics.values().flatten().map(|tag| {
            let sample = state.samples.get(&tag.id);
            let quality = match (state.online, sample) {
                (false, _) => "disconnected",
                (true, Some(sample)) if sample.generation == state.generation
                    && tag.stale_after_ms.is_none_or(|limit| now.saturating_sub(sample.timestamp) <= limit) => "good",
                _ => "stale",
            };
            let timestamp = sample.map(|sample| sample.timestamp);
            json!({"tagId":tag.id,"value":sample.map(|sample| &sample.value),"quality":quality,
                "sourceTimestamp":timestamp,"receivedAt":sample.map(|sample| sample.received_at),"sequence":timestamp})
        }).collect();
        (events, state.online)
    }
}

fn mqtt_options(client_id: String) -> Result<MqttOptions> {
    let configured = env::var("RUNTIME_MQTT_URL")
        .context("Set RUNTIME_MQTT_URL for the published MQTT source")?;
    let url = Url::parse(&configured).map_err(|_| anyhow::anyhow!("Invalid RUNTIME_MQTT_URL"))?;
    let host = url.host_str().context("MQTT broker host is missing")?;
    let laboratory = env::var("SCAMATIC_LOCAL_TEST").as_deref() == Ok("1")
        && (host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.is_loopback()));
    ensure!(
        (url.scheme() == "mqtts" || (laboratory && url.scheme() == "mqtt"))
            && url.username().is_empty()
            && url.password().is_none()
            && matches!(url.path(), "" | "/")
            && url.query().is_none()
            && url.fragment().is_none(),
        "Use an mqtts:// broker URL without embedded credentials"
    );
    let secure = url.scheme() == "mqtts";
    let mut options = MqttOptions::new(
        client_id,
        host.trim_matches(['[', ']']),
        url.port().unwrap_or(if secure { 8883 } else { 1883 }),
    );
    options.set_keep_alive(Duration::from_secs(15));
    options.set_max_packet_size(MAX_PACKET, MAX_PACKET);
    let username = env::var("RUNTIME_MQTT_USERNAME").unwrap_or_default();
    let password = env::var("RUNTIME_MQTT_PASSWORD").unwrap_or_default();
    ensure!(
        (laboratory && username.is_empty() && password.is_empty())
            || (!username.is_empty()
                && !password.is_empty()
                && username.len() <= 256
                && password.len() <= 2048),
        "Set target MQTT username and password for a read-only account"
    );
    if !username.is_empty() {
        options.set_credentials(username, password);
    }
    if secure {
        let transport = match env::var("RUNTIME_MQTT_CA_FILE")
            .ok()
            .filter(|value| !value.is_empty())
        {
            Some(path) => {
                let file = std::fs::File::open(path)
                    .map_err(|_| anyhow::anyhow!("Cannot read configured MQTT CA certificate"))?;
                use std::io::Read;
                let mut pem = Vec::new();
                file.take(128 * 1024)
                    .read_to_end(&mut pem)
                    .map_err(|_| anyhow::anyhow!("Cannot read configured MQTT CA certificate"))?;
                Transport::tls(pem, None, None)
            }
            None => Transport::tls_with_default_config(),
        };
        options.set_transport(transport);
    }
    Ok(options)
}

async fn run(
    options: MqttOptions,
    topics: Arc<HashMap<String, Vec<Tag>>>,
    state: Arc<RwLock<FeedState>>,
    updates: watch::Sender<()>,
) {
    let subscriptions: Vec<_> = topics
        .keys()
        .cloned()
        .map(|topic| SubscribeFilter::new(topic, QoS::AtLeastOnce))
        .collect();
    let mut retry = Duration::from_millis(250);
    loop {
        let (client, mut event_loop) = AsyncClient::new(options.clone(), 8);
        while let Ok(event) = event_loop.poll().await {
            match event {
                Event::Incoming(Incoming::ConnAck(_)) => {
                    // MQTT allows delivery of retained samples before SUBACK.
                    state.write().await.generation += 1;
                    if client.try_subscribe_many(subscriptions.clone()).is_err() {
                        break;
                    }
                }
                Event::Incoming(Incoming::SubAck(ack)) => {
                    if ack.return_codes.len() != subscriptions.len()
                        || ack
                            .return_codes
                            .iter()
                            .any(|code| !matches!(code, SubscribeReasonCode::Success(_)))
                    {
                        break;
                    }
                    let mut state = state.write().await;
                    state.online = true;
                    retry = Duration::from_millis(250);
                    updates.send_replace(());
                }
                Event::Incoming(Incoming::Publish(message)) => {
                    let Some(tags) = topics.get(&message.topic) else {
                        continue;
                    };
                    let Ok(frame) = serde_json::from_slice::<Frame>(&message.payload) else {
                        continue;
                    };
                    let now = Utc::now().timestamp_millis();
                    if frame.ts <= 0 || frame.ts > now.saturating_add(30_000) {
                        continue;
                    }
                    let mut state = state.write().await;
                    let generation = state.generation;
                    let mut changed = false;
                    for tag in tags {
                        let Some(value) = frame
                            .values
                            .get(&tag.key)
                            .and_then(|value| typed_value(value, &tag.data_type))
                        else {
                            continue;
                        };
                        if let Some(previous) = state.samples.get(&tag.id) {
                            if previous.timestamp > frame.ts
                                || (previous.timestamp == frame.ts
                                    && (previous.generation == generation
                                        || previous.value != value))
                            {
                                continue;
                            }
                        }
                        state.samples.insert(
                            tag.id.clone(),
                            Sample {
                                value,
                                timestamp: frame.ts,
                                received_at: now,
                                generation,
                            },
                        );
                        changed = true;
                    }
                    if changed {
                        updates.send_replace(());
                    }
                }
                _ => {}
            }
        }
        {
            let mut state = state.write().await;
            if state.online {
                state.online = false;
                updates.send_replace(());
            }
        }
        tokio::time::sleep(retry).await;
        retry = (retry * 2).min(Duration::from_secs(5));
    }
}
