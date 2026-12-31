// The host's side of a session: every byte from a joiner passes this
// boundary first. Frame size, the upkeep and message rate limits, the
// hello and its version, link caps and silence are enforced here; the
// application sees only hellos (until it admits a link) and then messages.
// Anything that fails is dropped or ends that link; nothing here throws into
// the application.
import { type Clock, type PauseWatch, onPauses, pauseWatch, realClock } from "./clock.js";
import { frameType, silentLogger, type Logger } from "./log.js";
import {
  KEEPALIVE, KEEPALIVE_TEXT, PING, PING_TEXT, PONG_TEXT, limitsWith, parseHello, parseObject, utf8Bytes,
  type Hello, type Json, type Limits,
} from "./protocol.js";
import { NearbyError, type HostLink, type LinkState, type NearbyTransport } from "./transport.js";

export interface NearbyServerHandlers {
  /** A new link is up. It must send a hello, and be admitted, within
   *  Limits.helloSeconds (extendHello moves that deadline). */
  link?(peer: string, device: string | null): void;
  /** A frame from a link not yet admitted: its hello envelope is checked
   *  (type and version); the application checks its own fields, then calls
   *  admit(peer), answers and waits for another hello, or ends the link. */
  hello(peer: string, hello: Hello): void;
  /** A frame from an admitted link, a JSON object that is not upkeep. */
  message(peer: string, msg: Json, text: string): void;
  /** The link is gone, whichever end ended it. */
  gone?(peer: string): void;
  /** Transport states (ready, waiting, ended...). On `ended` the session
   *  is over: the host was away longer than its window. */
  state?(state: LinkState, detail?: string): void;
  /** The boundary or the transport refused something, by reason. */
  refused?(reason: string, peer?: string): void;
}

export interface NearbyServerOptions {
  clock?: Clock;
  log?: Logger;
  limits?: Partial<Limits>;
  /** The version a hello must carry. Must equal the clients'. */
  protocolVersion?: number;
  /** Sent to a link whose hello has another version, before it ends. */
  versionMismatchText?: (theirs: number) => string | null;
}

/** At most this many seconds of a host pause's backlog are not counted
 *  against a link's rates. */
const BACKLOG_SECONDS = 10;

/** How many frames of one kind a link may send per second. After the host
 *  page's own pause, the frames the joiner sent meanwhile arrive at once, as
 *  the page wakes: what its allowed rate could have queued is not a flood,
 *  so it is not counted. */
class RateLimit {
  private readonly perSecond: number;
  /** Clock times of this second's counted frames. */
  private recent: number[] = [];
  private backlog = 0;
  private backlogUntil = -Infinity;

  constructor(perSecond: number) {
    this.perSecond = perSecond;
  }

  allows(now: number): boolean {
    if (now <= this.backlogUntil && this.backlog > 0) {
      this.backlog -= 1;
      return true;
    }
    this.recent = this.recent.filter((t) => now - t < 1);
    this.recent.push(now);
    return this.recent.length <= this.perSecond;
  }

  paused(from: number, to: number): void {
    this.recent = [];
    this.backlog = Math.ceil(this.perSecond * Math.min(to - from, BACKLOG_SECONDS));
    this.backlogUntil = to + 1;
  }
}

/** A link that is up: it is in the server's map until it is gone. */
interface Peer {
  admitted: boolean;
  /** Bumped at each hello deadline, so only the latest one fires. */
  deadline: number;
  readonly messages: RateLimit;
  /** Its pings and keepalives, on their own budget. */
  readonly upkeep: RateLimit;
  /** Clock time of the link's latest frame, for the liveness check. */
  heard: number;
  /** The host is ending the link after its last frame: nothing more is read. */
  ending: boolean;
}

export class NearbyServer {
  private peers = new Map<string, Peer>();
  private link: HostLink | null = null;
  private stopped = false;
  private readonly handlers: NearbyServerHandlers;
  private readonly opts: NearbyServerOptions;
  private readonly limits: Limits;
  private readonly clock: Clock;
  private readonly log: Logger;
  /** The host page's own pauses: a link's silence leaves them out. */
  private readonly pauses: PauseWatch;
  private offPauses: () => void = () => {};
  /** Counts of what the boundary refused, by reason. */
  readonly refusedCounts: Record<string, number> = {};

  constructor(handlers: NearbyServerHandlers, opts: NearbyServerOptions = {}) {
    this.handlers = handlers;
    this.opts = opts;
    this.limits = limitsWith(opts.limits);
    this.clock = opts.clock ?? realClock;
    this.log = opts.log ?? silentLogger;
    this.pauses = pauseWatch(this.clock);
  }

  /** Advertise the session for `code` on `transport`. */
  async start(transport: NearbyTransport, code: string): Promise<void> {
    // a link can come up before host() resolves: its events wait for the
    // host link, so the server can answer or refuse it
    let up = false;
    const held: (() => void)[] = [];
    const run = (fn: () => void) => {
      if (up) fn();
      else held.push(fn);
    };
    const link = await transport.host(code, {
      peer: (peer, connected, device) => run(() => (connected ? this.onPeer(peer, device ?? null) : this.onGone(peer))),
      message: (peer, text) => run(() => this.onMessage(peer, text)),
      sendFailed: (peer) => run(() => this.sendFailed(peer)),
      refused: (reason) => this.refuse(`native_${reason}`),
      state: (state, detail) => this.handlers.state?.(state, detail),
    });
    if (this.stopped) {
      // stopped while the listener was on its way: it must not stay up
      link.stop();
      throw new NearbyError("failed", "stopped");
    }
    this.link = link;
    this.offPauses = onPauses(this.pauses, (from, to) => this.paused(from, to));
    up = true;
    for (const fn of held) fn();
  }

  stop(): void {
    this.stopped = true;
    this.offPauses();
    for (const id of [...this.peers.keys()]) this.end(id);
    this.link?.stop();
    this.link = null;
  }

  /** The link ids, admitted or not. */
  peerIds(): string[] {
    return [...this.peers.keys()];
  }

  isAdmitted(peer: string): boolean {
    return this.peers.get(peer)?.admitted === true;
  }

  /** The link passed the application's hello: from now on its frames are
   *  messages. */
  admit(peer: string): void {
    const p = this.peers.get(peer);
    if (p) p.admitted = true;
  }

  /** A link not yet admitted has `seconds` from now to be (for a joiner
   *  that is looking before it commits). */
  extendHello(peer: string, seconds: number): void {
    const p = this.peers.get(peer);
    if (p && !p.admitted) this.helloBy(peer, p, seconds);
  }

  /** One frame to `peer`; a send that fails ends that link. */
  send(peer: string, text: string): boolean {
    if (!this.link || !this.peers.has(peer)) return false;
    try {
      this.link.send(peer, text);
    } catch {
      this.sendFailed(peer);
      return false;
    }
    this.log("server", `out ${frameType(text)} to ${peer}`);
    return true;
  }

  /** End one link now. */
  end(peer: string): void {
    this.link?.close(peer);
    this.onGone(peer);
  }

  /** End one link after its last frame has had Limits.drainSeconds to go out. */
  endSoon(peer: string): void {
    const p = this.peers.get(peer);
    if (!p || p.ending) return;
    p.ending = true;
    this.clock.setTimeout(() => { if (this.peers.get(peer) === p) this.end(peer); }, this.limits.drainSeconds);
  }

  private sendFailed(peer: string): void {
    if (!this.peers.has(peer)) return;
    this.reject("send", peer);
  }

  /** Refuses what `peer` sent (or did not) and ends its link. */
  private reject(reason: string, peer: string, text?: string): void {
    this.refuse(reason, peer, text);
    this.end(peer);
  }

  private refuse(reason: string, peer?: string, text?: string): void {
    this.refusedCounts[reason] = (this.refusedCounts[reason] ?? 0) + 1;
    this.log("server", `REFUSED ${reason}${peer ? ` from ${peer}` : ""}${text ? ` (${frameType(text)})` : ""}`);
    this.handlers.refused?.(reason, peer);
  }

  /** The cap a new link would go over, or null. */
  private overCap(): "peers" | "unadmitted" | null {
    if (this.peers.size >= this.limits.peers || this.stopped) return "peers";
    const waiting = [...this.peers.values()].filter((p) => !p.admitted).length;
    return waiting >= this.limits.unadmitted ? "unadmitted" : null;
  }

  private onPeer(id: string, device: string | null): void {
    this.log("server", `link ${id} up${device ? ` from ${device}` : ""}`);
    const cap = this.overCap();
    if (cap !== null) {
      this.refuse(cap);
      this.link?.close(id);
      return;
    }
    const peer: Peer = {
      admitted: false,
      deadline: 0,
      messages: new RateLimit(this.limits.perSecond),
      upkeep: new RateLimit(this.limits.upkeepPerSecond),
      heard: this.clock.now(),
      ending: false,
    };
    this.peers.set(id, peer);
    this.helloBy(id, peer, this.limits.helloSeconds);
    this.listen(id, peer);
    this.handlers.link?.(id, device);
  }

  /** The link must be admitted within `seconds`, or it ends. */
  private helloBy(id: string, peer: Peer, seconds: number): void {
    const mine = ++peer.deadline;
    this.pauses.after(() => {
      if (this.peers.get(id) === peer && !peer.admitted && peer.deadline === mine) this.reject("hello_timeout", id);
    }, seconds);
  }

  /** A link that sends nothing for silentSeconds is gone (the device walked
   *  away). The joiner's client pings well inside it. */
  private listen(id: string, peer: Peer): void {
    const wait = Math.max(0, peer.heard + this.limits.silentSeconds - this.clock.now());
    this.clock.setTimeout(() => {
      if (this.peers.get(id) !== peer) return;
      this.pauses.poll();
      // within a microsecond counts as due: a float clock can land a hair
      // short, and a wait that small would never move it forward
      if (this.clock.now() - peer.heard >= this.limits.silentSeconds - 1e-6) this.reject("silent", id);
      else this.listen(id, peer);
    }, wait);
  }

  /** The host page was stopped from `from` to `to` (a JS freeze, the
   *  background): every link's frames from then are still queued on their
   *  way in, so no link counts that time as its own silence. */
  private paused(from: number, to: number): void {
    this.log("server", `the host page was paused ${(to - from).toFixed(1)} s; every link is kept`);
    for (const peer of this.peers.values()) {
      peer.heard = Math.max(peer.heard, to);
      peer.messages.paused(from, to);
      peer.upkeep.paused(from, to);
    }
  }

  private onGone(id: string): void {
    if (!this.peers.delete(id)) return;
    this.log("server", `link ${id} gone`);
    try {
      this.handlers.gone?.(id);
    } catch (e) {
      // a defect in a handler must not take the host down with it
      this.log("server", `exception in gone: ${String(e)}`);
    }
  }

  private onMessage(id: string, text: string): void {
    // a pause of the host page that just ended is told first, so its
    // backlog is not counted as a flood
    this.pauses.poll();
    const peer = this.peers.get(id);
    if (!peer || peer.ending) return;
    try {
      this.receive(id, peer, text);
    } catch (e) {
      // a defect in a handler must not take the host down with it
      this.refuse("exception", id, text);
      this.log("server", `exception: ${String(e)}`);
      this.end(id);
    }
  }

  private receive(id: string, peer: Peer, text: string): void {
    if (utf8Bytes(text) > this.limits.frameBytes) {
      this.reject("size", id);
      return;
    }
    const now = this.clock.now();
    peer.heard = now;
    // a link's own upkeep is answered here and never seen by the app. It has
    // its own, wider budget: a peer-to-peer link that paused hands over its
    // held keepalives in one burst, which is not a flood
    const upkeep = text === KEEPALIVE_TEXT || text === PING_TEXT;
    if (!(upkeep ? peer.upkeep : peer.messages).allows(now)) {
      this.reject("rate", id, text);
      return;
    }
    if (upkeep) {
      this.link?.send(id, text === PING_TEXT ? PONG_TEXT : KEEPALIVE_TEXT);
      return;
    }
    const msg = parseObject(text);
    if (msg === null) {
      this.reject("json", id);
      return;
    }
    if (msg.type === KEEPALIVE || msg.type === PING) {
      // upkeep in another spelling: not a message, so dropped
      this.refuse("message", id, text);
      return;
    }
    this.log("server", `in ${frameType(text)} from ${id}${peer.admitted ? "" : " (not admitted)"}`);
    if (peer.admitted) this.handlers.message(id, msg, text);
    else this.onHello(id, msg, text);
  }

  private onHello(id: string, msg: Json, text: string): void {
    const hello = parseHello(msg);
    if (hello === null) {
      this.reject("hello", id, text);
      return;
    }
    if (hello.nearby_v === (this.opts.protocolVersion ?? 1)) {
      this.handlers.hello(id, hello);
      return;
    }
    this.refuse("version", id);
    const reply = this.opts.versionMismatchText?.(hello.nearby_v) ?? null;
    if (reply !== null) this.link?.send(id, reply);
    this.endSoon(id);
  }
}
