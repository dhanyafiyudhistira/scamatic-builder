use crate::package::{Deployment, hash};
use anyhow::{Context, Result, bail, ensure};
use mongodb::{
    Client, Collection, IndexModel,
    bson::{DateTime, Document, doc, oid::ObjectId},
    options::{ClientOptions, IndexOptions},
};
use serde_json::Value;
use std::{env, time::Duration};

const REGISTRY: &str = "scamatic_axum_deployment";
const COMMANDS: &str = "scamatic_axum_commands";

pub struct Store {
    registry: Collection<Document>,
    commands: Collection<Document>,
}

impl Store {
    pub async fn connect(deployment: &Deployment) -> Result<Self> {
        let uri = env::var("MONGO_URI")
            .context("Set a dedicated MONGO_URI with an explicit database name")?;
        let mut options = ClientOptions::parse(uri)
            .await
            .map_err(|_| anyhow::anyhow!("Invalid or unreachable MongoDB configuration"))?;
        options.max_pool_size = Some(8);
        options.min_pool_size = Some(0);
        options.server_selection_timeout = Some(Duration::from_secs(5));
        options.connect_timeout = Some(Duration::from_secs(5));
        options.app_name = Some("scamatic-hosted-axum".into());
        let client = Client::with_options(options)
            .map_err(|_| anyhow::anyhow!("Invalid MongoDB configuration"))?;
        let db = client
            .default_database()
            .context("MONGO_URI must name a dedicated database")?;
        let registry = db.collection::<Document>(REGISTRY);
        let commands = db.collection::<Document>(COMMANDS);
        let owner = registry
            .find_one(doc! {"_id": "active"})
            .await
            .map_err(|_| anyhow::anyhow!("Cannot load runtime deployment registry"))?;
        if owner.is_none() {
            for collection in db
                .list_collection_names()
                .await
                .map_err(|_| anyhow::anyhow!("Cannot inspect runtime database"))?
            {
                if collection != REGISTRY && !collection.starts_with("system.") {
                    bail!("The first Axum deployment requires its own empty MongoDB database");
                }
            }
        }
        let desired = Self::registry_document(deployment);
        if let Some(current) = owner {
            ensure!(
                current.get_str("deploymentId") == Ok(deployment.deployment_id.as_str())
                    && current.get_str("projectId") == Ok(deployment.project.id.as_str()),
                "Runtime database belongs to another project"
            );
            let old = current
                .get_i64("version")
                .context("Runtime deployment registry is invalid")?;
            let old_version_id = current
                .get_str("versionId")
                .context("Runtime deployment registry is invalid")?;
            let old_checksum = current
                .get_str("payloadChecksum")
                .context("Runtime deployment registry is invalid")?;
            ensure!(
                old <= deployment.version_number,
                "A newer runtime is active. Publish a new version to roll back project content"
            );
            if old == deployment.version_number {
                ensure!(
                    old_version_id == deployment.version_id
                        && old_checksum == deployment.payload_checksum,
                    "Published version has conflicting content"
                );
            } else {
                let result = registry.replace_one(doc! {"_id":"active", "deploymentId": &deployment.deployment_id, "version": old, "payloadChecksum": old_checksum}, desired)
                    .await.map_err(|_| anyhow::anyhow!("Cannot activate runtime deployment"))?;
                ensure!(
                    result.matched_count == 1,
                    "Runtime deployment changed during startup"
                );
            }
        } else if registry.insert_one(desired).await.is_err() {
            bail!(
                "Runtime database was initialized concurrently. Restart to recheck the active deployment"
            );
        }
        for index in [
            IndexModel::builder()
                .keys(doc! {"expiresAt": 1})
                .options(IndexOptions::builder().expire_after(Duration::ZERO).build())
                .build(),
            IndexModel::builder()
                .keys(doc! {"versionId": 1, "createdAt": -1, "order": -1})
                .build(),
        ] {
            commands
                .create_index(index)
                .await
                .map_err(|_| anyhow::anyhow!("Cannot initialize hosted command history"))?;
        }
        Ok(Self { registry, commands })
    }

    fn registry_document(deployment: &Deployment) -> Document {
        doc! {"_id":"active", "deploymentId": &deployment.deployment_id, "projectId": &deployment.project.id,
        "version": deployment.version_number, "versionId": &deployment.version_id, "payloadChecksum": &deployment.payload_checksum}
    }

    pub async fn active(&self, deployment: &Deployment) -> Result<bool> {
        Ok(self
            .registry
            .find_one(Self::registry_document(deployment))
            .await
            .map_err(|_| anyhow::anyhow!("Runtime database unavailable"))?
            .is_some())
    }

    pub async fn recent_commands(&self, deployment: &Deployment) -> Result<Vec<Value>> {
        let mut commands = self
            .commands
            .find(Self::current_history(deployment))
            .sort(doc! {"createdAt": -1, "order": -1})
            .limit(200)
            .await?;
        let mut result = Vec::new();
        while commands.advance().await? {
            let value: Document = commands.deserialize_current()?;
            result.push(serde_json::from_str(value.get_str("result")?)?);
        }
        Ok(result)
    }

    pub async fn simulation_state(&self, deployment: &Deployment) -> Result<Vec<Value>> {
        let mut events = self
            .commands
            .aggregate([
                doc! {"$match": Self::current_history(deployment)},
                doc! {"$sort": {"createdAt": -1, "order": -1}},
                doc! {"$group": {"_id": {"componentId": "$componentId", "reset": {"$ifNull": ["$reset", false]}}, "latest": {"$first": "$$ROOT"}}},
                doc! {"$sort": {"latest.createdAt": 1, "latest.order": 1}},
            ])
            .await?;
        let mut result = Vec::new();
        while events.advance().await? {
            let event = events.deserialize_current()?;
            result.push(serde_json::from_str(
                event.get_document("latest")?.get_str("result")?,
            )?);
        }
        Ok(result)
    }

    pub async fn last_tag_command(
        &self,
        deployment: &Deployment,
        tag_id: &str,
    ) -> Result<Option<Value>> {
        let mut filter = Self::current_history(deployment);
        filter.insert(
            "$or",
            vec![doc! {"tagId": tag_id}, doc! {"changedTagIds": tag_id}],
        );
        self.latest_command(filter).await
    }

    pub async fn last_component_command(
        &self,
        deployment: &Deployment,
        component_id: &str,
    ) -> Result<Option<Value>> {
        let mut filter = Self::current_history(deployment);
        filter.insert("componentId", component_id);
        self.latest_command(filter).await
    }

    async fn latest_command(&self, filter: Document) -> Result<Option<Value>> {
        self.commands
            .find_one(filter)
            .sort(doc! {"createdAt": -1, "order": -1})
            .await?
            .map(|record| Ok(serde_json::from_str(record.get_str("result")?)?))
            .transpose()
    }

    fn current_history(deployment: &Deployment) -> Document {
        doc! {"versionId": &deployment.version_id, "expiresAt": {"$gt": DateTime::now()}}
    }

    fn command_key(deployment: &Deployment, request_id: &str) -> String {
        hash(format!("{}\0{request_id}", deployment.version_id))
    }

    pub async fn command(
        &self,
        deployment: &Deployment,
        request_id: &str,
    ) -> Result<Option<(String, Value)>> {
        self.commands.find_one(doc! {"_id": Self::command_key(deployment, request_id), "expiresAt": {"$gt": DateTime::now()}})
            .await?.map(|record| Ok((record.get_str("inputHash")?.to_owned(), serde_json::from_str(record.get_str("result")?)?))).transpose()
    }

    pub async fn save_command(
        &self,
        deployment: &Deployment,
        request_id: &str,
        input_hash: &str,
        result: &Value,
    ) -> Result<()> {
        let now = DateTime::now();
        let expires = DateTime::from_millis(now.timestamp_millis() + 7 * 24 * 60 * 60 * 1000);
        let component_id = result["componentId"]
            .as_str()
            .context("Missing command component")?;
        let tag_id = result["tagId"].as_str().context("Missing command tag")?;
        let changed_tags: Vec<&str> = result["changes"]
            .as_object()
            .into_iter()
            .flat_map(|changes| changes.keys().map(String::as_str))
            .collect();
        self.commands.insert_one(doc! { "_id": Self::command_key(deployment, request_id), "versionId": &deployment.version_id,
            "componentId": component_id, "tagId": tag_id, "order": ObjectId::new(), "inputHash": input_hash,
            "reset": result["value"]["mode"] == "reset", "changedTagIds": changed_tags,
            "result": serde_json::to_string(result)?, "createdAt": now, "expiresAt": expires }).await?;
        Ok(())
    }
}
