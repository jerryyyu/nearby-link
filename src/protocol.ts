// The session protocol both ends speak on top of the transport's text
// frames: a hello envelope, a liveness ping and its pong, and a keepalive.
// Everything else is the application's. The frame texts below are part of
// the wire format: changing one breaks every deployed peer.

export interface Limits {
  /** One frame either way, in UTF-8 bytes (the native WebSocket cap). */
  frameBytes: number;
  /** Application messages a joiner may send per second before the host
   *  closes its link. */
  perSecond: number;
  /** Pings and keepalives a joiner may send per second (a paused
   *  peer-to-peer link's held ones arrive together). */
  upkeepPerSecond: number;
  /** The hello must arrive this soon after the link opens, and the host's
   *  app must admit the link by then. Longer than a resume's own wait for
   *  the host's answer (resumeSeconds + resumeGraceSeconds), so a hello held
   *  on the way is given up by the joiner first. */
  helloSeconds: number;
  /** Links the host keeps, admitted or not. */
  peers: number;
  /** Links not yet admitted (still in their hello). */
  unadmitted: number;
  /** The joiner pings this often while its link is open... */
  pingSeconds: number;
  /** ...and either end treats a link silent this long as gone. */
  silentSeconds: number;
  /** The host answers a ping at once: a joiner whose ping goes unanswered
   *  this long treats the link as stuck, even while the host's own frames
   *  still arrive, and makes a new one. */
  pongSeconds: number;
  /** The same over peer-to-peer Wi-Fi, which can pause for seconds while
   *  the radio also serves a Wi-Fi network. */
  pongSecondsPeerToPeer: number;
  /** A joiner gives up a stuck link at most this often (per clock). */
  stuckSpacingSeconds: number;
  /** A resume must have its link up this soon (longer than the native 4 s
   *  resume look plus its 3 s handshake), or the attempt is abandoned... */
  linkSeconds: number;
  /** ...and the host's answer to its hello this soon after. */
  resumeSeconds: number;
  /** A resume's link that has answered nothing by resumeSeconds gets this
   *  much longer before the attempt is abandoned. */
  resumeGraceSeconds: number;
  /** A peer-to-peer link's keepalive interval while the app marks the
   *  session active. */
  keepaliveSeconds: number;
  /** The joiner logs the spread of its round trips this often. */
  summarySeconds: number;
  /** A link the host ends after a last frame stays open this long first. */
  drainSeconds: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  frameBytes: 16 * 1024,
  perSecond: 20,
  upkeepPerSecond: 120,
  helloSeconds: 8,
  peers: 6,
  unadmitted: 3,
  pingSeconds: 5,
  silentSeconds: 20,
  pongSeconds: 4,
  pongSecondsPeerToPeer: 8,
  stuckSpacingSeconds: 10,
  linkSeconds: 8,
  resumeSeconds: 5,
  resumeGraceSeconds: 2,
  keepaliveSeconds: 0.25,
  summarySeconds: 30,
  drainSeconds: 1,
});

export function limitsWith(over: Partial<Limits> | undefined): Limits {
  return { ...DEFAULT_LIMITS, ...(over ?? {}) };
}

export type Json = Record<string, unknown>;

/** The liveness ping and its answer. They cross the link only: the host
 *  answers the ping itself and the joiner's client keeps the pong. */
export const PING = "nearby_ping";
export const PONG = "nearby_pong";
export const PING_TEXT = JSON.stringify({ type: PING });
export const PONG_TEXT = JSON.stringify({ type: PONG });
/** A peer-to-peer link's keepalive, both ways: sent often enough while the
 *  session is active that the radio stays awake between messages, and
 *  answered by the host with the same frame. It crosses the link only. */
export const KEEPALIVE = "nearby_ka";
export const KEEPALIVE_TEXT = JSON.stringify({ type: KEEPALIVE });

/** The joiner's first frame: the envelope's two fields, then whatever the
 *  application adds. Never the code: holding it is what let the link's TLS
 *  handshake finish. */
export const HELLO = "nearby_hello";
export interface Hello extends Json {
  type: typeof HELLO;
  nearby_v: number;
}

/** The hello text for `version` with the application's `fields` (which may
 *  not override the envelope). */
export function helloText(version: number, fields: Json = {}): string {
  const { type: _t, nearby_v: _v, ...rest } = fields;
  return JSON.stringify({ type: HELLO, nearby_v: version, ...rest });
}

/** The hello envelope, checked: null unless `msg` is a hello with a numeric
 *  version. The application checks its own fields. */
export function parseHello(msg: Json): Hello | null {
  if (msg.type !== HELLO || typeof msg.nearby_v !== "number" || !Number.isFinite(msg.nearby_v)) return null;
  return msg as Hello;
}

/** Whether `text` is one of the link's own upkeep frames. */
export function isUpkeep(text: string): boolean {
  return text === PING_TEXT || text === PONG_TEXT || text === KEEPALIVE_TEXT;
}

const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

/** Parses one frame as a JSON object, or null. */
export function parseObject(text: string): Json | null {
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}
