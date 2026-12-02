// The native plugin's JavaScript interface. The page never chooses the
// service type, protocol version, key identity or code format: those come
// from the app's Capacitor config (plugins.NearbyLink), so a page loaded
// from the web cannot point the link anywhere else. Events carry opaque
// random peer and device ids, never device names or addresses.

export interface PluginListenerHandle {
  remove(): Promise<void> | void;
}

export interface NearbyCapabilities {
  /** False on the web and on platforms without a native implementation. */
  available: boolean;
  platform?: string;
  /** The native config in force (capacitor.config: plugins.NearbyLink). */
  serviceType?: string;
  protocolVersion?: number;
  codeLength?: number;
  codeAlphabet?: string;
  maxMessageBytes?: number;
  debugLog?: boolean;
}

export interface PeerEvent {
  peer: string;
  state: "connected" | "disconnected" | string;
  /** Host side: an opaque id per remote address for this session. */
  device?: string;
  /** Join side: "wifi" or "p2p" (peer-to-peer Wi-Fi). */
  via?: string;
}

export interface MessageEvent {
  peer: string;
  text: string;
}

export interface StateEvent {
  state: string;
  detail?: string;
}

export interface PathEvent {
  satisfied: boolean;
}

export interface RefusedEvent {
  reason?: string;
}

export interface DebugLogEvent {
  text: string;
}

/**
 * One session at a time: a hosted session or a join. A new `host` or `join`
 * ends whatever ran before. Error codes on rejection: `unavailable`,
 * `invalid` (not a code of the configured format), `failed`, `stopped`,
 * `tooLarge`, `noPeer`.
 */
export interface NearbyLinkPlugin {
  capabilities(): Promise<NearbyCapabilities>;
  /** Opens the app's page in Settings, where Local Network is switched on. */
  openSettings(): Promise<void>;
  /** Advertise a session keyed by `code`; resolves once it is listening. */
  host(options: { code: string }): Promise<void>;
  /** Start looking for the session keyed by `code`. Resolves at once; the
   *  link is up when a `peer` event for "host" says "connected". */
  join(options: { code: string; resume?: boolean }): Promise<void>;
  /** One text frame to `peer` ("host" on the join side). */
  send(options: { peer: string; text: string }): Promise<void>;
  close(options: { peer: string }): Promise<void>;
  stop(): Promise<void>;
  addListener(event: "peer", fn: (ev: PeerEvent) => void): Promise<PluginListenerHandle> | PluginListenerHandle;
  addListener(event: "message", fn: (ev: MessageEvent) => void): Promise<PluginListenerHandle> | PluginListenerHandle;
  addListener(event: "state", fn: (ev: StateEvent) => void): Promise<PluginListenerHandle> | PluginListenerHandle;
  addListener(event: "path", fn: (ev: PathEvent) => void): Promise<PluginListenerHandle> | PluginListenerHandle;
  addListener(event: "refused", fn: (ev: RefusedEvent) => void): Promise<PluginListenerHandle> | PluginListenerHandle;
  addListener(event: "debugLog", fn: (ev: DebugLogEvent) => void): Promise<PluginListenerHandle> | PluginListenerHandle;
}
