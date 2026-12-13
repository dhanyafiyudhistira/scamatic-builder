use serde::Serialize;
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub id: String,
    order: usize,
    pub component_id: String,
    rpc_method: String,
    pub value: bool,
    pub delay_ms: u64,
    #[serde(skip)]
    pub tag_id: String,
    #[serde(skip)]
    pub feedback_tag_id: Option<String>,
}

pub fn component<'a>(schema: &'a Value, id: &str) -> Option<&'a Value> {
    schema["components"]
        .as_array()?
        .iter()
        .find(|item| item["id"] == id)
}

fn tag<'a>(schema: &'a Value, id: &Value) -> Option<&'a Value> {
    schema["tags"]
        .as_array()?
        .iter()
        .find(|item| item["id"] == *id)
}

pub fn role_allows(component: &Value) -> bool {
    matches!(
        component["properties"]["requiredRole"]
            .as_str()
            .unwrap_or("OPERATOR"),
        "VIEWER" | "OPERATOR"
    )
}

pub fn supervisor<'a>(schema: &'a Value, component_id: &str) -> Option<&'a str> {
    schema["components"].as_array()?.iter().find(|item| {
        item["type"] == "operation-shifter" && controls(item).any(|id| id == component_id)
    })?["id"]
        .as_str()
}

fn controls(operation: &Value) -> impl Iterator<Item = &str> {
    operation["properties"]["controlledComponentIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

pub fn requested_mode(value: &Value) -> Option<String> {
    let mode = value["mode"].as_str()?.to_ascii_lowercase();
    matches!(mode.as_str(), "manual" | "auto" | "reset").then_some(mode)
}

pub fn selected_ids(value: &Value) -> Option<HashSet<&str>> {
    let ids = value.as_array()?;
    if ids.len() > 64 {
        return None;
    }
    ids.iter()
        .map(|id| id.as_str().filter(|id| !id.is_empty() && id.len() <= 120))
        .collect()
}

pub fn steps(
    schema: &Value,
    operation: &Value,
    selected: Option<&HashSet<&str>>,
) -> Result<Vec<Step>, &'static str> {
    let supervised: HashSet<_> = controls(operation).collect();
    let mut steps = Vec::new();
    for (index, step) in operation["properties"]["autoSequence"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let id = step["id"].as_str().ok_or("AUTO step is missing an ID.")?;
        if step["enabled"] == false || selected.is_some_and(|ids| !ids.contains(id)) {
            continue;
        }
        let component_id = step["componentId"]
            .as_str()
            .ok_or("AUTO step is missing a control.")?;
        let target = component(schema, component_id)
            .filter(|item| item["type"] == "control-button" && supervised.contains(component_id))
            .ok_or("AUTO step must target a supervised Control Button.")?;
        if !role_allows(target) {
            return Err("The runtime role cannot execute an AUTO step's Control Button.");
        }
        let command = tag(schema, &target["binding"]["tagId"])
            .filter(|tag| {
                tag["dataType"] == "boolean"
                    && matches!(tag["access"].as_str(), Some("write" | "read-write"))
            })
            .ok_or("AUTO step requires a writable boolean command tag.")?;
        let properties = &target["properties"];
        let feedback = properties["feedbackTagId"]
            .as_str()
            .filter(|id| !id.is_empty());
        if let Some(id) = feedback {
            tag(schema, &json!(id))
                .filter(|tag| {
                    tag["dataType"] == "boolean"
                        && matches!(tag["access"].as_str(), Some("read" | "read-write"))
                })
                .ok_or("AUTO step feedback must use a readable boolean tag.")?;
        }
        let rpc_method = properties["rpcMethod"]
            .as_str()
            .filter(|method| !method.is_empty())
            .or_else(|| {
                step["rpcMethod"]
                    .as_str()
                    .filter(|method| !method.is_empty())
            })
            .ok_or("AUTO step is missing a control method.")?;
        steps.push(Step {
            id: id.into(),
            order: index + 1,
            component_id: component_id.into(),
            rpc_method: rpc_method.into(),
            value: step["value"]
                .as_bool()
                .ok_or("AUTO step requires a boolean value.")?,
            delay_ms: step["delayMs"]
                .as_u64()
                .filter(|delay| *delay <= 3_600_000)
                .ok_or("AUTO step delay is invalid.")?,
            tag_id: command["id"]
                .as_str()
                .ok_or("AUTO step is missing a command tag ID.")?
                .into(),
            feedback_tag_id: feedback.map(str::to_owned),
        });
    }
    if steps.is_empty() {
        return Err("AUTO mode requires at least one enabled, valid sequence step.");
    }
    Ok(steps)
}

pub fn reset_changes(schema: &Value, operation: &Value) -> Map<String, Value> {
    controls(operation)
        .filter_map(|id| component(schema, id))
        .filter(|target| target["type"] == "control-button")
        .flat_map(|target| {
            [
                &target["binding"]["tagId"],
                &target["properties"]["feedbackTagId"],
            ]
        })
        .filter_map(|id| tag(schema, id))
        .filter(|tag| tag["dataType"] == "boolean")
        .filter_map(|tag| Some((tag["id"].as_str()?.to_owned(), Value::Bool(false))))
        .collect()
}

pub struct Run {
    pub id: String,
    pub operation_request_id: String,
    pub owner: String,
    pub steps: Vec<Step>,
    pub next: usize,
    pub due: Option<Instant>,
}

impl Run {
    pub fn start(&mut self) {
        if self.next == 0 && self.due.is_none() {
            self.due = self
                .steps
                .first()
                .map(|step| Instant::now() + Duration::from_millis(step.delay_ms));
        }
    }

    pub fn acknowledge_step(&mut self) {
        self.next += 1;
        self.due = self
            .steps
            .get(self.next)
            .map(|step| Instant::now() + Duration::from_millis(step.delay_ms));
    }
}
