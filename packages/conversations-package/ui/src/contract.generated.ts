// Generated from ui-contract.json by cloudless-contract-types. Do not edit.

export type Acknowledgement = {
  readonly "ok": true;
};

export type Availability = "waiting_for_history_access" | "offline" | "catching_up" | "current";

export type Before = string;

export type Change = {
  readonly "id": string;
  readonly "kind": "insert" | "remove";
  readonly "message"?: Message;
  readonly "position": Position;
  readonly "revision": Revision;
  readonly "status"?: "ready" | "pending" | "unavailable";
};

export type Changes = {
  readonly "continuation": Revision;
  readonly "events": readonly Change[];
  readonly "highWater": Revision;
  readonly "resyncRequired"?: boolean;
};

export type Channel = {
  readonly "canHide": boolean;
  readonly "id": ChannelId;
  readonly "slug": Slug;
  readonly "unreadCount": number;
};

export type ChannelId = string;

export type DraftText = string;

export type Epoch = string;

export type Message = {
  readonly "author": string;
  readonly "id": string;
  readonly "isLocal": boolean;
  readonly "markdown": string;
  readonly "position": Position;
};

export type MessageId = string;

export type Page = {
  readonly "epoch": Epoch;
  readonly "messages": readonly Message[];
  readonly "nextBefore"?: Before;
  readonly "pending"?: readonly PendingRow[];
  readonly "revision": Revision;
};

export type PanelLayout = {
  readonly [key: string]: PanelLayoutEntry;
};

export type PanelLayoutEntry = {
  readonly "collapsed": boolean;
  readonly "width": number;
};

export type PendingRow = {
  readonly "id": string;
  readonly "position": Position;
  readonly "status": "pending" | "unavailable";
};

export type Position = string;

export type Principal = {
  readonly "authorKeys"?: readonly string[];
  readonly "fingerprint": string;
  readonly "identity": string;
  readonly "kind": "person" | "agent";
  readonly "name": string | null;
  readonly "principalId": string;
  readonly "stewardPrincipalId": string | null;
};

export type Principals = {
  readonly "available": boolean;
  readonly "cursor": Revision;
  readonly "part"?: number;
  readonly "parts"?: number;
  readonly "principals": readonly Principal[];
};

export type Resolved = {
  readonly "messages": readonly Message[];
  readonly "missing": readonly string[];
  readonly "pending": readonly PendingRow[];
};

export type Revision = string;

export type Slug = string;

export type Snapshot = {
  readonly "availability": Availability;
  readonly "channels": readonly Channel[];
  readonly "warnings"?: readonly string[];
};

export type ViewState = {
  readonly "layout"?: PanelLayout;
  readonly "selectedChannelId"?: ChannelId;
};

export type WindowCursor = string;

export type WindowPage = {
  readonly "epoch": Epoch;
  readonly "messages": readonly Message[];
  readonly "newer"?: WindowCursor;
  readonly "older"?: WindowCursor;
  readonly "pending": readonly PendingRow[];
  readonly "resyncRequired"?: boolean;
  readonly "revision": Revision;
  readonly "target"?: "ready" | "pending" | "unavailable" | "missing";
};

export type ConversationsContract = {
  readonly requests: {
    readonly "conversations.channel.changes": { readonly request: {
        readonly "after": Revision;
        readonly "channelId": ChannelId;
        readonly "epoch": Epoch;
        readonly "limit"?: number;
      }; readonly response: Changes };
    readonly "conversations.channel.create": { readonly request: {
        readonly "slug": Slug;
      }; readonly response: Acknowledgement };
    readonly "conversations.channel.hide": { readonly request: {
        readonly "channelId": ChannelId;
        readonly "confirm": true;
      }; readonly response: Acknowledgement };
    readonly "conversations.channel.jump": { readonly request: {
        readonly "channelId": ChannelId;
        readonly "limit"?: number;
        readonly "messageId": MessageId;
      }; readonly response: WindowPage };
    readonly "conversations.channel.open": { readonly request: {
        readonly "channelId": ChannelId;
        readonly "limit"?: number;
      }; readonly response: Page };
    readonly "conversations.channel.page": { readonly request: {
        readonly "before": Before;
        readonly "channelId": ChannelId;
        readonly "limit"?: number;
      }; readonly response: Page };
    readonly "conversations.channel.resolve": { readonly request: {
        readonly "channelId": ChannelId;
        readonly "ids": readonly string[];
      }; readonly response: Resolved };
    readonly "conversations.channel.window.page": { readonly request: {
        readonly "channelId": ChannelId;
        readonly "cursor": WindowCursor;
        readonly "direction": "older" | "newer";
        readonly "limit"?: number;
      }; readonly response: WindowPage };
    readonly "conversations.draft.get": { readonly request: {
        readonly "channelId": ChannelId;
      }; readonly response: {
        readonly "text": DraftText;
      } };
    readonly "conversations.draft.set": { readonly request: {
        readonly "channelId": ChannelId;
        readonly "text": DraftText;
      }; readonly response: Record<string, never> };
    readonly "conversations.message.post": { readonly request: {
        readonly "channelId": ChannelId;
        readonly "markdown": string;
      }; readonly response: Acknowledgement };
    readonly "conversations.snapshot": { readonly request: Record<string, never>; readonly response: Snapshot };
    readonly "conversations.view.get": { readonly request: Record<string, never>; readonly response: ViewState };
    readonly "conversations.view.set": { readonly request: ViewState; readonly response: Record<string, never> };
  };
  readonly subscriptions: {
    readonly "conversations.changes": { readonly request: Record<string, never>; readonly event: Snapshot };
    readonly "conversations.principals": { readonly request: Record<string, never>; readonly event: Principals };
  };
};
