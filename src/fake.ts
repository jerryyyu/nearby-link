// An in-memory transport for tests: any number of hosts and joiners on one
// clock, with a per-frame delay, an oversize refusal like the native one,
// and switches for a dropped link, a vanished host, a lost or held
// direction, a network outage and a denied permission.
import type { Clock } from "./clock.js";
import { DEFAULT_LIMITS, utf8Bytes } from "./protocol.js";
import { NearbyError, type HostHandlers, type HostLink, type JoinHandlers, type JoinLink, type LinkState, type NearbyTransport } from "./transport.js";

interface FakeHost {
  handlers: HostHandlers;
  peers: Map<string, JoinHandlers>;
  stopped: boolean;
  /** In the background: not advertised, so a join finds nothing. */
  away: boolean;
}

/** A join on an endpoint of the old path: it hangs until it is aborted. */
function stalled(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    const aborted = () => reject(new NearbyError("failed", "aborted"));
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) aborted();
  });
}

export class FakeTransport implements NearbyTransport {
  private hosts = new Map<string, FakeHost>();
  /** Joiner ends whose close has been delivered. */
  private gone = new WeakSet<JoinHandlers>();
  private seq = 0;
  private clock: Clock;
  /** Seconds each frame takes to arrive. */
  delay: number;
  /** The largest frame either end may send, in UTF-8 bytes. */
  frameBytes: number = DEFAULT_LIMITS.frameBytes;
  /** The next host() or join() fails as a denied permission. */
  deny = false;
  /** Joins come up over peer-to-peer Wi-Fi. */
  peerToPeer = false;
  /** Every frame that crossed, in order. */
  readonly wire: { from: string; to: string; text: string }[] = [];
  /** A joiner's frames to the host, by peer: lost on the way (the link
   *  stays up and the host's frames still arrive), or held until `release`. */
  private inbound = new Map<string, "lost" | (() => void)[]>();
  /** The host's frames to a joiner, by peer: lost on the way. */
  private outboundLost = new Set<string>();

  /** The joiner's network: while down, a join finds nothing, or (`stall`)
   *  hangs on an endpoint of the old path and never settles. */
  private up = true;
  private downMode: "fail" | "stall" = "fail";
  private pathListeners = new Set<(up: boolean) => void>();

  constructor(clock: Clock, delay = 0) {
    this.clock = clock;
    this.delay = delay;
  }

  path(fn: (up: boolean) => void): () => void {
    this.pathListeners.add(fn);
    return () => { this.pathListeners.delete(fn); };
  }

  /** The joiner's network goes down (the links of `code` drop with it) or
   *  comes back, as the native path monitor reports it. */
  network(up: boolean, code?: string, mode: "fail" | "stall" = "fail"): void {
    this.up = up;
    this.downMode = mode;
    if (!up && code !== undefined) for (const peer of this.peersOf(code)) this.drop(code, peer);
    for (const fn of [...this.pathListeners]) fn(up);
  }

  private later(fn: () => void): void {
    this.clock.setTimeout(fn, this.delay);
  }

  /** Reports why a host() or join() fails, then fails it. */
  private refuse(handlers: HostHandlers | JoinHandlers, state: LinkState): never {
    handlers.state(state);
    throw new NearbyError(state);
  }

  private checkSize(text: string): void {
    if (utf8Bytes(text) > this.frameBytes) throw new NearbyError("failed", "frame too large");
  }

  async host(code: string, handlers: HostHandlers): Promise<HostLink> {
    if (this.deny) this.refuse(handlers, "denied");
    const h: FakeHost = { handlers, peers: new Map(), stopped: false, away: false };
    this.hosts.set(code, h);
    handlers.state("ready");
    return {
      send: (peer, text) => {
        this.checkSize(text);
        const p = h.peers.get(peer);
        if (!p || h.stopped) return;
        this.wire.push({ from: "host", to: peer, text });
        if (this.outboundLost.has(peer)) return;
        // frames sent before a close still arrive, ahead of the close
        this.later(() => { if (!this.gone.has(p)) p.message(text); });
      },
      close: (peer) => this.cut(h, peer),
      stop: () => this.stopHost(code),
    };
  }

  /** `device`: which device joins, as the host sees it; each join is its
   *  own device unless a test names one. */
  async join(code: string, handlers: JoinHandlers, device?: string): Promise<JoinLink> {
    if (this.deny) this.refuse(handlers, "denied");
    if (!this.up) {
      if (this.downMode === "fail") this.refuse(handlers, "wifiOff");
      handlers.state("waiting");
      return stalled(handlers.signal);
    }
    const h = this.hosts.get(code);
    if (!h || h.away) this.refuse(handlers, "notFound");
    const peer = `p${++this.seq}`;
    const phone = device ?? `d${this.seq}`;
    h.peers.set(peer, handlers);
    this.later(() => { if (h.peers.get(peer) === handlers) h.handlers.peer(peer, true, phone); });
    return {
      peerToPeer: this.peerToPeer,
      send: (text) => {
        this.checkSize(text);
        if (h.peers.get(peer) !== handlers) return;
        this.wire.push({ from: peer, to: "host", text });
        const arrive = () => { if (!h.stopped) h.handlers.message(peer, text); };
        const way = this.inbound.get(peer);
        if (way === undefined) this.later(arrive);
        else if (way !== "lost") way.push(arrive);
      },
      close: () => this.cut(h, peer),
    };
  }

  /** Raw text from a peer, as a modified joiner would send it, unchecked. */
  inject(code: string, peer: string, text: string): void {
    const h = this.hosts.get(code);
    if (h?.peers.has(peer)) h.handlers.message(peer, text);
  }

  /** From now on `peer`'s frames to the host are lost, one way only. */
  lose(peer: string): void {
    this.inbound.set(peer, "lost");
  }

  /** From now on the host's frames to `peer` are lost, one way only. */
  loseToJoiner(peer: string): void {
    this.outboundLost.add(peer);
  }

  /** From now on `peer`'s frames to the host wait until `release`. */
  hold(peer: string): void {
    this.inbound.set(peer, []);
  }

  /** `peer`'s held frames arrive now, in order, and later ones as usual. */
  release(peer: string): void {
    const way = this.inbound.get(peer);
    this.inbound.delete(peer);
    if (Array.isArray(way)) for (const arrive of way) this.later(arrive);
  }

  /** The peer ids currently linked to `code`'s host. */
  peersOf(code: string): string[] {
    return [...(this.hosts.get(code)?.peers.keys() ?? [])];
  }

  /** The link to `peer` drops, as when a device walks out of range. */
  drop(code: string, peer: string): void {
    const h = this.hosts.get(code);
    if (h) this.cut(h, peer);
  }

  private cut(h: FakeHost, peer: string): void {
    const p = h.peers.get(peer);
    if (!p) return;
    h.peers.delete(peer);
    this.later(() => {
      this.gone.add(p);
      p.closed();
      if (!h.stopped) h.handlers.peer(peer, false);
    });
  }

  private cutAll(h: FakeHost): void {
    for (const peer of [...h.peers.keys()]) this.cut(h, peer);
  }

  /** The host app goes to the background and the system ends its links:
   *  every joiner's link closes and the session is not found until
   *  `foreground`. */
  background(code: string): void {
    const h = this.hosts.get(code);
    if (!h) return;
    h.away = true;
    this.cutAll(h);
    h.handlers.state("waiting", "background");
  }

  /** Back in the foreground within the window: advertised again with the
   *  same code, as the native side re-advertises; `ended`: past it, the
   *  session is over. */
  foreground(code: string, ended = false): void {
    const h = this.hosts.get(code);
    if (!h) return;
    if (ended) {
      h.handlers.state("ended");
      this.stopHost(code);
      return;
    }
    h.away = false;
    h.handlers.state("ready");
  }

  /** The host device goes away: every joiner's link closes. */
  stopHost(code: string): void {
    const h = this.hosts.get(code);
    if (!h) return;
    this.cutAll(h);
    h.stopped = true;
    this.hosts.delete(code);
  }
}
