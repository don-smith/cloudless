use cloudless_package_sdk::{
    Router,
    capabilities::principals::{IDENTITY, Principals},
    testing::{HarnessBuilder, ScriptedCapability},
};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Empty {}

/// Verifies: TEAM.SYS.PKG-R03
#[tokio::test]
async fn v2_calls_and_subscription_decode_all_current_keys_and_resolve_old_authors_separately() {
    let oldest = "a".repeat(64);
    let current = "b".repeat(64);
    let paired = "c".repeat(64);
    let id = "d".repeat(64);
    let row = json!({"principalId":id,"kind":"person","stewardPrincipalId":null,
        "keys":[current, paired],"name":"Shared","fingerprint":"bbbbbbbbbbbb"});
    let snapshot = json!({"workspaceId":"a".repeat(32),"cursor":"1","principals":[row]});
    let response = snapshot.clone();
    let scripted = ScriptedCapability::new().calls(move |method, payload| match method {
        "current" => Ok(response.clone()),
        "lookup" => Ok(json!({"principal": row})),
        "resolve_author" => Ok(json!({"authors":[{"identity":payload["identities"][0],"status":"resolved","principalId":id,"kind":"person"}]})),
        _ => panic!("unexpected method {method}"),
    });
    let router = Router::stateless().request("names", move |context, _: Empty| {
        let oldest = oldest.clone();
        let current = current.clone();
        let paired = paired.clone();
        async move {
            let principals = Principals::from_initialization(
                context.initialization(),
                context.capabilities().clone(),
            )?;
            let snapshot = principals.current().await?;
            let row = &snapshot.principals[0];
            assert_eq!(row.keys, [current.clone(), paired.clone()]);
            assert_eq!(principals.lookup(&paired).await?.as_ref(), Some(row));
            let author_keys = principals
                .display_author_keys(&snapshot, &[oldest.clone(), paired.clone()])
                .await;
            assert_eq!(author_keys[&row.principal_id], [current, paired, oldest]);
            let mut sub = principals.subscribe(snapshot.cursor).await?;
            let renamed = sub.next().await.expect("principal snapshot")?;
            assert_eq!(renamed.principals[0].keys, row.keys);
            assert_eq!(renamed.principals[0].name.as_deref(), Some("Renamed"));
            assert_eq!(
                sub.next().await.expect("invalid row").unwrap_err().code(),
                "package.invalid_capability_response"
            );
            sub.close().await;
            Ok(json!({}))
        }
    });
    let directory = tempfile::tempdir().unwrap();
    let mut harness = HarnessBuilder::new(router.into_backend())
        .data_directory(directory.path())
        .capability_version(IDENTITY, scripted.clone(), 2, 0)
        .start()
        .await;
    harness.activate().await.unwrap();
    let stream = scripted.stream();
    let feeder = tokio::spawn(async move {
        let mut renamed = snapshot;
        renamed["cursor"] = json!("2");
        renamed["principals"][0]["name"] = json!("Renamed");
        assert!(stream.send(renamed.clone()).await);
        renamed["principals"][0]["keys"] = json!(["b".repeat(64), "b".repeat(64)]);
        assert!(stream.send(renamed).await);
    });
    assert_eq!(
        harness.request("names", json!({})).await.unwrap(),
        json!({})
    );
    feeder.await.unwrap();
    harness.shutdown().await.unwrap();
}
