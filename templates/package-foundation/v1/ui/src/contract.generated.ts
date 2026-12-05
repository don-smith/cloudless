// Generated from ui-contract.json by teamarness-contract-types. Do not edit.

export type PanelLayout = {
  readonly [key: string]: PanelLayoutEntry;
};

export type PanelLayoutEntry = {
  readonly "collapsed": boolean;
  readonly "width": number;
};

export type UiState = {
  readonly "layout"?: PanelLayout;
};

export type PackageContract = {
  readonly requests: {
    readonly "__REQUEST_NAMESPACE__.read": { readonly request: Record<string, never>; readonly response: {
        readonly "displayName": string;
        readonly "message": string;
        readonly "readCount": number;
      } };
    readonly "__REQUEST_NAMESPACE__.ui_state.get": { readonly request: Record<string, never>; readonly response: {
        readonly "state": UiState | null;
      } };
    readonly "__REQUEST_NAMESPACE__.ui_state.put": { readonly request: {
        readonly "state": UiState;
      }; readonly response: Record<string, never> };
  };
  readonly subscriptions: Record<string, never>;
};
