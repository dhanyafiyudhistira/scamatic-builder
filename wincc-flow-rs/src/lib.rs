use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_NODES: usize = 5_000;
const MAX_WIDGETS: usize = 250;
const SCAMATIC_MARKER: &str = "SCAMATIC_BUILDER_EXPORT_V1\n";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowPreview {
    flow_name: String,
    widgets: Vec<Widget>,
    skipped_widgets: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Widget {
    key: String,
    #[serde(rename = "type")]
    kind: &'static str,
    name: String,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reference: Option<DataReference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    range: Option<GaugeRange>,
}

#[derive(Serialize)]
struct GaugeRange {
    min: f64,
    max: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DataReference {
    name: String,
    data_type: &'static str,
    unit: String,
}

pub fn preview(input: &[u8]) -> Result<FlowPreview, &'static str> {
    if input.len() > MAX_BYTES {
        return Err("Flow JSON exceeds the 2 MB import limit.");
    }
    let document: Value =
        serde_json::from_slice(input.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(input))
            .map_err(|_| "Flow JSON is not valid JSON.")?;
    let nodes = document
        .as_array()
        .or_else(|| document["nodes"].as_array())
        .or_else(|| document["flows"].as_array())
        .ok_or("Choose a Node-RED flow JSON file containing an array of nodes.")?;
    if nodes.is_empty() || nodes.len() > MAX_NODES {
        return Err("Flow JSON must contain between 1 and 5,000 nodes.");
    }
    if nodes.iter().any(|node| node["type"].as_str().is_none()) {
        return Err("Every Node-RED entry must have a node type.");
    }
    let mut result = if let Some(metadata) = scamatic_metadata(nodes)? {
        from_scamatic(&metadata)
    } else {
        from_dashboard(nodes)
    };
    let mut seen = HashSet::new();
    result
        .widgets
        .retain(|widget| seen.insert(widget.key.clone()));
    if result.widgets.len() > MAX_WIDGETS {
        return Err("Flow JSON contains more than 250 importable WinCC widgets.");
    }
    Ok(result)
}

fn scamatic_metadata(nodes: &[Value]) -> Result<Option<Value>, &'static str> {
    let mut exports = nodes.iter().filter_map(|node| {
        (node["type"].as_str() == Some("comment"))
            .then_some(&node["info"])
            .and_then(Value::as_str)
            .and_then(|info| info.strip_prefix(SCAMATIC_MARKER))
    });
    let Some(raw) = exports.next() else {
        return Ok(None);
    };
    if exports.next().is_some() {
        return Err("Choose a flow exported from a single SCAMATIC project.");
    }
    let metadata: Value =
        serde_json::from_str(raw).map_err(|_| "SCAMATIC flow metadata is invalid.")?;
    if metadata["format"] != "scamatic-builder"
        || metadata["version"] != 1
        || metadata["components"].as_array().is_none()
        || metadata["tags"].as_array().is_none()
        || metadata["project"]["id"].as_str().is_none()
    {
        return Err("SCAMATIC flow metadata is unsupported or incomplete.");
    }
    Ok(Some(metadata))
}

fn from_scamatic(metadata: &Value) -> FlowPreview {
    let project = &metadata["project"];
    let project_id = bounded(&project["id"], 160);
    let tags: HashMap<_, _> = metadata["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|tag| tag["id"].as_str().map(|id| (id, tag)))
        .collect();
    let mut output = FlowPreview {
        flow_name: first_text([&project["name"]], "SCAMATIC flow"),
        widgets: Vec::new(),
        skipped_widgets: 0,
    };
    for component in metadata["components"].as_array().into_iter().flatten() {
        let kind = match component["type"].as_str().unwrap_or_default() {
            "text-label" => "text-label",
            "indicator-lamp" => "indicator-lamp",
            "value-span" => "value-span",
            "gauge" => "gauge",
            "control-button" => "control-button",
            _ => {
                output.skipped_widgets += 1;
                continue;
            }
        };
        let component_id = bounded(&component["id"], 160);
        if component["visible"] == false || component_id.is_empty() {
            output.skipped_widgets += 1;
            continue;
        }
        let name = first_text([&component["name"]], kind);
        let label = first_text([&component["properties"]["label"]], &name);
        let tag = component["tagIds"]
            .as_array()
            .and_then(|ids| ids.first())
            .and_then(Value::as_str)
            .and_then(|id| tags.get(id).copied());
        let reference = tag.and_then(|tag| {
            data_reference(&tag["name"], &tag["dataType"], &tag["engineering"]["unit"])
        });
        let range = if kind == "gauge" && component["properties"]["rangeMode"] == "custom" {
            gauge_range(&component["properties"])
        } else if kind == "gauge" {
            tag.and_then(|tag| gauge_range(&tag["engineering"]))
        } else {
            None
        };
        output.widgets.push(Widget {
            key: format!("scada:{}:{project_id}:{component_id}", project_id.len()),
            kind,
            name,
            label,
            reference,
            range,
        });
    }
    output
}

fn from_dashboard(nodes: &[Value]) -> FlowPreview {
    let mut output = FlowPreview {
        flow_name: nodes
            .iter()
            .find(|node| node["type"] == "tab")
            .map(|node| first_text([&node["label"], &node["name"]], "Node-RED flow"))
            .unwrap_or_else(|| "Node-RED flow".to_owned()),
        widgets: Vec::new(),
        skipped_widgets: 0,
    };
    for (index, node) in nodes.iter().enumerate() {
        let node_type = node["type"].as_str().unwrap_or_default();
        let kind = match node_type {
            "ui_gauge" | "ui-gauge" => "gauge",
            "ui_led" | "ui-led" => "indicator-lamp",
            "ui_text" | "ui-text" => "value-span",
            "ui_button" | "ui-button" | "ui_switch" | "ui-switch" => "control-button",
            "ui_tab" | "ui_group" | "ui_base" | "ui_page" | "ui_theme" | "ui-page" | "ui-group"
            | "ui-base" | "ui-theme" | "ui-link" | "ui-spacer" => continue,
            kind if kind.starts_with("ui_") || kind.starts_with("ui-") => {
                output.skipped_widgets += 1;
                continue;
            }
            _ => continue,
        };
        let label = first_text([&node["label"], &node["title"], &node["name"]], kind);
        let node_id = bounded(&node["id"], 160);
        let key = if node_id.is_empty() {
            format!("dashboard-row:{}:{index}", output.flow_name)
        } else {
            format!("dashboard:{node_id}")
        };
        // Only an explicit topic is a reference. Display labels and template expressions are not.
        let topic = bounded(&node["topic"], 160);
        let data_type = match kind {
            "gauge" => "number",
            "indicator-lamp" | "control-button" => "boolean",
            _ => "",
        };
        let reference = if topic.contains('{') || topic.contains('}') {
            None
        } else {
            data_reference(&node["topic"], &Value::from(data_type), &node["unit"])
        };
        output.widgets.push(Widget {
            key,
            kind,
            name: label.clone(),
            label,
            reference,
            range: if kind == "gauge" {
                gauge_range(node)
            } else {
                None
            },
        });
    }
    output
}

fn gauge_range(value: &Value) -> Option<GaugeRange> {
    let read = |value: &Value| {
        value
            .as_f64()
            .or_else(|| value.as_str()?.trim().parse::<f64>().ok())
            .filter(|number| number.is_finite())
    };
    let min = read(&value["min"])?;
    let max = read(&value["max"])?;
    (min < max).then_some(GaugeRange { min, max })
}

fn data_reference(name: &Value, data_type: &Value, unit: &Value) -> Option<DataReference> {
    let name = bounded(name, 160);
    if name.is_empty() {
        return None;
    }
    Some(DataReference {
        name,
        data_type: match data_type.as_str().unwrap_or_default() {
            "number" => "number",
            "boolean" => "boolean",
            "string" => "string",
            "enum" => "enum",
            "datetime" => "datetime",
            _ => "unknown",
        },
        unit: bounded(unit, 24),
    })
}

fn first_text<const N: usize>(values: [&Value; N], fallback: &str) -> String {
    values
        .iter()
        .map(|value| bounded(value, 160))
        .find(|value| !value.is_empty())
        .unwrap_or_else(|| fallback.to_owned())
}

fn bounded(value: &Value, limit: usize) -> String {
    value
        .as_str()
        .unwrap_or_default()
        .trim()
        .chars()
        .filter(|character| !character.is_control())
        .scan(0, |length, character| {
            *length += character.len_utf16();
            (*length <= limit).then_some(character)
        })
        .collect()
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::{MAX_BYTES, preview};
    use std::cell::RefCell;

    thread_local! {
        static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
        static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn reserve_input(length: usize) -> *mut u8 {
        if length > MAX_BYTES {
            return std::ptr::null_mut();
        }
        INPUT.with_borrow_mut(|input| {
            input.resize(length, 0);
            input.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn preview_flow() -> *const u8 {
        let output = INPUT.with_borrow_mut(|input| {
            let result = match preview(input) {
                Ok(report) => serde_json::to_vec(&report),
                Err(message) => serde_json::to_vec(&serde_json::json!({ "error": message })),
            };
            *input = Vec::new();
            result.expect("the preview contains only serializable fields")
        });
        OUTPUT.with_borrow_mut(|buffer| {
            *buffer = output;
            buffer.as_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn output_length() -> usize {
        OUTPUT.with_borrow(Vec::len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn scada_metadata_retains_labels_and_references_without_runtime_configuration() {
        let metadata = json!({
            "format": "scamatic-builder", "version": 1, "project": { "id": "plant", "name": "Plant" },
            "tags": [{ "id": "level", "name": "Tank level", "dataType": "number",
                "path": "private.address", "engineering": { "unit": "%" }, "password": "secret" }],
            "components": [
                { "id": "g1", "type": "gauge", "name": "Level", "tagIds": ["level"] },
                { "id": "label", "type": "text-label", "properties": { "label": "Tank" } },
                { "id": "chart", "type": "chart" }
            ]
        });
        let flow = json!([
            { "type": "ui_gauge", "id": "generated-gauge" },
            { "type": "comment", "info": format!("{SCAMATIC_MARKER}{metadata}") }
        ]);
        let report = preview(flow.to_string().as_bytes()).unwrap();
        assert_eq!(report.widgets.len(), 2);
        assert_eq!(report.skipped_widgets, 1);
        assert_eq!(report.widgets[0].reference.as_ref().unwrap().unit, "%");
        assert!(report.widgets[1].reference.is_none());
        let text = serde_json::to_string(&report).unwrap();
        assert!(!text.contains("private.address") && !text.contains("secret"));
    }

    #[test]
    fn previews_generic_dashboard_nodes_without_running_flow_code() {
        let flow = br#"{"flows":[{"type":"tab","label":"Example"},
            {"type":"ui-gauge","id":"g1","name":"Pressure","topic":"Pressure","unit":"bar"},
            {"type":"ui_button","id":"b1","name":"Reset","topic":"{{msg.topic}}"},
            {"type":"ui_chart","id":"c1"},{"type":"function","func":"throw Error()"}]}"#;
        let report = preview(flow).unwrap();
        assert_eq!(report.flow_name, "Example");
        assert_eq!(report.widgets.len(), 2);
        assert_eq!(report.skipped_widgets, 1);
        assert!(report.widgets[1].reference.is_none());
    }

    #[test]
    fn rejects_invalid_and_oversized_documents() {
        assert!(preview(b"[1]").is_err());
        assert!(preview(b"{}").is_err());
        assert!(preview(b"[").is_err());
        assert!(preview(&vec![b' '; MAX_BYTES + 1]).is_err());
        assert!(
            preview(br#"[{"type":"comment","info":"SCAMATIC_BUILDER_EXPORT_V1\n{}"}]"#).is_err()
        );
    }
}
