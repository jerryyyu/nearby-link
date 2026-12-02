// The link as the sessions see it. It names no radio: the native plugin
// (native.ts, ios/) is one implementation and FakeTransport (fake.ts), in
// memory, is the other, so the session layer and the app's own protocol are
// tested with no device.

/**
 * What the link reports about itself, beyond its peers.
 * - `ready`: the host is advertising.
 * - `waiting`: in progress; `detail` "background" (the host left the app and
 *   the system stopped advertising), "prompt" (a join paused while the app
 *   is inactive, usually the Local Network alert) or "active" (back).
 * - `denied`: Local Network permission is off.
 * - `wifiOff`: no network to look on.
 * - `notFound`: no session for the code was found in time, or every one
 *   found refused it.
 * - `failed`: anything else; `detail` says what.
 * - `ended`: the host was away from the app longer than its window, so its
 *   session is over.
 * - `version`: the only sessions found run another protocol version.
 */
export type LinkState = "ready" | "waiting" | "denied" | "wifiOff" | "notFound" | "failed" | "ended" | "version";

export const LINK_STATES: readonly LinkState[] = ["ready", "waiting", "denied", "wifiOff", "notFound", "failed", "ended", "version"];

export interface HostHandlers {
  /** `device`: an opaque id for the device at the other end (one per remote
   *  address for this session, never the address), when the transport can
   *  tell. Two links from one device share it; an address is not an
   *  identity, so use it for logs, not for authorization. */
  peer(peer: string, connected: boolean, device?: string): void;
  message(peer: string, text: string): void;
  state(state: LinkState, detail?: string): void;
  /** A send to `peer` failed after `send` returned (the native answer is
   *  asynchronous): the link is no good. */
  sendFailed?(peer: string, why: string): void;
  /** The transport refused an inbound link before it was a peer, by which
   *  of its own limits. */
  refused?(reason: string): void;
}

export interface HostLink {
  send(peer: string, text: string): void;
  close(peer: string): void;
  stop(): void;
}

export interface JoinHandlers {
  message(text: string): void;
  /** The link to the host is gone (out of range, host stopped, closed). */
  closed(): void;
  state(state: LinkState, detail?: string): void;
  /** A resume of an earlier link: the native side looks in short cycles and
   *  tries the host it last reached first. */
  resume?: boolean;
  /** Aborting it ends the join: before the link is up the join rejects and
   *  the native look stops (with its screen wake lock); after, it closes
   *  the link as close() would. */
  signal?: AbortSignal;
}

export interface JoinLink {
  /** The link runs over peer-to-peer Wi-Fi (AWDL), whose answers can take
   *  longer while the device also has a Wi-Fi network. */
  peerToPeer?: boolean;
  send(text: string): void;
  close(): void;
}

export interface NearbyTransport {
  /** Advertise a session for `code`; resolves once it is listening. */
  host(code: string, handlers: HostHandlers): Promise<HostLink>;
  /** Find the session for `code` and connect; rejects (after a `state`)
   *  when there is none or the link cannot be made. */
  join(code: string, handlers: JoinHandlers): Promise<JoinLink>;
  /** Calls `fn` with each change of the device's network path (true: a
   *  usable path is back); returns the unsubscribe. */
  path?(fn: (up: boolean) => void): () => void;
}

export class NearbyError extends Error {
  readonly state: LinkState;
  constructor(state: LinkState, message: string = state) {
    super(message);
    this.name = "NearbyError";
    this.state = state;
  }
}
