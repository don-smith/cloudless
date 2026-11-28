use serde_json::json;
use teamarness_package_sdk::capabilities::blobs::{BlobDescriptor, Blobs, IDENTITY};
use teamarness_package_sdk::testing::{HarnessBuilder, ScriptedCapability};
use teamarness_package_sdk::{Empty, Router};

#[tokio::test]
async fn preference_requires_negotiated_minor_and_never_falls_back_to_retain() {
    for minor in [0, 1] {
        let scripted = ScriptedCapability::new().calls(|method, payload| {
            assert_eq!(method, "prefer_fetch");
            assert_eq!(payload, json!({"owner":"retained"}));
            Ok(json!({}))
        });
        let router = Router::stateless().request("prefer", |context, _: Empty| async move {
            let blobs = Blobs::from_initialization(
                context.initialization(),
                context.capabilities().clone(),
            )?;
            blobs.prefer_fetch("retained").await?;
            Ok(json!({}))
        });
        let directory = tempfile::tempdir().unwrap();
        let mut harness = HarnessBuilder::new(router.into_backend())
            .data_directory(directory.path())
            .capability_minor(IDENTITY, scripted.clone(), minor)
            .start()
            .await;
        harness.activate().await.unwrap();
        let result = harness.request("prefer", json!({})).await;
        if minor == 0 {
            assert_eq!(
                result.unwrap_err().code(),
                "package.capability_version_unsupported"
            );
            assert!(scripted.recorded_calls().is_empty());
        } else {
            assert_eq!(result.unwrap(), json!({}));
            assert_eq!(scripted.recorded_calls().len(), 1);
        }
        harness.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn status_read_and_ack_decode_strictly_and_preserve_query_bounds() {
    for malformed in [false, true] {
        let scripted=ScriptedCapability::new().calls(move |method,_| {
            assert_eq!(method,"status");
            Ok(json!({"blobs":[{"blob":{"blobId":"a".repeat(64),"sha256":"b".repeat(64),"size":1},"state":if malformed {"invented"} else {"present"},"reason":"none"}]}))
        });
        let router=Router::stateless().request("status",|context,_:Empty|async move {
            let blobs=Blobs::from_initialization(context.initialization(),context.capabilities().clone())?;
            let descriptor=BlobDescriptor{blob_id:"a".repeat(64),sha256:"b".repeat(64),size:1};
            assert!(blobs.status(&vec![descriptor.clone();257]).await.is_err());
            let status=blobs.status(&[descriptor]).await?;
            Ok(json!({"present":status[0].state==teamarness_package_sdk::capabilities::blobs::BlobState::Present}))
        });
        let dir = tempfile::tempdir().unwrap();
        let mut harness = HarnessBuilder::new(router.into_backend())
            .data_directory(dir.path())
            .capability(IDENTITY, scripted.clone())
            .start()
            .await;
        harness.activate().await.unwrap();
        let result = harness.request("status", json!({})).await;
        if malformed {
            assert_eq!(
                result.unwrap_err().code(),
                "package.invalid_capability_response"
            );
        } else {
            assert_eq!(result.unwrap(), json!({"present":true}));
        }
        assert_eq!(scripted.recorded_calls().len(), 1);
        harness.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn additive_view_and_author_operations_require_minor_one() {
    use teamarness_package_sdk::capabilities::{
        content_views::{BlobContentFile, ContentViews},
        principals::Principals,
    };
    for minor in [0, 1] {
        let view = "a".repeat(32);
        let views=ScriptedCapability::new().calls(move |method,_| {
            assert_eq!(method,"open_blobs"); Ok(json!({"view":view,"url":format!("teamarness-content://localhost/{view}/index.html")}))
        });
        let authors=ScriptedCapability::new().calls(|method,_| {
            assert_eq!(method,"resolve_author"); Ok(json!({"authors":[{"identity":"b".repeat(64),"status":"unknown","principalId":null,"kind":null}]}))
        });
        let router = Router::stateless()
            .request("open", |ctx, _: Empty| async move {
                ContentViews::from_initialization(
                    ctx.initialization(),
                    ctx.capabilities().clone(),
                )?
                .open_blobs(
                    "index.html",
                    &[BlobContentFile {
                        path: "index.html".into(),
                        blob_id: "c".repeat(64),
                        sha256: "d".repeat(64),
                        size: 1,
                    }],
                )
                .await?;
                Ok(json!({}))
            })
            .request("author", |ctx, _: Empty| async move {
                let result = Principals::from_initialization(
                    ctx.initialization(),
                    ctx.capabilities().clone(),
                )?
                .resolve_author(&["b".repeat(64)])
                .await?;
                assert_eq!(result.len(), 1);
                Ok(json!({}))
            });
        let dir = tempfile::tempdir().unwrap();
        let mut harness = HarnessBuilder::new(router.into_backend())
            .data_directory(dir.path())
            .capability_minor("teamarness.content-views", views.clone(), minor)
            .capability_minor("teamarness.principals", authors.clone(), minor)
            .start()
            .await;
        harness.activate().await.unwrap();
        for operation in ["open", "author"] {
            let result = harness.request(operation, json!({})).await;
            if minor == 0 {
                assert_eq!(
                    result.unwrap_err().code(),
                    "package.capability_version_unsupported"
                );
            } else {
                assert_eq!(result.unwrap(), json!({}));
            }
        }
        assert_eq!(views.recorded_calls().len(), usize::from(minor));
        assert_eq!(authors.recorded_calls().len(), usize::from(minor));
        harness.shutdown().await.unwrap();
    }
}

#[tokio::test]
async fn typed_blob_import_retain_read_release_and_invalidation_roundtrip() {
    let scripted = ScriptedCapability::new().calls(|method, payload| match method {
        "put" => {
            assert_eq!(
                payload,
                json!({"owner":"operation","path":"content/file","sha256":"b".repeat(64),"size":3})
            );
            Ok(json!({"blobId":"a".repeat(64),"sha256":"b".repeat(64),"size":3}))
        }
        "retain" => {
            assert_eq!(payload["fetch"], true);
            Ok(json!({}))
        }
        "read" => {
            assert_eq!(payload["offset"], 1);
            assert_eq!(payload["maxBytes"], 2);
            Ok(json!({"data":"YmM="}))
        }
        "release" => {
            assert_eq!(payload, json!({"owner":"operation"}));
            Ok(json!({}))
        }
        other => panic!("unexpected {other}"),
    });
    let router = Router::stateless().request("roundtrip", |context, _: Empty| async move {
        let blobs =
            Blobs::from_initialization(context.initialization(), context.capabilities().clone())?;
        let blob = blobs
            .put("operation", "content/file", &"b".repeat(64), 3)
            .await?;
        blobs
            .retain("operation", std::slice::from_ref(&blob), true)
            .await?;
        assert_eq!(blobs.read(&blob, 1, 2).await?, b"bc");
        let mut subscription = blobs.subscribe().await?;
        subscription.next().await.expect("invalidation")?;
        let invalid = subscription
            .next()
            .await
            .expect("malformed invalidation")
            .unwrap_err();
        assert_eq!(invalid.code(), "package.invalid_capability_response");
        subscription.close().await;
        blobs.release("operation").await?;
        Ok(json!({}))
    });
    let dir = tempfile::tempdir().unwrap();
    let mut harness = HarnessBuilder::new(router.into_backend())
        .data_directory(dir.path())
        .capability(IDENTITY, scripted.clone())
        .start()
        .await;
    harness.activate().await.unwrap();
    let stream = scripted.stream();
    let feeder = tokio::spawn(async move {
        assert!(stream.send(json!({"kind":"changed"})).await);
        assert!(stream.send(json!({"kind":"changed","extra":true})).await);
    });
    assert_eq!(
        harness.request("roundtrip", json!({})).await.unwrap(),
        json!({})
    );
    feeder.await.unwrap();
    assert_eq!(
        scripted
            .recorded_calls()
            .iter()
            .map(|c| c.method.as_str())
            .collect::<Vec<_>>(),
        ["put", "retain", "read", "release"]
    );
    use base64::Engine as _;
    assert_eq!(
        scripted.recorded_opens(),
        [
            json!({"method":"subscribe","grant":base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!("grant-{IDENTITY}"))})
        ]
    );
    harness.shutdown().await.unwrap();
}
