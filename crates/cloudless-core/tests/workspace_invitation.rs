use std::str::FromStr;

use cloudless_core::WorkspaceInvitation;
use iroh_base::{CustomAddr, EndpointAddr, PublicKey, TransportAddr};
use iroh_tickets::endpoint::EndpointTicket;

const TOKEN: &str = "01020303030303030303030303030303030301ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c00000000000003e800000000000007d0090909090909090909090909090909090909090909090909090909090909090901390172f8e526626476553d760aff5765f0982aad65c66ce82004fca24383d417dc2ed8e49aeef567dede416cfa3bd75d3531b6c6cde59e2a064c64f2a6b44cb1c430fd5cfc7c75ee5063f13953e475d58ce584d0a88f49ded5b6002b48255b07";
const INVITER: &str = "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c";
/// The Workspace genesis identifier the joiner anchors its group create on.
const GENESIS: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const TICKET: &str = "endpointadveu3dd4kofecv66vihwezoyx4zkr3wv27l464siipou2iui3jcyaqac5uhi5dqom5c6l3smvwgc6jomv4gc3lqnrss4lybab7qaaab4e6a";
const GOLDEN: &str = "cloudless-workspace-v1.0200c401020303030303030303030303030303030301ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c00000000000003e800000000000007d0090909090909090909090909090909090909090909090909090909090909090901390172f8e526626476553d760aff5765f0982aad65c66ce82004fca24383d417dc2ed8e49aeef567dede416cfa3bd75d3531b6c6cde59e2a064c64f2a6b44cb1c430fd5cfc7c75ee5063f13953e475d58ce584d0a88f49ded5b6002b48255b0711111111111111111111111111111111111111111111111111111111111111110074656e64706f696e746164766575336464346b6f66656376363676696877657a6f7978347a6b7233777632376c343634736969706f7532697569336a637961716163357568693564716f6d3563366c33736d76776763366a6f6d76346763336c716e727373346c7962616237716161616234653661";

fn encode_transfer(token: &str, ticket: &str, suffix: &[u8]) -> String {
    let token = decode_hex(token);
    let mut payload = Vec::new();
    payload.push(2);
    payload.extend_from_slice(&u16::try_from(token.len()).unwrap().to_be_bytes());
    payload.extend_from_slice(&token);
    payload.extend_from_slice(&decode_hex(GENESIS));
    payload.extend_from_slice(&u16::try_from(ticket.len()).unwrap().to_be_bytes());
    payload.extend_from_slice(ticket.as_bytes());
    payload.extend_from_slice(suffix);
    format!("cloudless-workspace-v1.{}", encode_hex(&payload))
}

fn ticket_with_addresses(count: usize, identity: &str) -> String {
    let identity = PublicKey::from_str(identity).unwrap();
    let addresses = (0..count)
        .map(|index| TransportAddr::Ip(format!("127.0.0.1:{}", 10_000 + index).parse().unwrap()));
    EndpointTicket::new(EndpointAddr::from_parts(identity, addresses)).to_string()
}

#[test]
fn outer_transfer_golden_vector_is_stable_and_opaque() {
    let invitation = WorkspaceInvitation::from_str(GOLDEN).unwrap();

    assert_eq!(invitation.to_string(), GOLDEN);
    assert_eq!(invitation.encoded(), GOLDEN);
    assert_eq!(encode_transfer(TOKEN, TICKET, &[]), GOLDEN);
    assert!(!GOLDEN.contains("private"));
}

#[test]
fn transfer_rejects_non_canonical_shape_versions_and_trailing_bytes() {
    assert!(WorkspaceInvitation::from_str("cloudless-workspace-v2.00").is_err());
    assert!(WorkspaceInvitation::from_str("cloudless-workspace-v1.0").is_err());
    assert!(WorkspaceInvitation::from_str(&GOLDEN.to_uppercase()).is_err());
    assert!(WorkspaceInvitation::from_str(&encode_transfer(TOKEN, TICKET, &[0])).is_err());

    let mut unsupported = decode_hex(GOLDEN.strip_prefix("cloudless-workspace-v1.").unwrap());
    unsupported[0] = 3;
    let unsupported = format!("cloudless-workspace-v1.{}", encode_hex(&unsupported));
    assert!(WorkspaceInvitation::from_str(&unsupported).is_err());

    let mut payload = decode_hex(GOLDEN.strip_prefix("cloudless-workspace-v1.").unwrap());
    payload[1..3].copy_from_slice(&195_u16.to_be_bytes());
    assert!(
        WorkspaceInvitation::from_str(&format!("cloudless-workspace-v1.{}", encode_hex(&payload)))
            .is_err()
    );

    let ticket_length_offset = 1 + 2 + 196 + 32;
    let ticket_length = u16::try_from(TICKET.len()).unwrap();
    payload = decode_hex(GOLDEN.strip_prefix("cloudless-workspace-v1.").unwrap());
    payload[ticket_length_offset..ticket_length_offset + 2]
        .copy_from_slice(&(ticket_length + 1).to_be_bytes());
    assert!(
        WorkspaceInvitation::from_str(&format!("cloudless-workspace-v1.{}", encode_hex(&payload)))
            .is_err()
    );
}

#[test]
fn transfer_enforces_text_payload_ticket_and_address_limits() {
    let text_over_limit = format!("cloudless-workspace-v1.{}", "00".repeat(4_085));
    assert!(text_over_limit.len() > 8 * 1024);
    assert!(WorkspaceInvitation::from_str(&text_over_limit).is_err());

    let payload_over_limit = format!("cloudless-workspace-v1.{}", "00".repeat(4_097));
    assert!(WorkspaceInvitation::from_str(&payload_over_limit).is_err());

    let ticket_over_limit = "x".repeat(3 * 1024 + 1);
    assert!(
        WorkspaceInvitation::from_str(&encode_transfer(TOKEN, &ticket_over_limit, &[])).is_err()
    );

    let eight = ticket_with_addresses(8, INVITER);
    assert!(WorkspaceInvitation::from_str(&encode_transfer(TOKEN, &eight, &[])).is_ok());
    let nine = ticket_with_addresses(9, INVITER);
    assert!(WorkspaceInvitation::from_str(&encode_transfer(TOKEN, &nine, &[])).is_err());

    let inviter = PublicKey::from_str(INVITER).unwrap();
    let custom = EndpointTicket::new(EndpointAddr::from_parts(
        inviter,
        [TransportAddr::Custom(CustomAddr::from_parts(
            42, b"address",
        ))],
    ))
    .to_string();
    assert!(WorkspaceInvitation::from_str(&encode_transfer(TOKEN, &custom, &[])).is_err());
}

/// Verifies: TEAM.SYS.TRANS-R04
#[test]
fn transfer_rejects_ticket_identity_that_differs_from_signed_inviter() {
    let wrong_ticket = ticket_with_addresses(
        1,
        "1398f62c6d1a457c51ba6a4b5f3dbd2f69fca93216218dc8997e416bd17d93ca",
    );
    assert!(WorkspaceInvitation::from_str(&encode_transfer(TOKEN, &wrong_ticket, &[])).is_err());
}

fn decode_hex(value: &str) -> Vec<u8> {
    (0..value.len())
        .step_by(2)
        .map(|offset| u8::from_str_radix(&value[offset..offset + 2], 16).unwrap())
        .collect()
}

fn encode_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Verifies: TEAM.SYS.MEM-R09. The joiner's claim carries its own group create;
/// the issuer commits the group create and the admission together, ships both
/// in the bootstrap, and a retry recovers the same admission without a second
/// operation.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn join_carries_the_group_create_and_a_retry_recovers_the_same_admission() {
    use std::fs;

    use cloudless_core::{CoreRuntime, CoreRuntimeConfig, MembershipEpoch, MembershipRole};

    let directory = tempfile::tempdir().unwrap();
    let root = directory.path().join("join-group-create");
    let issuer = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("issuer")))
        .await
        .unwrap();
    let joiner = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(root.join("joiner")))
        .await
        .unwrap();
    issuer.remember_loopback_peer_for_tests(&joiner);
    joiner.remember_loopback_peer_for_tests(&issuer);
    issuer.pause_sync_scheduler_for_tests(true);
    joiner.pause_sync_scheduler_for_tests(true);
    let workspace = issuer.create_workspace("Group join").unwrap().id();
    // Genesis plus the creator's group create and attachment.
    assert_eq!(
        issuer
            .export_membership_operations_for_tests(workspace)
            .len(),
        3
    );
    let invitation = issuer.create_workspace_invitation(workspace).await.unwrap();

    let (_, joined) = joiner.join_workspace(&invitation).await.unwrap();
    assert_eq!(joined.epoch(), MembershipEpoch::new(4));
    assert_eq!(joined.members().len(), 2);
    assert!(joined.members().iter().any(|member| {
        member.identity() == joiner.public_identity() && member.role() == MembershipRole::Member
    }));
    // The bootstrap shipped the invitee's group create beside its admission.
    let issuer_operations = issuer.export_membership_operations_for_tests(workspace);
    assert_eq!(issuer_operations.len(), 5);
    assert_eq!(
        joiner.export_membership_operations_for_tests(workspace),
        issuer_operations
    );
    let group = joiner
        .person_group_for_tests(workspace, joiner.public_identity())
        .expect("the joiner's key group is admitted");
    assert_eq!(
        issuer.person_group_for_tests(workspace, joiner.public_identity()),
        Some(group)
    );
    assert_eq!(
        issuer.membership_version(workspace).unwrap(),
        joiner.membership_version(workspace).unwrap()
    );

    // An exact retry recovers the same admission: no new operation, same version.
    let (_, retried) = joiner.join_workspace(&invitation).await.unwrap();
    assert_eq!(retried, joined);
    assert_eq!(
        issuer
            .export_membership_operations_for_tests(workspace)
            .len(),
        5
    );

    issuer.shutdown().await.unwrap();
    joiner.shutdown().await.unwrap();
    drop(issuer);
    drop(joiner);
    fs::remove_dir_all(root).unwrap();
}

/// Verifies: TEAM.SYS.MEM-R03, TEAM.SYS.MEM-R09, TEAM.SYS.TRANS-R04, TEAM.SYS.TRANS-R05
#[tokio::test]
async fn an_ordinary_member_pairs_a_fresh_installation_only_after_explicit_approval() {
    use cloudless_core::{
        CoreRuntime, CoreRuntimeConfig, DevicePairingInvitation, MembershipRole, OnboardingError,
    };

    let dirs: Vec<_> = (0..4).map(|_| tempfile::tempdir().unwrap()).collect();
    let mut nodes = Vec::new();
    for dir in &dirs {
        let path = dir.path().join("private");
        std::fs::create_dir(&path).unwrap();
        nodes.push(
            CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(path))
                .await
                .unwrap(),
        );
    }
    let [manager, issuer, joiner, stranger] = nodes.as_slice() else {
        unreachable!()
    };
    let workspace = manager.create_workspace("Field Notes").unwrap();
    let id = workspace.id();
    let person_offer = manager.create_workspace_invitation(id).await.unwrap();
    issuer.join_workspace(&person_offer).await.unwrap();
    let person = issuer
        .workspace_person(id, issuer.public_identity())
        .unwrap()
        .unwrap()
        .id();
    let before = issuer.membership_snapshot(id).unwrap();
    assert!(DevicePairingInvitation::from_str(person_offer.encoded()).is_err());

    let offer = issuer.create_device_pairing_invitation(id).await.unwrap();
    let copied = DevicePairingInvitation::from_str(offer.encoded()).unwrap();
    assert!(WorkspaceInvitation::from_str(offer.encoded()).is_err());
    // Relabeling the transport text does not change the signed token kind.
    assert!(
        WorkspaceInvitation::from_str(&offer.encoded().replacen(
            "cloudless-device-pairing-v1.",
            "cloudless-workspace-v1.",
            1
        ))
        .is_err()
    );
    assert_eq!(
        joiner.complete_device_pairing(&copied).await,
        Err(OnboardingError::InvalidInput)
    );
    joiner.claim_device_pairing(&copied).await.unwrap();
    joiner.claim_device_pairing(&copied).await.unwrap();
    assert_eq!(issuer.membership_snapshot(id).unwrap(), before);
    assert!(joiner.list_workspaces().unwrap().is_empty());
    let pending = issuer.pending_device_pairings(id).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].device, joiner.public_identity());
    assert!(manager.pending_device_pairings(id).unwrap().is_empty());
    assert!(
        manager
            .approve_device_pairing(id, pending[0].id, "Wrong device")
            .is_err()
    );
    assert_eq!(
        stranger.claim_device_pairing(&copied).await,
        Err(OnboardingError::AlreadyUsed)
    );
    assert_eq!(
        joiner.complete_device_pairing(&copied).await,
        Err(OnboardingError::PairingPending)
    );
    assert_eq!(
        issuer.approve_device_pairing(id, pending[0].id, &"x".repeat(1024)),
        Err(OnboardingError::InvalidInput)
    );
    assert_eq!(issuer.membership_snapshot(id).unwrap(), before);
    issuer
        .approve_device_pairing(id, pending[0].id, "Laptop")
        .unwrap();
    assert!(issuer.pending_device_pairings(id).unwrap().is_empty());
    assert_eq!(
        issuer.approve_device_pairing(id, pending[0].id, "Again"),
        Err(OnboardingError::AlreadyUsed)
    );

    let paired = joiner.complete_device_pairing(&copied).await.unwrap();
    assert_eq!(paired.workspace, workspace);
    assert_eq!(paired.person_id, person);
    assert_eq!(paired.membership, issuer.membership_snapshot(id).unwrap());
    assert_eq!(
        paired.membership.epoch().value(),
        before.epoch().value() + 1
    );
    assert_eq!(
        paired
            .membership
            .members()
            .iter()
            .find(|member| member.identity() == joiner.public_identity())
            .unwrap()
            .role(),
        MembershipRole::Member
    );
    assert_eq!(
        joiner.complete_device_pairing(&copied).await.unwrap(),
        paired
    );
    assert_eq!(
        stranger.complete_device_pairing(&copied).await,
        Err(OnboardingError::AlreadyUsed)
    );
    assert!(stranger.list_workspaces().unwrap().is_empty());

    issuer.remove_device(id, joiner.public_identity()).unwrap();
    assert_eq!(
        joiner.complete_device_pairing(&copied).await,
        Err(OnboardingError::AdmissionNoLongerCurrent)
    );
    for node in &nodes {
        node.shutdown().await.unwrap();
    }
}

/// Verifies: TEAM.SYS.MEM-R03, TEAM.SYS.MEM-R09
#[tokio::test]
async fn declining_a_pairing_claim_spends_the_offer_without_an_attachment() {
    use cloudless_core::{CoreRuntime, CoreRuntimeConfig, OnboardingError};
    let issuer_dir = tempfile::tempdir().unwrap();
    let joiner_dir = tempfile::tempdir().unwrap();
    let issuer = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(issuer_dir.path()))
        .await
        .unwrap();
    let joiner = CoreRuntime::open_loopback_for_tests(CoreRuntimeConfig::new(joiner_dir.path()))
        .await
        .unwrap();
    let workspace = issuer.create_workspace("Decline Pairing").unwrap().id();
    let before = issuer.membership_snapshot(workspace).unwrap();
    let offer = issuer
        .create_device_pairing_invitation(workspace)
        .await
        .unwrap();
    joiner.claim_device_pairing(&offer).await.unwrap();
    let pending = issuer.pending_device_pairings(workspace).unwrap();
    issuer
        .decline_device_pairing(workspace, pending[0].id)
        .unwrap();
    assert!(
        issuer
            .pending_device_pairings(workspace)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        issuer.approve_device_pairing(workspace, pending[0].id, "Laptop"),
        Err(OnboardingError::PairingDeclined)
    );
    assert_eq!(
        joiner.claim_device_pairing(&offer).await,
        Err(OnboardingError::PairingDeclined)
    );
    assert_eq!(
        joiner.complete_device_pairing(&offer).await,
        Err(OnboardingError::PairingDeclined)
    );
    assert_eq!(issuer.membership_snapshot(workspace).unwrap(), before);
    assert!(joiner.list_workspaces().unwrap().is_empty());
    joiner.shutdown().await.unwrap();
    issuer.shutdown().await.unwrap();
}
