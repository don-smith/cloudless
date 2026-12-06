// Generated from ui-contract.json by teamarness-contract-types. Do not edit.

export type Actor = {
  readonly "identity": string;
  readonly "kind": "person" | "agent";
  readonly "name"?: string;
};

export type ArchiveRequest = {
  readonly "archived": boolean;
  readonly "operationId": OperationId;
  readonly "snapshotId": SnapshotId;
};

export type BlobId = string;

export type Change = {
  readonly "deleted": boolean;
  readonly "exhibitId": ExhibitId;
  readonly "revision": number;
};

export type ContentStatus = {
  readonly "locallyRemoved": boolean;
  readonly "ready": boolean;
  readonly "snapshotId": SnapshotId;
  readonly "states": readonly ({
    readonly "count": number;
    readonly "reason": "none" | "key_missing" | "no_peer" | "storage" | "integrity" | "capacity" | "cancelled";
    readonly "state": "absent" | "waiting_for_key" | "queued" | "fetching" | "present" | "unavailable" | "failed";
  })[];
};

export type ContinueRequest = {
  readonly "exhibitId": ExhibitId;
  readonly "expectedRevision": number;
  readonly "incarnation"?: Incarnation;
  readonly "operationId": OperationId;
  readonly "snapshotId": SnapshotId;
  readonly "title"?: Title;
};

export type ExhibitId = string;

export type File = {
  readonly "mediaType": string;
  readonly "path": Path;
  readonly "sha256": Sha256;
  readonly "size": number;
};

export type GuardedDeleteRequest = {
  readonly "exhibitId": ExhibitId;
  readonly "expectedRevision": number;
  readonly "incarnation": Incarnation;
  readonly "operationId": OperationId;
};

export type HistoryCursor = string;

export type HistoryPage = {
  readonly "earliestRevision": number;
  readonly "head": number;
  readonly "highWater": number;
  readonly "incarnation": Incarnation;
  readonly "nextBefore"?: HistoryCursor;
  readonly "revisions": readonly RevisionSummary[];
};

export type HistoryRequest = {
  readonly "before"?: HistoryCursor;
  readonly "exhibitId": ExhibitId;
};

export type Incarnation = string;

export type Opened = {
  readonly "revision": Revision;
  readonly "url": string;
};

export type OperationId = string;

export type OperationRequest = {
  readonly "operationId": OperationId;
};

export type OperationStatus = {
  readonly "errorCode"?: string;
  readonly "operationId": OperationId;
  readonly "recordId"?: SnapshotId;
  readonly "state": "captured" | "ready" | "admitted" | "committed" | "complete" | "cancelled";
};

export type Page = {
  readonly "exhibits": readonly Summary[];
  readonly "nextBefore"?: string;
};

export type PanelLayout = {
  readonly [key: string]: PanelLayoutEntry;
};

export type PanelLayoutEntry = {
  readonly "collapsed": boolean;
  readonly "width": number;
};

export type Path = string;

export type ProjectionHighWater = string;

export type PublishRequest = {
  readonly "exhibitId": ExhibitId;
  readonly "incarnation": Incarnation;
  readonly "operationId": OperationId;
  readonly "revision": Revision;
};

export type RestoreRequest = {
  readonly "exhibitId": ExhibitId;
  readonly "expectedRevision": number;
  readonly "incarnation": Incarnation;
  readonly "operationId": OperationId;
  readonly "sourceRevision": number;
};

export type RetentionRequest = {
  readonly "operationId": OperationId;
  readonly "snapshotId": SnapshotId;
};

export type Revision = number;

export type RevisionManifest = {
  readonly "entry": Path;
  readonly "exhibitId": ExhibitId;
  readonly "fileCount": number;
  readonly "files": readonly File[];
  readonly "incarnation": Incarnation;
  readonly "nextOffset"?: number;
  readonly "revision": Revision;
  readonly "title": Title;
  readonly "updatedAt": Timestamp;
  readonly "updatedBy": Actor;
};

export type RevisionRequest = {
  readonly "exhibitId": ExhibitId;
  readonly "incarnation": Incarnation;
  readonly "offset"?: number;
  readonly "revision": number;
};

export type RevisionSummary = {
  readonly "operation": "update" | "restore" | "migration";
  readonly "revision": number;
  readonly "shared"?: "pending" | "shared";
  readonly "snapshotId"?: SnapshotId;
  readonly "sourceRevision"?: number;
  readonly "title": Title;
  readonly "updatedAt": Timestamp;
  readonly "updatedBy": Actor;
};

export type Sha256 = string;

export type SigningKey = string;

export type SnapshotFile = {
  readonly "blobId": BlobId;
  readonly "path": Path;
  readonly "sha256": Sha256;
  readonly "size": number;
};

export type SnapshotId = string;

export type SnapshotListQuery = {
  readonly "before"?: string;
  readonly "exhibitId"?: ExhibitId;
  readonly "rootId"?: SnapshotId;
  readonly "showArchived"?: boolean;
};

export type SnapshotManifest = {
  readonly "archived": boolean;
  readonly "author": SigningKey;
  readonly "authorName"?: string;
  readonly "baseId"?: SnapshotId;
  readonly "conflict": boolean;
  readonly "defaultVisible": boolean;
  readonly "editedAt"?: Timestamp;
  readonly "entry": Path;
  readonly "exhibitId": ExhibitId;
  readonly "fileCount": number;
  readonly "files": readonly SnapshotFile[];
  readonly "historicalNewest": boolean;
  readonly "locallyRemoved": boolean;
  readonly "nextOffset"?: number;
  readonly "orderKey": string;
  readonly "rootId": SnapshotId;
  readonly "snapshotId": SnapshotId;
  readonly "title": Title;
};

export type SnapshotOpened = {
  readonly "locallyRemoved": boolean;
  readonly "ready": boolean;
  readonly "snapshotId": SnapshotId;
  readonly "states": readonly ({
    readonly "count": number;
    readonly "reason": "none" | "key_missing" | "no_peer" | "storage" | "integrity" | "capacity" | "cancelled";
    readonly "state": "absent" | "waiting_for_key" | "queued" | "fetching" | "present" | "unavailable" | "failed";
  })[];
  readonly "url"?: string;
};

export type SnapshotPage = {
  readonly "highWater": ProjectionHighWater;
  readonly "nextBefore"?: string;
  readonly "showArchived": boolean;
  readonly "snapshots": readonly SnapshotSummary[];
};

export type SnapshotReadQuery = {
  readonly "offset"?: number;
  readonly "snapshotId": SnapshotId;
};

export type SnapshotRequest = {
  readonly "snapshotId": SnapshotId;
};

export type SnapshotSummary = {
  readonly "archived": boolean;
  readonly "author": SigningKey;
  readonly "authorName"?: string;
  readonly "conflict": boolean;
  readonly "defaultVisible": boolean;
  readonly "editedAt"?: Timestamp;
  readonly "exhibitId": ExhibitId;
  readonly "historicalNewest": boolean;
  readonly "locallyRemoved": boolean;
  readonly "orderKey": string;
  readonly "rootId": SnapshotId;
  readonly "snapshotId": SnapshotId;
  readonly "title": Title;
};

export type Summary = {
  readonly "id": ExhibitId;
  readonly "kind": "draft";
  readonly "revision": Revision;
  readonly "title": string;
  readonly "updatedAt": string;
};

export type Timestamp = string;

export type Title = string;

export type ViewState = {
  readonly "expanded": readonly ExhibitId[];
  readonly "layout"?: PanelLayout;
  readonly "selection"?: {
    readonly "exhibitId": ExhibitId;
    readonly "kind": "draft";
    readonly "revision"?: number;
  } | {
    readonly "kind": "snapshot";
    readonly "snapshotId": SnapshotId;
  };
};

export type ExhibitsContract = {
  readonly requests: {
    readonly "draft.delete": { readonly request: GuardedDeleteRequest; readonly response: {
        readonly "deleted": boolean;
      } };
    readonly "draft.history": { readonly request: HistoryRequest; readonly response: HistoryPage };
    readonly "draft.restore": { readonly request: RestoreRequest; readonly response: {
        readonly "revision": Revision;
      } };
    readonly "draft.revision.delete": { readonly request: {
        readonly "exhibitId": ExhibitId;
        readonly "expectedRevision": number;
        readonly "incarnation": Incarnation;
        readonly "operationId": OperationId;
        readonly "revision": number;
      }; readonly response: {
        readonly "deleted": boolean;
      } };
    readonly "draft.revision.open": { readonly request: RevisionRequest; readonly response: Opened };
    readonly "draft.revision.read": { readonly request: RevisionRequest; readonly response: RevisionManifest };
    readonly "exhibit.list": { readonly request: {
        readonly "before"?: string;
        readonly "limit"?: number;
      }; readonly response: Page };
    readonly "exhibit.open": { readonly request: {
        readonly "exhibitId": ExhibitId;
      }; readonly response: Opened };
    readonly "snapshot.archive": { readonly request: ArchiveRequest; readonly response: OperationStatus };
    readonly "snapshot.continue": { readonly request: ContinueRequest; readonly response: {
        readonly "revision": Revision;
      } };
    readonly "snapshot.list": { readonly request: SnapshotListQuery; readonly response: SnapshotPage };
    readonly "snapshot.open": { readonly request: SnapshotRequest; readonly response: SnapshotOpened };
    readonly "snapshot.preferences": { readonly request: {
        readonly "showArchived"?: boolean;
      }; readonly response: {
        readonly "showArchived": boolean;
      } };
    readonly "snapshot.publication.cancel": { readonly request: OperationRequest; readonly response: OperationStatus };
    readonly "snapshot.publication.pending": { readonly request: {
        readonly "exhibitId": ExhibitId;
      }; readonly response: {
        readonly "publication": null | OperationStatus;
      } };
    readonly "snapshot.publication.status": { readonly request: OperationRequest; readonly response: OperationStatus };
    readonly "snapshot.publish": { readonly request: PublishRequest; readonly response: OperationStatus };
    readonly "snapshot.read": { readonly request: SnapshotReadQuery; readonly response: SnapshotManifest };
    readonly "snapshot.remove": { readonly request: RetentionRequest; readonly response: ContentStatus };
    readonly "snapshot.restore": { readonly request: RetentionRequest; readonly response: ContentStatus };
    readonly "snapshot.status": { readonly request: SnapshotRequest; readonly response: ContentStatus };
    readonly "view.state": { readonly request: {
        readonly "set"?: ViewState;
      }; readonly response: ViewState };
  };
  readonly subscriptions: {
    readonly "exhibits.changed": { readonly request: Record<string, never>; readonly event: Change };
    readonly "snapshots.changed": { readonly request: Record<string, never>; readonly event: Record<string, never> };
  };
};
