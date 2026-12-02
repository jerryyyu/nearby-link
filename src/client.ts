// The joiner's session over a nearby link, shaped like a WebSocket
// (readyState, onopen, onmessage, onclose, send, close), so an app's client
// code written for a socket runs over it unchanged. On top of the transport
// it keeps the link honest: it pings the host, treats a silent host or an
// unanswered ping as a stuck link and closes (the app then makes a new
// client, a resume), keeps a peer-to-peer radio awake while the app marks
// the session active, and on a resume can send once more the message the
// last link may have lost (ResendPolicy).
import { type Clock, type PauseWatch, pauseWatch, realClock } from "./clock.js";
import { frameType, silentLogger, spread, type Logger } from "./log.js";
import { KEEPALIVE_TEXT, PING_TEXT, PONG_TEXT, helloText, limitsWith, utf8Bytes, type Json, type Limits } from "./protocol.js";
import type { JoinLink, LinkState, NearbyTransport } from "./transport.js";

type Handler<E> = ((ev: E) => void) | null;

/** When each clock's clients last gave up on a stuck link, so a run of them
 *  never makes new links faster than Limits.stuckSpacingSeconds. */
const lastStuck = new WeakMap<Clock, number>();

/** The state detail when the host refused a resume (isResumeRefusal). */
export const RESUME_REFUSED = "resume_refused";

/** A message the host has not answered. */
export interface PendingMessage {
  text: string;
  /** The policy's kind: one pending message per kind. */
  kind: string;
  /** The context frame the app had when it sent the message: the decision
   *  it answers. */
  context: string;
  /** Already sent again on a later link: never a third time. */
  resent: boolean;
}

/** Pending messages by kind, in the order sent. Keep one store per logical
 *  session (for instance per resume token) and hand the same store to every
 *  client that resumes it. */
export type ResendStore = Map<string, PendingMessage>;

export function newResendStore(): ResendStore {
  return new Map();
}

/**
 * Which messages may be sent again after a link is rebuilt, and when.
 *
 * The guarantee is at-most-once retransmission, not exactly-once effects:
 * the client sends a tracked message again at most once, and only when the
 * host's answer to the resume (its latest context frame) says the message
 * is still owed. Whether that is true is the policy's judgment of a
 * snapshot; a host that applies messages asynchronously, or answers before
 * it has applied what it received, can show a message as owed that it is
 * about to apply. For any action that must not apply twice, give each
 * message an application request id and have the host drop ids it has
 * already applied; for an idempotent one (a move for a numbered turn, say)
 * the snapshot is enough.
 *
 * - `kindOf` names a tracked message's kind (or null: never resent); one
 *   message per kind is pending at a time, the latest;
 * - `isContext` picks the host frames that show what the app is being asked
 *   (a state snapshot, say): the latest one is what an outgoing message
 *   answers;
 * - `tracks` says whether a context frame names the decision a message
 *   answers (default: always);
 * - `stillOwed` says whether a context frame still asks for the pending
 *   message, so sending it again applies it once. It gets the latest
 *   context frame that came with the host's answer to the resume, or null
 *   when there was none (the host answered with an error, say);
 * - `isAnswer` picks the host frames that settle pending messages (default:
 *   isContext);
 * - `idOf` names a message's identity (its request id). When given, a
 *   message the app sends with the id of one the client has just sent again
 *   (the app's own retry) is not sent a second time, until the host's
 *   answer settles it. Without it nothing the app sends is dropped, so two
 *   identical texts are two messages.
 */
export interface ResendPolicy {
  kindOf(text: string): string | null;
  isContext(text: string): boolean;
  tracks?(context: string, text: string, kind: string): boolean;
  stillOwed(context: string | null, pending: PendingMessage): boolean;
  isAnswer?(text: string): boolean;
  idOf?(text: string): string | null;
}

/** Host frames a resume holds while it waits for the host's answer; past
 *  this the attempt ends, for a fresh one. */
export const EARLY_FRAMES_MAX = 256;

export interface NearbyClientOptions {
  clock?: Clock;
  log?: Logger;
  limits?: Partial<Limits>;
  /** The hello's `nearby_v`. Must equal the host's. */
  protocolVersion?: number;
  /** The hello's application fields, called once the link is up. Null or
   *  absent: the client sends no hello and opens at once; the app sends
   *  its own first frame (see helloText). */
  hello?: () => Json | null;
  /** This client replaces a link the app had: the native side looks in
   *  short cycles, and (unless `awaitAnswer` is false) the client opens
   *  only once the host has answered the hello, so the app never sends on a
   *  link the host has not yet bound. */
  resume?: boolean;
  /** Open only once the host answers the hello. Defaults to `resume`. */
  awaitAnswer?: boolean;
  /** Which host frame answers the hello (default: any frame that is not
   *  the link's own upkeep). */
  isHelloAnswer?: (text: string) => boolean;
  /** Which answer is a refusal of the resume: the client reports
   *  state("failed", RESUME_REFUSED) and closes, rather than letting the app
   *  retry a resume that cannot succeed. */
  isResumeRefusal?: (text: string) => boolean;
  /** The app's outbound filter: the text to send for `data`, or null to
   *  send nothing. Frames over Limits.frameBytes are never sent. */
  outbound?: (data: string) => string | null;
  /** Messages to send again after a resume. */
  resend?: { policy: ResendPolicy; store: ResendStore };
  /** Run the peer-to-peer keepalive while the session is active (default true). */
  keepalive?: boolean;
  /** Link states from the transport (searching, denied, not found...). */
  onState?: (state: LinkState, detail?: string) => void;
}

export class NearbyClient {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = NearbyClient.CONNECTING;
  onopen: Handler<Event> = null;
  onmessage: Handler<MessageEvent> = null;
  onclose: Handler<CloseEvent> = null;
  onerror: Handler<Event> = null;

  private link: JoinLink | null = null;
  private readonly opts: NearbyClientOptions;
  private readonly limits: Limits;
  private readonly clock: Clock;
  private readonly log: Logger;
  /** Clock time of the host's latest frame, for the liveness check. */
  private heard = 0;
  /** Clock time of the ping still waiting for its pong, or null. */
  private pingSent: number | null = null;
  /** Clock time of the latest message sent, until the host's next frame. */
  private sentAt: number | null = null;
  /** The hello is out and the client opens once the host answers it. */
  private awaiting = false;
  /** The host's frames that came while awaiting, handed on after the open. */
  private early: string[] = [];
  private rtts: number[] = [];
  private answers: number[] = [];
  /** The app marked the session active (setActive). */
  private active = false;
  private keeping = false;
  private keepaliveOn: boolean;
  /** This page's own pauses (a JS freeze, the background): the host's
   *  silence and a pong's wait leave them out. */
  private pauses: PauseWatch;
  private offPauses: () => void = () => {};
  /** The ids (ResendPolicy.idOf) of the messages this link sent again after
   *  its resume: the app's own retry of one is not sent a second time. */
  private resentIds = new Set<string>();
  /** The latest context frame handed to the app. */
  private seen: string | null = null;
  /** Ends the transport's join when the client closes before (or after)
   *  its link is up. */
  private readonly abort = new AbortController();

  constructor(transport: NearbyTransport, code: string, opts: NearbyClientOptions = {}) {
    this.opts = opts;
    this.limits = limitsWith(opts.limits);
    this.clock = opts.clock ?? realClock;
    this.log = opts.log ?? silentLogger;
    this.keepaliveOn = opts.keepalive !== false;
    this.pauses = pauseWatch(this.clock);
    const release = this.pauses.hold();
    const off = this.pauses.on((from, to) => this.paused(from, to));
    this.offPauses = () => {
      release();
      off();
    };
    const started = this.clock.now();
    const resume = opts.resume === true;
    if (resume) {
      // a resume that has not reached the host by now is stuck (a stale
      // path after the network came back): this attempt ends, and the app
      // makes a fresh one
      this.pauses.after(() => {
        if (this.readyState === NearbyClient.CONNECTING && this.link === null) {
          this.say(`resume: no link after ${this.limits.linkSeconds} s; a fresh attempt`);
          this.finish();
        }
      }, this.limits.linkSeconds);
    }
    transport
      .join(code, {
        message: (text) => this.onFrame(text),
        closed: () => this.finish(),
        state: (state, detail) => { if (this.readyState !== NearbyClient.CLOSED) this.opts.onState?.(state, detail); },
        resume,
        signal: this.abort.signal,
      })
      .then(
        (link) => this.linked(link, started),
        () => this.finish(),
      );
  }

  /** The current link runs over peer-to-peer Wi-Fi. */
  get peerToPeer(): boolean {
    return this.link?.peerToPeer === true;
  }

  private say(text: string): void {
    this.log("client", text);
  }

  private linked(link: JoinLink, started: number): void {
    if (this.readyState !== NearbyClient.CONNECTING) {
      link.close();
      return;
    }
    this.link = link;
    this.heard = this.clock.now();
    const fields = this.opts.hello?.() ?? null;
    if (fields === null) {
      this.opened(link);
      return;
    }
    const text = helloText(this.opts.protocolVersion ?? 1, fields);
    if (utf8Bytes(text) > this.limits.frameBytes) {
      this.say("hello over the frame limit; not sent");
      this.close();
      return;
    }
    try {
      link.send(text);
    } catch {
      this.close();
      return;
    }
    const awaitAnswer = this.opts.awaitAnswer ?? this.opts.resume === true;
    this.say(`link up in ${Math.round((this.clock.now() - started) * 1000)} ms; hello sent${awaitAnswer ? ", awaiting the answer" : ""}`);
    if (!awaitAnswer) {
      this.opened(link);
      return;
    }
    this.awaiting = true;
    // the ping behind the hello says whether the link carries
    if (!this.sendPing(link)) return;
    this.awaitAnswer(link, this.clock.now());
  }

  private opened(link: JoinLink): void {
    this.readyState = NearbyClient.OPEN;
    this.say("open");
    this.ping(link);
    this.summarize(link);
    this.keepAwake(link);
    this.onopen?.({} as Event);
  }

  private onFrame(text: string): void {
    if (this.awaiting) {
      this.heard = this.clock.now();
      if (text === PONG_TEXT) this.pingSent = null;
      if (text === PONG_TEXT || text === KEEPALIVE_TEXT) return;
      if (this.early.length >= EARLY_FRAMES_MAX) {
        this.say(`awaiting: over ${EARLY_FRAMES_MAX} frames and no answer; a fresh attempt`);
        this.close();
        return;
      }
      this.early.push(text);
      this.say(`awaiting: in ${frameType(text)}`);
      if (this.opts.isHelloAnswer?.(text) ?? true) this.answered(text);
      return;
    }
    if (this.readyState !== NearbyClient.OPEN) return;
    const now = this.clock.now();
    this.heard = now;
    if (text === KEEPALIVE_TEXT) return;
    if (text === PONG_TEXT) {
      if (this.pingSent !== null) this.rtts.push(Math.round((now - this.pingSent) * 1000));
      this.pingSent = null;
      return;
    }
    this.noteAnswer(text);
    if (this.sentAt !== null) {
      this.answers.push(Math.round((now - this.sentAt) * 1000));
      this.sentAt = null;
    }
    this.noteSeen(text);
    this.onmessage?.({ data: text } as MessageEvent);
  }

  /** The hello is out on a link that is up, with a ping behind it. By
   *  resumeSeconds a link that has answered that ping carries (the hello is
   *  on TCP and still on its way): it is kept, pinged every pingSeconds,
   *  until the answer, a missed pong, or silentSeconds. One that has
   *  answered nothing gets resumeGraceSeconds more, then the attempt ends
   *  for a fresh one. */
  private awaitAnswer(link: JoinLink, since: number): void {
    const L = this.limits;
    const live = () => this.link === link && this.awaiting;
    const mark = this.pauses.paused();
    const carry = () => {
      if (!live()) return;
      if (this.clock.now() - since - (this.pauses.paused() - mark) >= L.silentSeconds - 1e-6) {
        this.say(`awaiting: no answer in ${L.silentSeconds} s; a fresh attempt`);
        this.close();
        return;
      }
      if (this.pingSent !== null) {
        this.say("awaiting: no answer and no pong; a fresh attempt");
        this.close();
        return;
      }
      if (!this.sendPing(link)) return;
      this.pauses.after(carry, L.pingSeconds);
    };
    this.pauses.after(() => {
      if (!live()) return;
      if (this.pingSent === null) {
        this.say(`awaiting: no answer in ${L.resumeSeconds} s, but the link carries; kept`);
        carry();
        return;
      }
      this.pauses.after(() => {
        if (!live()) return;
        if (this.pingSent === null) {
          carry();
          return;
        }
        this.say(`awaiting: no answer and no pong in ${L.resumeSeconds + L.resumeGraceSeconds} s; a fresh attempt`);
        this.close();
      }, L.resumeGraceSeconds);
    }, L.resumeSeconds);
  }

  /** The host answered the hello: the client is open, and the frames that
   *  came with the answer go to the app after its open, in order. */
  private answered(answer: string): void {
    const link = this.link!;
    if (this.opts.isResumeRefusal?.(answer)) {
      this.say("resume refused by the host");
      this.opts.onState?.("failed", RESUME_REFUSED);
      this.close();
      return;
    }
    this.awaiting = false;
    const early = this.early;
    this.early = [];
    for (const text of early) this.noteSeen(text);
    // the answer is the last of them: the latest context among them is what
    // the host showed with its answer
    let context: string | null = null;
    for (const text of early) if (this.isContext(text)) context = text;
    this.sendAgain(link, context);
    this.opened(link);
    for (const text of early) {
      if (this.readyState !== NearbyClient.OPEN) return;
      this.onmessage?.({ data: text } as MessageEvent);
    }
  }

  private isContext(text: string): boolean {
    return this.opts.resend?.policy.isContext(text) ?? false;
  }

  /** A frame from the host settles each pending message it no longer shows
   *  owed. */
  private noteAnswer(text: string): void {
    const r = this.opts.resend;
    if (!r) return;
    const isAnswer = r.policy.isAnswer?.(text) ?? r.policy.isContext(text);
    if (!isAnswer) return;
    const context = r.policy.isContext(text) ? text : null;
    const owed = new Set<string>();
    for (const [kind, pending] of r.store) {
      if (r.policy.stillOwed(context, pending)) {
        const id = r.policy.idOf?.(pending.text) ?? null;
        if (id !== null) owed.add(id);
      } else r.store.delete(kind);
    }
    // a message sent again is settled: the same id later is a new message
    for (const id of this.resentIds) if (!owed.has(id)) this.resentIds.delete(id);
  }

  /** Just resumed: a message the last link sent and the host never answered
   *  goes once more, before the app hears anything, when the answer shows
   *  it was not applied. */
  private sendAgain(link: JoinLink, context: string | null): void {
    const r = this.opts.resend;
    if (!r) return;
    let sent = false;
    for (const [kind, pending] of [...r.store]) {
      if (pending.resent || !r.policy.stillOwed(context, pending)) {
        r.store.delete(kind);
        continue;
      }
      try {
        link.send(pending.text);
      } catch {
        return;
      }
      pending.resent = true;
      const id = r.policy.idOf?.(pending.text) ?? null;
      if (id !== null) this.resentIds.add(id);
      this.sentAt = this.clock.now();
      sent = true;
      this.say(`resume: the unanswered ${pending.kind} sent again`);
    }
    if (sent) this.probe(link);
  }

  private noteSeen(text: string): void {
    if (this.isContext(text)) this.seen = text;
  }

  /** A tracked message going out is pending until the host answers it,
   *  kept with the context it answers. One sent with no context that names
   *  its decision is not kept, so it is never sent again. */
  private noteSent(text: string): void {
    const r = this.opts.resend;
    if (!r) return;
    const kind = r.policy.kindOf(text);
    if (kind === null) return;
    // re-inserted, so the kinds stay in the order sent
    r.store.delete(kind);
    if (this.seen === null) return;
    if (r.policy.tracks && !r.policy.tracks(this.seen, text, kind)) return;
    r.store.set(kind, { text, kind, context: this.seen, resent: false });
  }

  /** Ping the host every pingSeconds, so it knows this device is still
   *  there; a host silent for silentSeconds is gone, and a ping unanswered
   *  for pongSeconds means this device's frames are not reaching it: either
   *  way the client closes, as a dropped link would, and the app makes a new
   *  one. */
  private ping(link: JoinLink): void {
    this.clock.setTimeout(() => {
      if (this.link !== link || this.readyState !== NearbyClient.OPEN) return;
      this.pauses.poll();
      if (this.clock.now() - this.heard >= this.limits.silentSeconds) this.stuck("the host is silent", link);
      else if (this.pingSent !== null && this.clock.now() - this.pingSent >= this.pongWindow(link)) this.stuck("no pong", link);
      else if (this.pingSent === null && !this.sendPing(link)) return;
      if (this.link === link && this.readyState === NearbyClient.OPEN) this.ping(link);
    }, this.limits.pingSeconds);
  }

  /** Mark the session active (a game or a call in progress) or idle. While
   *  active on a peer-to-peer link, a tiny keepalive frame goes out every
   *  keepaliveSeconds, which the host echoes, so the radio does not doze
   *  between messages and hold the next one. */
  setActive(on: boolean): void {
    this.active = on;
    if (on && this.link) this.keepAwake(this.link);
  }

  /** Turn the keepalive off or back on (to compare, or to save power). */
  setKeepalive(on: boolean): void {
    this.keepaliveOn = on;
    if (on && this.link) this.keepAwake(this.link);
  }

  private keepAwake(link: JoinLink): void {
    if (this.keeping || !link.peerToPeer || !this.active || !this.keepaliveOn || this.readyState !== NearbyClient.OPEN) return;
    this.keeping = true;
    this.say("keepalive running");
    const tick = () => {
      if (this.link !== link || this.readyState !== NearbyClient.OPEN || !this.active || !this.keepaliveOn) {
        this.keeping = false;
        this.say("keepalive stopped");
        return;
      }
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (!hidden) {
        try {
          link.send(KEEPALIVE_TEXT);
        } catch {
          this.keeping = false;
          this.close();
          return;
        }
      }
      this.clock.setTimeout(tick, this.limits.keepaliveSeconds);
    };
    this.clock.setTimeout(tick, this.limits.keepaliveSeconds);
  }

  /** Every summarySeconds while open: the spread of ping round trips and
   *  answer times, so a device log shows the spikes. */
  private summarize(link: JoinLink): void {
    this.clock.setTimeout(() => {
      if (this.link !== link || this.readyState !== NearbyClient.OPEN) return;
      this.say(`last ${this.limits.summarySeconds} s: ping ${spread(this.rtts)}; answer ${spread(this.answers)}`);
      this.rtts = [];
      this.answers = [];
      this.summarize(link);
    }, this.limits.summarySeconds);
  }

  private sendPing(link: JoinLink): boolean {
    try {
      link.send(PING_TEXT);
    } catch {
      this.close();
      return false;
    }
    this.pingSent = this.clock.now();
    return true;
  }

  /** Right after a message: a ping, whose pong must come back within the
   *  pong window, so a message that is not getting through turns into a
   *  new link within seconds. */
  private probe(link: JoinLink): void {
    if (this.pingSent === null && !this.sendPing(link)) return;
    const sent = this.pingSent;
    const window = this.pongWindow(link) - (sent === null ? 0 : this.clock.now() - sent);
    this.clock.setTimeout(() => {
      this.pauses.poll();
      if (this.link === link && this.readyState === NearbyClient.OPEN && this.pingSent === sent && sent !== null) {
        this.stuck("no pong after a message", link);
      }
    }, Math.max(0, window));
  }

  private pongWindow(link: JoinLink): number {
    return link.peerToPeer ? this.limits.pongSecondsPeerToPeer : this.limits.pongSeconds;
  }

  /** The link is stuck: the client closes so the app makes a new one, but
   *  never sooner than stuckSpacingSeconds after the last; meanwhile an
   *  answer that arrives (a pong, any frame) keeps this link. */
  private stuck(why: string, link: JoinLink): void {
    const now = this.clock.now();
    const wait = (lastStuck.get(this.clock) ?? -Infinity) + this.limits.stuckSpacingSeconds - now;
    if (wait > 0) {
      this.say(`slow: ${why}; giving it ${wait.toFixed(1)} s more`);
      const heard = this.heard;
      const ping = this.pingSent;
      this.clock.setTimeout(() => {
        if (this.link !== link || this.readyState !== NearbyClient.OPEN) return;
        this.pauses.poll();
        if (ping !== null ? this.pingSent !== ping : this.heard !== heard) return;
        this.stuck(why, link);
      }, wait);
      return;
    }
    lastStuck.set(this.clock, now);
    this.say(`STUCK: ${why}; closing for a new link`);
    this.close();
  }

  send(data: string): void {
    if (this.readyState !== NearbyClient.OPEN || !this.link) return;
    const text = this.opts.outbound ? this.opts.outbound(data) : data;
    if (text === null || utf8Bytes(text) > this.limits.frameBytes) {
      this.say("out: refused by the outbound filter or the frame limit");
      return;
    }
    // a further hello (after a first look, say) is the app's to send; the
    // link's upkeep is not
    if (text === PING_TEXT || text === PONG_TEXT || text === KEEPALIVE_TEXT) {
      this.say("out: the link's own frames are not the app's to send");
      return;
    }
    const link = this.link;
    const id = this.resentIds.size ? this.opts.resend?.policy.idOf?.(text) ?? null : null;
    if (id !== null && this.resentIds.has(id)) {
      this.say(`out ${frameType(text)}: already sent again on this link`);
      return;
    }
    this.noteSent(text);
    try {
      link.send(text);
    } catch {
      this.close();
      return;
    }
    this.say(`out ${frameType(text)}`);
    this.sentAt = this.clock.now();
    this.probe(link);
  }

  close(): void {
    if (this.readyState >= NearbyClient.CLOSING) return;
    this.link?.close();
    this.finish();
  }

  /** This page was stopped from `from` to `to`: the host's frames and the
   *  pong it sent meanwhile are still on their way in, so neither the
   *  silence nor the pong's wait counts that time. */
  private paused(from: number, to: number): void {
    if (this.readyState === NearbyClient.CLOSED) return;
    this.say(`this page was paused ${(to - from).toFixed(1)} s; the link is kept`);
    this.heard = Math.max(this.heard, to);
    if (this.pingSent !== null) this.pingSent = Math.max(this.pingSent, to);
  }

  private finish(): void {
    if (this.readyState === NearbyClient.CLOSED) return;
    this.readyState = NearbyClient.CLOSED;
    this.offPauses();
    this.awaiting = false;
    this.early = [];
    this.link = null;
    // a join still looking stops now, with its wake lock
    this.abort.abort();
    this.onclose?.({} as CloseEvent);
  }
}
