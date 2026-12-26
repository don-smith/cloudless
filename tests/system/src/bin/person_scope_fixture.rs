#![forbid(unsafe_code)]
//! Synthetic records and small retained blobs via the public SDK, not Core.

use std::{process::ExitCode, time::Duration};

use cloudless_package_sdk::capabilities::{
    blobs::{BlobDescriptor, Blobs},
    content_views::{BlobContentFile, ContentViews},
    record_log::{CatalogCursor, PersonScopeId, RecordLog, RecordLogEvent},
};
use cloudless_package_sdk::{Activation, BackendError, Context, Router};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[tokio::main]
async fn main() -> ExitCode {
    Router::new(|activation: Activation| async move { Ok(activation.data_directory().to_owned()) })
        .request("proof.create", |ctx, input| reply(create(ctx, input)))
        .request("proof.list", |ctx, input| reply(list(ctx, input)))
        .request("proof.discover", |ctx, _input: Value| reply(discover(ctx)))
        .request("proof.append", |ctx, input| reply(append(ctx, input)))
        .request("proof.replay", |ctx, input| reply(replay(ctx, input)))
        .request("proof.put", |ctx, input| reply(put(ctx, input)))
        .request("proof.retain", |ctx, input| reply(retain(ctx, input)))
        .request("proof.read", |ctx, input| reply(read(ctx, input)))
        .request("proof.view", |ctx, input| reply(view(ctx, input)))
        .run()
        .await
}

type Fixture = Context<std::path::PathBuf>;

async fn reply(
    work: impl Future<Output = Result<Value, BackendError>>,
) -> Result<Value, BackendError> {
    Ok(work
        .await
        .unwrap_or_else(|error| json!({"error":error.code()})))
}

fn invalid() -> BackendError {
    BackendError::new("proof.invalid_fixture_value", false, json!({}))
}
fn text<'a>(input: &'a Value, field: &str) -> Result<&'a str, BackendError> {
    input[field].as_str().ok_or_else(invalid)
}
fn scope(input: &Value) -> Result<PersonScopeId, BackendError> {
    PersonScopeId::parse(text(input, "scopeId")?)
}
fn blob(input: &Value) -> Result<BlobDescriptor, BackendError> {
    serde_json::from_value(input["blob"].clone()).map_err(|_| invalid())
}
fn records(ctx: &Fixture) -> Result<RecordLog, BackendError> {
    RecordLog::from_initialization(ctx.initialization(), ctx.capabilities().clone())
}
fn blobs(ctx: &Fixture) -> Result<Blobs, BackendError> {
    Blobs::from_initialization(ctx.initialization(), ctx.capabilities().clone())
}

async fn create(ctx: Fixture, input: Value) -> Result<Value, BackendError> {
    let id = records(&ctx)?
        .create_person_scope(text(&input, "creationToken")?)
        .await?;
    Ok(json!({"scopeId":id.as_str()}))
}

async fn list(ctx: Fixture, input: Value) -> Result<Value, BackendError> {
    let after = input
        .get("after")
        .map(|_| CatalogCursor::parse(text(&input, "after")?))
        .transpose()?;
    let page = records(&ctx)?.list_person_scopes(after.as_ref()).await?;
    let mut output = json!({"scopes":page.scopes.iter().map(|id| json!({"scopeId":id.as_str()})).collect::<Vec<_>>()});
    if let Some(cursor) = page.next {
        output["next"] = json!(cursor.as_str());
    }
    Ok(output)
}

async fn discover(ctx: Fixture) -> Result<Value, BackendError> {
    let mut sub = records(&ctx)?.subscribe_person_scopes().await?;
    let initial = sub.next().await.ok_or_else(invalid)?;
    sub.close().await;
    initial?;
    Ok(json!({"changed":true}))
}

async fn append(ctx: Fixture, input: Value) -> Result<Value, BackendError> {
    let log = records(&ctx)?;
    let mut record = json!({"text": text(&input, "text")?});
    if input.get("blob").is_some() {
        record["blob"] = json!(blob(&input)?);
    }
    let bytes = serde_json::to_vec(&record).map_err(|_| invalid())?;
    let result = if input.get("scopeId").is_some() {
        let selected = log.person_scope(scope(&input)?)?;
        let result = selected.append("proof.record", &bytes).await?;
        let mut opened = selected
            .open(std::slice::from_ref(&result.sealed_record))
            .await?;
        if !matches!(opened.pop(), Some(cloudless_package_sdk::capabilities::record_log::OpenResult::Ready(row)) if row.canonical == bytes)
        {
            return Err(invalid());
        }
        result
    } else {
        log.append("proof.record", &bytes).await?
    };
    Ok(json!({"recordId":result.record_id.as_str()}))
}

async fn replay(ctx: Fixture, input: Value) -> Result<Value, BackendError> {
    let log = records(&ctx)?;
    let mut sub = if input.get("scopeId").is_some() {
        log.person_scope(scope(&input)?)?.subscribe(None).await?
    } else {
        log.subscribe(None).await?
    };
    let mut rows = Vec::new();
    // Bound a single fixture observation while it waits for the local replay prefix.
    // An empty/incomplete observation is not proof of absence or catch-up.
    let replay = tokio::time::timeout(Duration::from_secs(1), async {
        while rows.len() < 8 {
            let Some(delivery) = sub.next().await.transpose()? else {
                break;
            };
            let end = match delivery.event() {
                RecordLogEvent::Record(row) => {
                    let mut record: Value =
                        serde_json::from_slice(&row.canonical).map_err(|_| invalid())?;
                    record["recordId"] = json!(row.record_id.as_str());
                    rows.push(record);
                    false
                }
                RecordLogEvent::ReplayEnd(_) => true,
                _ => false,
            };
            delivery.acknowledge().await?;
            if end {
                break;
            }
        }
        Ok::<(), BackendError>(())
    })
    .await;
    sub.close().await;
    if let Ok(result) = replay {
        result?;
    }
    Ok(json!({"records":rows}))
}

async fn put(ctx: Fixture, input: Value) -> Result<Value, BackendError> {
    let text = text(&input, "text")?;
    const PATH: &str = "synthetic-blob.txt";
    tokio::fs::write(ctx.state().join(PATH), text)
        .await
        .map_err(|_| invalid())?;
    let sha = Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let descriptor = blobs(&ctx)?
        .person_scope(scope(&input)?)?
        .put("proof", PATH, &sha, text.len() as u64)
        .await?;
    Ok(json!({"blob":descriptor}))
}

async fn retain(ctx: Fixture, input: Value) -> Result<Value, BackendError> {
    let scoped = blobs(&ctx)?.person_scope(scope(&input)?)?;
    let mut changes = scoped.subscribe().await?;
    let initial = changes.next().await.ok_or_else(invalid)?;
    changes.close().await;
    initial?;
    scoped.retain("proof", &[blob(&input)?], true).await?;
    scoped.prefer_fetch("proof").await?;
    Ok(json!({}))
}

async fn read(ctx: Fixture, input: Value) -> Result<Value, BackendError> {
    let blobs = blobs(&ctx)?;
    let blob = blob(&input)?;
    let offset = input["offset"].as_u64().unwrap_or(0);
    let max = input["maxBytes"].as_u64().unwrap_or(128) as usize;
    let bytes = if input.get("scopeId").is_some() {
        blobs
            .person_scope(scope(&input)?)?
            .read(&blob, offset, max)
            .await?
    } else {
        blobs.read(&blob, offset, max).await?
    };
    Ok(json!({"text":String::from_utf8(bytes).map_err(|_| invalid())?}))
}

async fn view(ctx: Fixture, input: Value) -> Result<Value, BackendError> {
    let views =
        ContentViews::from_initialization(ctx.initialization(), ctx.capabilities().clone())?;
    let blob = blob(&input)?;
    let opened = views
        .open_blobs(
            "index.html",
            &[BlobContentFile {
                path: "index.html".into(),
                blob_id: blob.blob_id,
                sha256: blob.sha256,
                size: blob.size,
            }],
        )
        .await?;
    views.close(&opened.view).await?;
    Ok(json!({"opened":true}))
}
