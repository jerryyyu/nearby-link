// A small app on the session layer for the tests: the host keeps a counter;
// a joiner's {"type":"move","n":k} applies only when k is the current turn,
// and every change is broadcast as {"type":"state","turn":t}. A hello with a
// token the host never gave is refused with an error.
import { NearbyClient, NearbyServer, newResendStore, parseObject, type NearbyClientOptions, type ResendPolicy, type ResendStore } from "../src/index.js";
import { FakeTransport, VirtualClock } from "../src/testing.js";

export const CODE = "K7Q2MX";

export const counterPolicy: ResendPolicy = {
  kindOf: (text) => (parseObject(text)?.type === "move" ? "move" : null),
  isContext: (text) => parseObject(text)?.type === "state",
  isAnswer: (text) => { const t = parseObject(text)?.type; return t === "state" || t === "error"; },
  tracks: (context, text) => parseObject(context)?.turn === parseObject(text)?.n,
  stillOwed: (context, pending) => context !== null && parseObject(context)?.turn === parseObject(pending.context)?.turn,
  // a move is identified by the turn it plays
  idOf: (text) => { const m = parseObject(text); return m?.type === "move" ? `move:${String(m.n)}` : null; },
};

export class CounterTable {
  readonly clock = new VirtualClock();
  readonly fake: FakeTransport;
  readonly server: NearbyServer;
  turn = 0;
  applied: number[] = [];
  readonly tokens = new Set<string>();
  readonly log: string[] = [];
  readonly gone: string[] = [];

  constructor(delay = 0.05, version = 1) {
    this.fake = new FakeTransport(this.clock, delay);
    this.server = new NearbyServer({
      hello: (peer, hello) => {
        const token = typeof hello.token === "string" ? hello.token : null;
        if (token !== null && !this.tokens.has(token)) {
          this.server.send(peer, JSON.stringify({ type: "error", code: "gone" }));
          this.server.endSoon(peer);
          return;
        }
        const mine = token ?? `t${this.tokens.size + 1}`;
        this.tokens.add(mine);
        this.server.admit(peer);
        this.server.send(peer, JSON.stringify({ type: "welcome", token: mine }));
        this.server.send(peer, this.state());
      },
      message: (_peer, msg) => {
        if (msg.type === "move" && msg.n === this.turn) {
          this.applied.push(this.turn);
          this.turn += 1;
          for (const p of this.server.peerIds()) if (this.server.isAdmitted(p)) this.server.send(p, this.state());
        }
      },
      gone: (peer) => this.gone.push(peer),
    }, { clock: this.clock, protocolVersion: version, log: (s, t) => this.log.push(`${s}: ${t}`),
         versionMismatchText: (v) => JSON.stringify({ type: "error", code: "version", theirs: v }) });
  }

  state(): string {
    return JSON.stringify({ type: "state", turn: this.turn });
  }

  async open(): Promise<void> {
    await this.server.start(this.fake, CODE);
  }

  /** A joiner's client; `token` makes it a resume. */
  client(opts: Partial<NearbyClientOptions> & { token?: string | null; store?: ResendStore } = {}): { c: NearbyClient; frames: string[] } {
    const frames: string[] = [];
    const store = opts.store ?? newResendStore();
    const token = opts.token ?? null;
    const c = new NearbyClient(this.fake, CODE, {
      clock: this.clock,
      log: (s, t) => this.log.push(`${s}: ${t}`),
      hello: () => ({ token }),
      resume: token !== null,
      isHelloAnswer: (text) => { const t = parseObject(text)?.type; return t === "state" || t === "error"; },
      isResumeRefusal: (text) => parseObject(text)?.type === "error",
      resend: { policy: counterPolicy, store },
      ...opts,
    });
    c.onmessage = (ev) => frames.push(ev.data as string);
    return { c, frames };
  }

  async settle(until: () => boolean = () => false, max = 200_000): Promise<void> {
    await this.clock.run(until, max);
  }
}

export const isOpen = (c: NearbyClient) => c.readyState === NearbyClient.OPEN;
export const isClosed = (c: NearbyClient) => c.readyState === NearbyClient.CLOSED;
