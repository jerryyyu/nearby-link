// The joiner's session over a nearby link, shaped like a WebSocket
// (readyState, onopen, onmessage, onclose, send, close), so an app's client
// code written for a socket runs over it unchanged. On top of the transport
// it keeps the link honest: it pings the host, treats a silent host or an
// unanswered ping as a stuck link and closes (the app then makes a new
// client, a resume), keeps a peer-to-peer radio awake while the app marks
// the session active, and on a resume can send once more the message the
// last link may have lost (ResendPolicy).
import { type Clock, type PauseWatch, onPauses, pauseWatch, realClock } from "./clock.js";
import { frameType, silentLogger, spread, type Logger } from "./log.js";
import { KEEPALIVE_TEXT, PING_TEXT, PONG_TEXT, helloText, isUpkeep, limitsWith, utf8Bytes, type Json, type Limits } from "./protocol.js";
import { Resender, type ResendPolicy, type ResendStore } from "./resend.js";
import type { JoinLink, LinkState, NearbyTransport } from "./transport.js";

type Handler<E> = ((ev: E) => void) | null;

/** When each clock's clients last gave up on a stuck link, so a run of them
 *  never makes new links faster than Limits.stuckSpacingSeconds. */
const lastStuck = new WeakMap<Clock, number>();

/** The state detail when the host refused a resume (isResumeRefusal). */
export const RESUME_REFUSED = "resume_refused";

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

  /** Set once, when the transport's join resolves; null again when closed. */
  private link: JoinLink | null = null;
  private readonly opts: NearbyClientOptions;
  private readonly limits: Limits;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly resend: Resender;
  /** Clock time of the host's latest frame, for the liveness check. */
  private heard = 0;
  /** Clock time of the ping still waiting for its pong, or null. */
  private pingSent: number | null = null;
  /** Clock time of the latest message sent, until the host's next frame. */
  private sentAt: number | null = null;
  /** While the hello waits for the host's answer: the frames that came
   *  meanwhile, handed on after the open. Null at any other time. */
  private early: string[] | null = null;
  private rtts: number[] = [];
  private answers: number[] = [];
  /** The app marked the session active (setActive). */
  private active = false;
  private keeping = false;
  private keepaliveOn: boolean;
  /** This page's own pauses (a JS freeze, the background): the host's
   *  silence and a pong's wait leave them out. */
  private readonly pauses: PauseWatch;
  private readonly offPauses: () => void;
  /** Ends the transport's join when the client closes before (or after)
   *  its link is up. */
  private readonly abort = new AbortController();

  constructor(transport: NearbyTransport, code: string, opts: NearbyClientOptions = {}) {
    this.opts = opts;
    this.limits = limitsWith(opts.limits);
    this.clock = opts.clock ?? realClock;
    this.log = opts.log ?? silentLogger;
    this.resend = new Resender(opts.resend);
    this.keepaliveOn = opts.keepalive !== false;
    this.pauses = pauseWatch(this.clock);
    this.offPauses = onPauses(this.pauses, (from, to) => this.paused(from, to));
    const started = this.clock.now();
    const resume = opts.resume === true;
    if (resume) {
      // a resume that has not reached the host by now is stuck (a stale
      // path after the network came back): this attempt ends, and the app
      // makes a fresh one
      this.pauses.after(() => {
        if (this.readyState === NearbyClient.CONNECTING && this.link === null) {
          this.giveUp(`resume: no link after ${this.limits.linkSeconds} s; a fresh attempt`);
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

  private get isOpen(): boolean {
    return this.readyState === NearbyClient.OPEN;
  }

  private say(text: string): void {
    this.log("client", text);
  }

  private giveUp(why: string): void {
    this.say(why);
    this.close();
  }

  /** Sends one frame; a link that cannot take it is closed, and false. */
  private transmit(text: string): boolean {
    try {
      this.link?.send(text);
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  /** Pings the host; the ping's clock time, or null when the link is gone. */
  private sendPing(): number | null {
    if (!this.transmit(PING_TEXT)) return null;
    this.pingSent = this.clock.now();
    return this.pingSent;
  }

  private linked(link: JoinLink, started: number): void {
    if (this.readyState === NearbyClient.CLOSED) {
      link.close();
      return;
    }
    this.link = link;
    this.heard = this.clock.now();
    const fields = this.opts.hello?.() ?? null;
    if (fields === null) {
      this.opened();
      return;
    }
    const text = helloText(this.opts.protocolVersion ?? 1, fields);
    if (utf8Bytes(text) > this.limits.frameBytes) {
      this.giveUp("hello over the frame limit; not sent");
      return;
    }
    if (!this.transmit(text)) return;
    const awaitAnswer = this.opts.awaitAnswer ?? this.opts.resume === true;
    this.say(`link up in ${Math.round((this.clock.now() - started) * 1000)} ms; hello sent${awaitAnswer ? ", awaiting the answer" : ""}`);
    if (!awaitAnswer) {
      this.opened();
      return;
    }
    this.early = [];
    // the ping behind the hello says whether the link carries
    if (this.sendPing() !== null) this.awaitAnswer();
  }

  private opened(): void {
    // the app (or a failed resend) may have closed the client on the way here
    if (this.link === null) return;
    this.readyState = NearbyClient.OPEN;
    this.say("open");
    this.whileOpen(this.limits.pingSeconds, () => this.checkLink());
    this.whileOpen(this.limits.summarySeconds, () => this.summarize());
    this.keepAwake();
    this.onopen?.({} as Event);
  }

  /** Runs `tick` every `seconds` until the client closes. */
  private whileOpen(seconds: number, tick: () => void): void {
    this.clock.setTimeout(() => {
      if (!this.isOpen) return;
      tick();
      this.whileOpen(seconds, tick);
    }, seconds);
  }

  private onFrame(text: string): void {
    if (this.early === null && !this.isOpen) return;
    const now = this.clock.now();
    this.heard = now;
    if (text === KEEPALIVE_TEXT) return;
    if (text === PONG_TEXT) {
      if (this.isOpen && this.pingSent !== null) this.rtts.push(Math.round((now - this.pingSent) * 1000));
      this.pingSent = null;
      return;
    }
    if (this.early !== null) {
      this.onEarlyFrame(this.early, text);
      return;
    }
    this.resend.settle(text);
    if (this.sentAt !== null) {
      this.answers.push(Math.round((now - this.sentAt) * 1000));
      this.sentAt = null;
    }
    this.resend.see(text);
    this.onmessage?.({ data: text } as MessageEvent);
  }

  private onEarlyFrame(early: string[], text: string): void {
    if (early.length >= EARLY_FRAMES_MAX) {
      this.giveUp(`awaiting: over ${EARLY_FRAMES_MAX} frames and no answer; a fresh attempt`);
      return;
    }
    early.push(text);
    this.say(`awaiting: in ${frameType(text)}`);
    if (this.opts.isHelloAnswer?.(text) ?? true) this.answered(early, text);
  }

  /** The hello is out on a link that is up, with a ping behind it. By
   *  resumeSeconds a link that has answered that ping carries (the hello is
   *  on TCP and still on its way): it is kept, pinged every pingSeconds,
   *  until the answer, a missed pong, or silentSeconds. One that has
   *  answered nothing gets resumeGraceSeconds more, then the attempt ends
   *  for a fresh one. */
  private awaitAnswer(): void {
    const L = this.limits;
    const since = this.clock.now();
    const mark = this.pauses.paused();
    const later = (seconds: number, fn: () => void) => this.pauses.after(() => { if (this.early !== null) fn(); }, seconds);
    const carry = () => {
      const waited = this.clock.now() - since - (this.pauses.paused() - mark);
      if (waited >= L.silentSeconds - 1e-6) this.giveUp(`awaiting: no answer in ${L.silentSeconds} s; a fresh attempt`);
      else if (this.pingSent !== null) this.giveUp("awaiting: no answer and no pong; a fresh attempt");
      else if (this.sendPing() !== null) later(L.pingSeconds, carry);
    };
    later(L.resumeSeconds, () => {
      if (this.pingSent === null) {
        this.say(`awaiting: no answer in ${L.resumeSeconds} s, but the link carries; kept`);
        carry();
        return;
      }
      later(L.resumeGraceSeconds, () => {
        if (this.pingSent === null) carry();
        else this.giveUp(`awaiting: no answer and no pong in ${L.resumeSeconds + L.resumeGraceSeconds} s; a fresh attempt`);
      });
    });
  }

  /** The host answered the hello: the client is open, and the frames that
   *  came with the answer go to the app after its open, in order. */
  private answered(early: string[], answer: string): void {
    if (this.opts.isResumeRefusal?.(answer)) {
      this.say("resume refused by the host");
      this.opts.onState?.("failed", RESUME_REFUSED);
      this.close();
      return;
    }
    this.early = null;
    this.sendAgain(early);
    this.opened();
    for (const text of early) {
      if (!this.isOpen) return;
      this.onmessage?.({ data: text } as MessageEvent);
    }
  }

  /** Just resumed: a message the last link sent and the host never answered
   *  goes once more, before the app hears anything, when the frames that
   *  came with the answer show it was not applied. */
  private sendAgain(early: readonly string[]): void {
    let sent = false;
    for (const pending of this.resend.owedAfter(early)) {
      try {
        this.link?.send(pending.text);
      } catch {
        return;
      }
      this.resend.sentAgain(pending);
      this.sentAt = this.clock.now();
      sent = true;
      this.say(`resume: the unanswered ${pending.kind} sent again`);
    }
    if (sent) this.probe();
  }

  /** Every pingSeconds: ping the host, so it knows this device is still
   *  there; a host silent for silentSeconds is gone, and a ping unanswered
   *  for pongSeconds means this device's frames are not reaching it: either
   *  way the client closes, as a dropped link would, and the app makes a new
   *  one. */
  private checkLink(): void {
    this.pauses.poll();
    const now = this.clock.now();
    if (now - this.heard >= this.limits.silentSeconds) this.stuck("the host is silent");
    else if (this.pingSent === null) this.sendPing();
    else if (now - this.pingSent >= this.pongWindow()) this.stuck("no pong");
  }

  /** Mark the session active (a game or a call in progress) or idle. While
   *  active on a peer-to-peer link, a tiny keepalive frame goes out every
   *  keepaliveSeconds, which the host echoes, so the radio does not doze
   *  between messages and hold the next one. */
  setActive(on: boolean): void {
    this.active = on;
    this.keepAwake();
  }

  /** Turn the keepalive off or back on (to compare, or to save power). */
  setKeepalive(on: boolean): void {
    this.keepaliveOn = on;
    this.keepAwake();
  }

  private get wantsKeepalive(): boolean {
    return this.isOpen && this.peerToPeer && this.active && this.keepaliveOn;
  }

  private keepAwake(): void {
    if (this.keeping || !this.wantsKeepalive) return;
    this.keeping = true;
    this.say("keepalive running");
    const tick = () => {
      if (!this.wantsKeepalive) {
        this.keeping = false;
        this.say("keepalive stopped");
        return;
      }
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (!hidden) this.transmit(KEEPALIVE_TEXT);
      this.clock.setTimeout(tick, this.limits.keepaliveSeconds);
    };
    this.clock.setTimeout(tick, this.limits.keepaliveSeconds);
  }

  /** Every summarySeconds: the spread of ping round trips and answer times,
   *  so a device log shows the spikes. */
  private summarize(): void {
    this.say(`last ${this.limits.summarySeconds} s: ping ${spread(this.rtts)}; answer ${spread(this.answers)}`);
    this.rtts = [];
    this.answers = [];
  }

  /** Right after a message: a ping, whose pong must come back within the
   *  pong window, so a message that is not getting through turns into a
   *  new link within seconds. */
  private probe(): void {
    const ping = this.pingSent ?? this.sendPing();
    if (ping === null) return;
    this.clock.setTimeout(() => {
      this.pauses.poll();
      if (this.isOpen && this.pingSent === ping) this.stuck("no pong after a message");
    }, Math.max(0, this.pongWindow() - (this.clock.now() - ping)));
  }

  private pongWindow(): number {
    return this.peerToPeer ? this.limits.pongSecondsPeerToPeer : this.limits.pongSeconds;
  }

  /** The link is stuck: the client closes so the app makes a new one, but
   *  never sooner than stuckSpacingSeconds after the last; meanwhile an
   *  answer that arrives (a pong, any frame) keeps this link. */
  private stuck(why: string): void {
    const now = this.clock.now();
    const wait = (lastStuck.get(this.clock) ?? -Infinity) + this.limits.stuckSpacingSeconds - now;
    if (wait <= 0) {
      lastStuck.set(this.clock, now);
      this.giveUp(`STUCK: ${why}; closing for a new link`);
      return;
    }
    this.say(`slow: ${why}; giving it ${wait.toFixed(1)} s more`);
    const { heard, pingSent } = this;
    this.clock.setTimeout(() => {
      if (!this.isOpen) return;
      this.pauses.poll();
      const answered = pingSent === null ? this.heard !== heard : this.pingSent !== pingSent;
      if (!answered) this.stuck(why);
    }, wait);
  }

  send(data: string): void {
    if (!this.isOpen) return;
    const text = this.opts.outbound ? this.opts.outbound(data) : data;
    if (text === null || utf8Bytes(text) > this.limits.frameBytes) {
      this.say("out: refused by the outbound filter or the frame limit");
      return;
    }
    // a further hello (after a first look, say) is the app's to send; the
    // link's upkeep is not
    if (isUpkeep(text)) {
      this.say("out: the link's own frames are not the app's to send");
      return;
    }
    if (this.resend.isRetry(text)) {
      this.say(`out ${frameType(text)}: already sent again on this link`);
      return;
    }
    this.resend.track(text);
    if (!this.transmit(text)) return;
    this.say(`out ${frameType(text)}`);
    this.sentAt = this.clock.now();
    this.probe();
  }

  close(): void {
    this.link?.close();
    this.finish();
  }

  /** This page was stopped from `from` to `to`: the host's frames and the
   *  pong it sent meanwhile are still on their way in, so neither the
   *  silence nor the pong's wait counts that time. */
  private paused(from: number, to: number): void {
    this.say(`this page was paused ${(to - from).toFixed(1)} s; the link is kept`);
    this.heard = Math.max(this.heard, to);
    if (this.pingSent !== null) this.pingSent = Math.max(this.pingSent, to);
  }

  private finish(): void {
    if (this.readyState === NearbyClient.CLOSED) return;
    this.readyState = NearbyClient.CLOSED;
    this.offPauses();
    this.early = null;
    this.link = null;
    // a join still looking stops now, with its wake lock
    this.abort.abort();
    this.onclose?.({} as CloseEvent);
  }
}
