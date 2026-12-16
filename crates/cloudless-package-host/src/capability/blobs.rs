//! Grant-scoped blob adapter. Async Core calls stay owned by a bounded blocking
//! closure through generation retirement, even when their caller is cancelled.
use super::*;
use cloudless_core::{BlobDescriptor, BlobError, BlobReason, BlobState};

pub(super) fn validate(
    family: &'static str,
    minor: u16,
    definition: &str,
    object: &Map<String, Value>,
) -> Result<(), PackageErrorCode> {
    type Validators = BTreeMap<(&'static str, u16), BTreeMap<String, jsonschema::Validator>>;
    static VALIDATORS: std::sync::OnceLock<Validators> = std::sync::OnceLock::new();
    let validators = VALIDATORS.get_or_init(|| {
        [
            (
                ("blobs", 0),
                include_str!("../../../../contracts/package-capabilities/v1/blobs.schema.json"),
            ),
            (
                ("blobs", 1),
                include_str!("../../../../contracts/package-capabilities/v1/blobs-1.1.schema.json"),
            ),
            (
                ("content-views", 1),
                include_str!(
                    "../../../../contracts/package-capabilities/v1/content-views-1.1.schema.json"
                ),
            ),
            (
                ("principals", 1),
                include_str!(
                    "../../../../contracts/package-capabilities/v1/principals-1.1.schema.json"
                ),
            ),
        ]
        .into_iter()
        .map(|(key, text)| {
            let schema: Value = serde_json::from_str(text).expect("capability schema");
            let defs = schema["$defs"].as_object().expect("definitions");
            let validators = defs
                .keys()
                .map(|name| {
                    (
                        name.clone(),
                        jsonschema::validator_for(
                            &json!({"$defs":defs,"$ref":format!("#/$defs/{name}")}),
                        )
                        .expect("capability validator"),
                    )
                })
                .collect();
            (key, validators)
        })
        .collect()
    });
    if validators
        .get(&(family, minor))
        .and_then(|v| v.get(definition))
        .is_some_and(|v| v.is_valid(&Value::Object(object.clone())))
    {
        Ok(())
    } else {
        Err(PackageErrorCode::CapabilityRequestInvalid)
    }
}

pub(crate) fn descriptor(value: &Value) -> Result<BlobDescriptor, PackageErrorCode> {
    let obj = value
        .as_object()
        .ok_or(PackageErrorCode::CapabilityRequestInvalid)?;
    exact_fields(obj, &["blobId", "sha256", "size"])?;
    let sha = string_field(obj, "sha256")?;
    if sha.len() != 64
        || !sha
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(PackageErrorCode::CapabilityRequestInvalid);
    }
    let mut digest = [0; 32];
    for (i, byte) in digest.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&sha[i * 2..i * 2 + 2], 16)
            .map_err(|_| PackageErrorCode::CapabilityRequestInvalid)?;
    }
    Ok(BlobDescriptor {
        id: string_field(obj, "blobId")?.parse().map_err(blob_error)?,
        sha256: digest,
        size: obj["size"]
            .as_u64()
            .filter(|n| *n <= 16 * 1024 * 1024)
            .ok_or(PackageErrorCode::CapabilityRequestInvalid)?,
    })
}
pub(super) fn descriptor_value(blob: BlobDescriptor) -> Value {
    let sha = blob
        .sha256
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    json!({"blobId":blob.id.to_string(),"sha256":sha,"size":blob.size})
}
pub(super) fn blob_error(error: BlobError) -> PackageErrorCode {
    match error {
        BlobError::InvalidInput => PackageErrorCode::CapabilityRequestInvalid,
        BlobError::Capacity => PackageErrorCode::Overloaded,
        BlobError::Closed => PackageErrorCode::Cancelled,
        BlobError::NotAuthorized
        | BlobError::WaitingForKey
        | BlobError::NotPresent
        | BlobError::Integrity
        | BlobError::Storage => PackageErrorCode::CapabilityUnavailable,
    }
}
fn status_value(status: cloudless_core::BlobStatus) -> Value {
    let state = match status.state {
        BlobState::Absent => "absent",
        BlobState::WaitingForKey => "waiting_for_key",
        BlobState::Queued => "queued",
        BlobState::Fetching => "fetching",
        BlobState::Present => "present",
        BlobState::Unavailable => "unavailable",
        BlobState::Failed => "failed",
    };
    let reason = match status.reason {
        BlobReason::None => "none",
        BlobReason::KeyMissing => "key_missing",
        BlobReason::NoPeer => "no_peer",
        BlobReason::Storage => "storage",
        BlobReason::Integrity => "integrity",
        BlobReason::Capacity => "capacity",
        BlobReason::Cancelled => "cancelled",
    };
    json!({"blob":descriptor_value(status.blob),"state":state,"reason":reason})
}
impl GenerationCapabilities {
    pub(super) async fn blob_work<T: Send + 'static>(
        &self,
        started: Arc<AtomicBool>,
        work: impl FnOnce() -> Result<T, PackageErrorCode> + Send + 'static,
    ) -> Result<T, PackageErrorCode> {
        let fence = self.append_fence.clone();
        self.authority
            .run(&self.limiter, started, move || {
                let _running = fence.enter().ok_or(PackageErrorCode::Cancelled)?;
                work()
            })
            .await?
    }
    pub(super) async fn blobs(
        &self,
        method: &str,
        object: &Map<String, Value>,
        minor: u16,
        started: Arc<AtomicBool>,
    ) -> Result<Value, PackageErrorCode> {
        let definition = match method {
            "put" => "putCall",
            "retain" => "retainCall",
            "release" => "releaseCall",
            "status" => "statusCall",
            "read" => "readCall",
            "prefer_fetch" if minor >= 1 => "preferFetchCall",
            _ => return Err(PackageErrorCode::CapabilityRequestInvalid),
        };
        validate("blobs", minor, definition, object)?;
        if let Some(owner) = object.get("owner").and_then(Value::as_str)
            && (owner.len() > 128 || owner.contains('\0'))
        {
            return Err(PackageErrorCode::CapabilityRequestInvalid);
        }
        let workspace = self
            .scope
            .workspace_id
            .as_str()
            .parse::<cloudless_core::WorkspaceId>()
            .map_err(|_| PackageErrorCode::CapabilityRequestInvalid)?;
        let package = self.scope.package_identity.as_str().to_owned();
        let core = self.core.clone();
        let root = self.scope.data_directory.clone();
        let object = object.clone();
        let method = method.to_owned();
        self.blob_work(started, move || {
            tokio::runtime::Handle::current().block_on(async move {
                let owner = object.get("owner").and_then(Value::as_str).unwrap_or("");
                match method.as_str() {
                    "put" => {
                        let source = crate::content_views::open_source(
                            &root, object["path"].as_str().expect("validated path"),
                        )?;
                        let expected = descriptor(&json!({
                            "blobId": "0".repeat(64), "sha256": object["sha256"], "size": object["size"],
                        }))?;
                        core.put_blob(workspace, &package, owner, source, expected.sha256, expected.size)
                            .await.map(descriptor_value).map_err(blob_error)
                    }
                    "retain" => {
                        let blobs = object["blobs"].as_array().expect("validated descriptors")
                            .iter().map(descriptor).collect::<Result<Vec<_>, _>>()?;
                        core.retain_blobs(workspace, &package, owner, blobs,
                            object["fetch"].as_bool().expect("validated fetch"))
                            .await.map_err(blob_error)?;
                        Ok(json!({}))
                    }
                    "release" => {
                        core.release_blobs(workspace, &package, owner).await.map_err(blob_error)?;
                        Ok(json!({}))
                    }
                    "prefer_fetch" => {
                        core.prefer_blob_fetch(workspace, &package, owner).await.map_err(blob_error)?;
                        Ok(json!({}))
                    }
                    "status" => {
                        let blobs = object["blobs"].as_array().expect("validated descriptors")
                            .iter().map(descriptor).collect::<Result<Vec<_>, _>>()?;
                        let statuses = core.blob_status(workspace, &package, blobs).await.map_err(blob_error)?;
                        Ok(json!({"blobs": statuses.into_iter().map(status_value).collect::<Vec<_>>()}))
                    }
                    "read" => {
                        let blob = descriptor(&object["blob"])?;
                        let bytes = core.read_blob(workspace, &package, blob,
                            object["offset"].as_u64().expect("validated offset"),
                            object["maxBytes"].as_u64().expect("validated maxBytes") as usize)
                            .await.map_err(blob_error)?;
                        Ok(json!({"data": base64::engine::general_purpose::STANDARD.encode(bytes)}))
                    }
                    _ => Err(PackageErrorCode::CapabilityRequestInvalid),
                }
            })
        }).await
    }
}

pub(super) async fn run_stream(
    mut changes: cloudless_core::BlobStatusSubscription,
    id: String,
    mut commands: mpsc::Receiver<StreamCommand>,
    output: HostStreamSender,
    streams: Arc<Mutex<BTreeMap<String, mpsc::Sender<StreamCommand>>>>,
    mut cancelled: watch::Receiver<bool>,
) {
    let mut credit = MAX_STREAM_CREDIT;
    let mut sequence = 0;
    loop {
        if *cancelled.borrow()
            || !drain_commands(&mut commands, &mut credit).await
            || !await_credit(&mut commands, &mut credit, &mut cancelled).await
        {
            break;
        }
        sequence += 1;
        if output
            .event(&id, sequence, json!({"kind":"changed"}))
            .await
            .is_err()
        {
            break;
        }
        credit -= 1;
        let changed = loop {
            tokio::select! {
                result = changes.changed() => break result.is_ok(),
                command = commands.recv() => match command {
                    Some(StreamCommand::Credit(amount))=>credit=credit.saturating_add(amount),
                    Some(StreamCommand::Close)|None=>break false,
                },
                _ = cancelled.changed() => break false,
            }
        };
        if !changed {
            break;
        }
    }
    output.retire(&id).await;
    streams.lock().await.remove(&id);
    let _ = output.close(&id, "cancelled").await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use cloudless_core::CoreRuntimeConfig;
    use std::sync::atomic::Ordering;
    struct Fixture {
        root: tempfile::TempDir,
        core: Arc<CoreRuntime>,
        caps: Arc<GenerationCapabilities>,
        grant: String,
        authority: crate::authority::AuthorityGeneration,
    }
    impl Fixture {
        async fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let core = Arc::new(
                CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(
                    root.path().join("core"),
                ))
                .await
                .unwrap(),
            );
            let ws = core.create_workspace("Blob fences").unwrap();
            core.append_record(ws.id(), "neutral.fences", "test", b"key")
                .unwrap();
            std::fs::write(root.path().join("source"), b"owned").unwrap();
            let authority = crate::authority::AuthorityGeneration::default();
            let caps = GenerationCapabilities::bind(
                core.clone(),
                CapabilityScope {
                    package_identity: "neutral.fences".parse().unwrap(),
                    workspace_id: WorkspaceId::new(ws.id().to_string()).unwrap(),
                    workspace_name: "fences".into(),
                    installation: InstallationPublicIdentity::new(
                        core.public_identity().to_string(),
                    )
                    .unwrap(),
                    data_directory: root.path().into(),
                    content_views: Arc::default(),
                },
                &[CapabilityRequirement {
                    family: "cloudless.synchronization.blobs".into(),
                    major: 1,
                    min_minor: 1,
                    max_minor: 1,
                }],
                1,
                CoreCallLimiter::with_permits(1),
                GenerationGuards {
                    append_fence: Arc::default(),
                    authority: authority.advance().await.unwrap(),
                },
                std::sync::Weak::new(),
            )
            .unwrap();
            let grant = caps.advertised()[0].grant.clone();
            Self {
                root,
                core,
                caps,
                grant,
                authority,
            }
        }
        fn workspace(&self) -> cloudless_core::WorkspaceId {
            self.caps.scope.workspace_id.as_str().parse().unwrap()
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn abandoned_real_import_holds_permit_and_generation_fence_until_blocking_write_ends() {
        let f = Fixture::new().await;
        let (entered, resume) = f.core.pause_blob_receive_for_tests();
        let caps = f.caps.clone();
        let grant = f.grant.clone();
        let importing = tokio::spawn(async move {
            caps.call(Some(&grant),&json!({"method":"put","owner":"operation","path":"source","sha256":crate::manifest::sha256(b"owned"),"size":5}),Arc::new(AtomicBool::new(false)),"p:import").await
        });
        tokio::task::spawn_blocking(move || entered.recv_timeout(Duration::from_secs(5)).unwrap())
            .await
            .unwrap();
        importing.abort();
        let _ = importing.await;
        assert_eq!(f.caps.limiter.permits.available_permits(), 0);
        assert!(!f.caps.append_fence.retire(Duration::from_millis(1)).await);
        let authority = f.authority.clone();
        let mut replacement = tokio::spawn(async move { authority.advance().await });
        // negative-wait: the replacement stays blocked behind the abandoned import.
        assert!(
            tokio::time::timeout(Duration::from_millis(50), &mut replacement)
                .await
                .is_err(),
            "replacement cannot overtake abandoned import"
        );
        resume.send(()).unwrap();
        replacement.await.unwrap().unwrap();
        assert!(f.caps.append_fence.retire(Duration::from_secs(5)).await);
        assert_eq!(f.caps.limiter.permits.available_permits(), 1);
        assert_eq!(
            f.caps
                .call(
                    Some(&f.grant),
                    &json!({"method":"prefer_fetch","owner":"operation"}),
                    Arc::new(AtomicBool::new(false)),
                    "p:late"
                )
                .await
                .unwrap_err()
                .code,
            PackageErrorCode::Cancelled
        );
        // The admitted write completed under its original ownership; retirement is
        // not implicit release, and a cancelled waiter cannot discard that result.
        f.core
            .prefer_blob_fetch(f.workspace(), "neutral.fences", "operation")
            .await
            .unwrap();
        f.core
            .release_blobs(f.workspace(), "neutral.fences", "operation")
            .await
            .unwrap();
        f.core.shutdown().await.unwrap();
        drop(f.root);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn abandoned_release_and_preference_keep_actual_core_work_owned_and_reject_queued_old_calls()
     {
        for method in ["release", "prefer_fetch"] {
            let f = Fixture::new().await;
            let blob = BlobDescriptor {
                id: "a".repeat(64).parse().unwrap(),
                sha256: [1; 32],
                size: 1,
            };
            f.core
                .retain_blobs(f.workspace(), "neutral.fences", "owner", vec![blob], false)
                .await
                .unwrap();
            f.core
                .retain_blobs(
                    f.workspace(),
                    "neutral.fences",
                    "sibling",
                    vec![blob],
                    false,
                )
                .await
                .unwrap();
            let held = f.core.hold_state_for_tests();
            let started = Arc::new(AtomicBool::new(false));
            let flag = started.clone();
            let caps = f.caps.clone();
            let grant = f.grant.clone();
            let running = tokio::spawn(async move {
                caps.call(
                    Some(&grant),
                    &json!({"method":method,"owner":"owner"}),
                    flag,
                    "p:running",
                )
                .await
            });
            tokio::time::timeout(Duration::from_secs(5), async {
                while !started.load(Ordering::Acquire) {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            running.abort();
            let _ = running.await;
            assert_eq!(f.caps.limiter.permits.available_permits(), 0);
            assert!(!f.caps.append_fence.retire(Duration::from_millis(1)).await);
            let caps = f.caps.clone();
            let grant = f.grant.clone();
            let queued = tokio::spawn(async move {
                caps.call(
                    Some(&grant),
                    &json!({"method":"retain","owner":"owner","blobs":[],"fetch":false}),
                    Arc::new(AtomicBool::new(false)),
                    "p:queued",
                )
                .await
            });
            held.release();
            assert!(f.caps.append_fence.retire(Duration::from_secs(5)).await);
            assert_eq!(
                queued.await.unwrap().unwrap_err().code,
                PackageErrorCode::Cancelled
            );
            assert_eq!(f.caps.limiter.permits.available_permits(), 1);
            f.core
                .prefer_blob_fetch(f.workspace(), "neutral.fences", "sibling")
                .await
                .unwrap();
            if method == "release" {
                assert_eq!(
                    f.core
                        .prefer_blob_fetch(f.workspace(), "neutral.fences", "owner")
                        .await,
                    Err(BlobError::NotPresent)
                );
            } else {
                f.core
                    .prefer_blob_fetch(f.workspace(), "neutral.fences", "owner")
                    .await
                    .unwrap();
            }
            f.core.shutdown().await.unwrap();
        }
    }
}
