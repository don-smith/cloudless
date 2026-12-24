export type Installation = Readonly<{
  identity: string;
  displayName: string;
}>;

export type Workspace = Readonly<{
  id: string;
  name: string;
  createdBy: string;
  createdAtUnixMs: number;
}>;

export type MemberRole = "member" | "manager";

export type Member = Readonly<{
  identity: string;
  role: MemberRole;
  principalId: string;
  kind: "person" | "agent";
  stewardPrincipalId: string | null;
  /** Present only for a labeled current Installation; never a Principal Name. */
  deviceLabel?: string;
  /** Private roster only: custody of this Agent belongs to this Installation. */
  localAgentCustody?: boolean;
}>;

export type Membership = Readonly<{
  workspaceId: string;
  epoch: string;
  version: string;
  members: readonly Member[];
}>;

export type WorkspacePrincipal = Readonly<{
  principalId: string;
  kind: "person" | "agent";
  stewardPrincipalId: string | null;
  keys: readonly string[];
  name: string | null;
  fingerprint: string;
}>;

export type PrincipalsSnapshot = Readonly<{
  workspaceId: string;
  cursor: string;
  principals: readonly WorkspacePrincipal[];
}>;

export type WorkspaceState = Readonly<{
  workspace: Workspace;
  membership: Membership;
}>;

export type Invitation = Readonly<{
  value: string;
  sensitivity: "bearer_admission";
}>;

export type PendingDevicePairing = Readonly<{ id: string; deviceIdentity: string }>;

export type CompletedDevicePairing = Readonly<{
  workspace: Workspace;
  packageError: BridgeError | null;
}>;

export type BridgeErrorCode =
  | "invalid_input"
  | "authentication"
  | "expired"
  | "already_used"
  | "readiness"
  | "timeout"
  | "overload"
  | "invalid_bootstrap"
  | "local_conflict"
  | "admission_no_longer_current"
  | "upgrade_required"
  | "pairing_pending"
  | "pairing_declined"
  | "device_removal_forbidden"
  | "device_not_removable"
  | "device_removal_failed"
  | "roster_read_failed"
  | "uncertain_storage_outcome"
  | "package_reconciliation"
  | "shutdown"
  | "not_steward"
  | "principal_not_bound"
  | "not_workspace_creator"
  | "workspace_has_members"
  | "workspace_deletion_failed"
  | "member_removal_forbidden"
  | "member_not_removable"
  | "member_removal_failed";

/** A failure the Shell can show: a bridge code, or one raised by the webview itself. */
export type ShellErrorCode = BridgeErrorCode | "clipboard_write" | "member_removal_unconfirmed" | "device_removal_unconfirmed" | "pairing_request_read_failed" | "paired_roster_read_failed";

export type BridgeError = Readonly<{
  code: BridgeErrorCode;
  retryable: boolean;
}>;

export function isBridgeError(value: unknown): value is BridgeError {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.code === "string" && typeof candidate.retryable === "boolean";
}
