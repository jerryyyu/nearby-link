// The host's side of a session: every byte from a joiner passes this
// boundary first. Frame size, the upkeep and message rate limits, the
// hello and its version, link caps and silence are enforced here; the
// application sees only hellos (until it admits a link) and then messages.
// Anything that fails is dropped or ends that link; nothing here throws into
// the application.
import { type Clock, type PauseWatch, pauseWatch, realClock } from "./clock";
import { frameType, silentLogger, type Logger } from "./log";
import {
  KEEPALIVE, KEEPALIVE_TEXT, PING, PING_TEXT, PONG_TEXT, limitsWith, parseHello, parseObject, utf8Bytes,
  type Hello, type Json, type Limits,
} from "./protocol";
import { NearbyError, type HostLink, type LinkState, type NearbyTransport } from "./transport";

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

interface Peer {
  device: string | null;
  admitted: boolean;
  /** Bumped at each hello deadline, so only the latest one fires. */
  deadline: number;
  /** Clock times of this second's messages, for the rate limit. */
  recent: number[];
  /** The same for its pings and keepalives, on their own budget. */
  upkeep: number[];
  /** Clock time of the link's latest frame, for the liveness check. */
  heard: number;
  /** The host is ending the link after its last frame: nothing more is read. */
  ending: boolean;
  closed: boolean;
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
  private pauses: PauseWatch;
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
    const link = await transport.host(code, {
      peer: (peer, connected, device) => (connected ? this.onPeer(peer, device ?? null) : this.onGone(peer)),
      message: (peer, text) => this.onMessage(peer, text),
      sendFailed: (peer) => this.sendFailed(peer),
      refused: (reason) => this.refuse(`native_${reason}`),
      state: (state, detail) => this.handlers.state?.(state, detail),
    });
    if (this.stopped) {
      // stopped while the listener was on its way: it must not stay up
      link.stop();
      throw new NearbyError("failed", "stopped");
    }
    this.link = link;
    const release = this.pauses.hold();
    const off = this.pauses.on((from, to) => this.paused(from, to));
    this.offPauses = () => {
      release();
      off();
    };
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
    if (p && !p.closed) p.admitted = true;
  }

  /** A link not yet admitted has `seconds` from now to be (for a joiner
   *  that is looking before it commits). */
  extendHello(peer: string, seconds: number): void {
    const p = this.peers.get(peer);
    if (p && !p.admitted && !p.closed) this.helloBy(peer, p, seconds);
  }

  /** One frame to `peer`; a send that fails ends that link. */
  send(peer: string, text: string): boolean {
    const p = this.peers.get(peer);
    if (!p || p.closed || !this.link) return false;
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
    this.onGone(peer);
    this.link?.close(peer);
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
    this.refuse("send", peer);
    this.end(peer);
  }

  private refuse(reason: string, peer = "", text = ""): void {
    this.refusedCounts[reason] = (this.refusedCounts[reason] ?? 0) + 1;
    this.log("server", `REFUSED ${reason}${peer ? ` from ${peer}` : ""}${text ? ` (${frameType(text)})` : ""}`);
    this.handlers.refused?.(reason, peer || undefined);
  }

  private onPeer(id: string, device: string | null): void {
    this.log("server", `link ${id} up${device ? ` from ${device}` : ""}`);
    if (this.peers.size >= this.limits.peers || this.stopped) {
      this.refuse("peers");
      this.link?.close(id);
      return;
    }
    if ([...this.peers.values()].filter((p) => !p.admitted).length >= this.limits.unadmitted) {
      this.refuse("unadmitted");
      this.link?.close(id);
      return;
    }
    const peer: Peer = { device, admitted: false, deadline: 0, recent: [], upkeep: [], heard: this.clock.now(), ending: false, closed: false };
    this.peers.set(id, peer);
    this.helloBy(id, peer, this.limits.helloSeconds);
    this.listen(id, peer);
    this.handlers.link?.(id, device);
  }

  /** The link must be admitted within `seconds`, or it ends. */
  private helloBy(id: string, peer: Peer, seconds: number): void {
    const mine = ++peer.deadline;
    this.pauses.after(() => {
      if (this.peers.get(id) === peer && !peer.admitted && peer.deadline === mine) {
        this.refuse("hello_timeout", id);
        this.end(id);
      }
    }, seconds);
  }

  /** A link that sends nothing for silentSeconds is gone (the device walked
   *  away). The joiner's client pings well inside it. */
  private listen(id: string, peer: Peer): void {
    const wait = Math.max(0, peer.heard + this.limits.silentSeconds - this.clock.now());
    this.clock.setTimeout(() => {
      if (this.peers.get(id) !== peer || peer.closed) return;
      this.pauses.poll();
      // within a microsecond counts as due: a float clock can land a hair
      // short, and a wait that small would never move it forward
      if (this.clock.now() - peer.heard >= this.limits.silentSeconds - 1e-6) {
        this.refuse("silent", id);
        this.end(id);
      } else this.listen(id, peer);
    }, wait);
  }

  /** The host page was stopped from `from` to `to` (a JS freeze, the
   *  background): every link's frames from then are still queued on their
   *  way in, so no link counts that time as its own silence. */
  private paused(from: number, to: number): void {
    this.log("server", `the host page was paused ${(to - from).toFixed(1)} s; every link is kept`);
    for (const peer of this.peers.values()) peer.heard = Math.max(peer.heard, to);
  }

  private onGone(id: string): void {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.log("server", `link ${id} gone`);
    this.peers.delete(id);
    peer.closed = true;
    this.handlers.gone?.(id);
  }

  private onMessage(id: string, text: string): void {
    const peer = this.peers.get(id);
    if (!peer || peer.closed || peer.ending) return;
    try {
      this.receive(id, peer, text);
    } catch (e) {
      // a defect in a handler must not take the host down with it
      this.refuse("exception", id, typeof text === "string" ? text : "");
      this.log("server", `exception: ${String(e)}`);
      this.end(id);
    }
  }

  private receive(id: string, peer: Peer, text: string): void {
    if (typeof text !== "string" || utf8Bytes(text) > this.limits.frameBytes) {
      this.refuse("size", id);
      this.end(id);
      return;
    }
    const now = this.clock.now();
    peer.heard = now;
    if (text === KEEPALIVE_TEXT || text === PING_TEXT) {
      // a link's own upkeep, answered here and never seen by the app. It
      // has its own, wider budget: a peer-to-peer link that paused hands
      // over its held keepalives in one burst, which is not a flood
      peer.upkeep = peer.upkeep.filter((t) => now - t < 1);
      peer.upkeep.push(now);
      if (peer.upkeep.length > this.limits.upkeepPerSecond) {
        this.refuse("rate", id, text);
        this.end(id);
        return;
      }
      this.link?.send(id, text === PING_TEXT ? PONG_TEXT : KEEPALIVE_TEXT);
      return;
    }
    peer.recent = peer.recent.filter((t) => now - t < 1);
    peer.recent.push(now);
    if (peer.recent.length > this.limits.perSecond) {
      this.refuse("rate", id, text);
      this.end(id);
      return;
    }
    const msg = parseObject(text);
    if (msg === null) {
      this.refuse("json", id);
      this.end(id);
      return;
    }
    if (msg.type === KEEPALIVE || msg.type === PING) {
      // upkeep in another spelling: not a message, so dropped
      this.refuse("message", id, text);
      return;
    }
    this.log("server", `in ${frameType(text)} from ${id}${peer.admitted ? "" : " (not admitted)"}`);
    if (!peer.admitted) {
      const hello = parseHello(msg);
      if (hello === null) {
        this.refuse("hello", id, text);
        this.end(id);
        return;
      }
      const version = this.opts.protocolVersion ?? 1;
      if (hello.nearby_v !== version) {
        this.refuse("version", id);
        const reply = this.opts.versionMismatchText?.(hello.nearby_v) ?? null;
        if (reply !== null) this.link?.send(id, reply);
        this.endSoon(id);
        return;
      }
      this.handlers.hello(id, hello);
      return;
    }
    this.handlers.message(id, msg, text);
  }
}
