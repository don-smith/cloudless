// Generated from ui-contract.json by teamarness-contract-types. Do not edit.

export type Actor = {
  readonly "identity": string;
  readonly "kind": "person" | "agent";
};

export type Change = {
  readonly "deleted": boolean;
  readonly "exhibitId": ExhibitId;
  readonly "revision": number;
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

export type Page = {
  readonly "exhibits": readonly Summary[];
  readonly "nextBefore"?: string;
};

export type Path = string;

export type RestoreRequest = {
  readonly "exhibitId": ExhibitId;
  readonly "expectedRevision": number;
  readonly "incarnation": Incarnation;
  readonly "operationId": OperationId;
  readonly "sourceRevision": number;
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
  readonly "sourceRevision"?: number;
  readonly "title": Title;
  readonly "updatedAt": Timestamp;
  readonly "updatedBy": Actor;
};

export type Sha256 = string;

export type Summary = {
  readonly "id": ExhibitId;
  readonly "kind": "draft";
  readonly "revision": Revision;
  readonly "title": string;
  readonly "updatedAt": string;
};

export type Timestamp = string;

export type Title = string;

export type ExhibitsContract = {
  readonly requests: {
    readonly "draft.delete": { readonly request: GuardedDeleteRequest; readonly response: {
        readonly "deleted": boolean;
      } };
    readonly "draft.history": { readonly request: HistoryRequest; readonly response: HistoryPage };
    readonly "draft.restore": { readonly request: RestoreRequest; readonly response: {
        readonly "revision": Revision;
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
  };
  readonly subscriptions: {
    readonly "exhibits.changed": { readonly request: Record<string, never>; readonly event: Change };
  };
};
