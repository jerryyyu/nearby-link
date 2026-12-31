// Time for the link's sessions, in seconds. Apps use the real timers; tests
// run the same code on a virtual clock that jumps to the next timer, so a
// whole session takes no wall time and its order is exact.

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, seconds: number): void;
}

export const realClock: Clock = {
  now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()) / 1000,
  setTimeout: (fn, seconds) => {
    globalThis.setTimeout(fn, seconds * 1000);
  },
};

export function sleep(clock: Clock, seconds: number): Promise<void> {
  return new Promise((resolve) => clock.setTimeout(resolve, seconds));
}

/**
 * Timers run in due order, ties in the order they were set. `run()` lets
 * pending promise continuations settle before each timer, the way an event
 * loop finishes ready work before it looks at the clock.
 */
export class VirtualClock implements Clock {
  private t = 0;
  private timers: { when: number; fn: () => void }[] = [];

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, seconds: number): void {
    this.timers.push({ when: this.t + seconds, fn });
  }

  /** Run timers until none are left or `done()` holds. */
  async run(done: () => boolean, maxTimers = 1_000_000): Promise<void> {
    for (let n = 0; n < maxTimers; n++) {
      await settle();
      if (done()) return;
      // a stable sort: timers due together stay in the order they were set
      this.timers.sort((a, b) => a.when - b.when);
      const timer = this.timers.shift();
      if (!timer) return;
      this.t = Math.max(this.t, timer.when);
      timer.fn();
    }
    throw new Error(`VirtualClock: more than ${maxTimers} timers`);
  }

  /** Run exactly `seconds` forward. */
  async advance(seconds: number): Promise<void> {
    const until = this.t + seconds;
    // a timer at the end, so the clock stops there instead of jumping past
    this.setTimeout(() => {}, seconds);
    await this.run(() => this.t >= until);
  }

  /** Jump forward `seconds` without running the timers that came due, as a
   *  frozen page sees time: they all fire at once on the next `run`. */
  freeze(seconds: number): void {
    this.t += seconds;
  }
}

/** Resolves after every promise continuation queued so far has run. */
function settle(): Promise<void> {
  const immediate = (globalThis as { setImmediate?: (fn: () => void) => void }).setImmediate;
  return new Promise((resolve) => (immediate ? immediate(() => resolve()) : globalThis.setTimeout(resolve, 0)));
}

/** A beat this much later than its second is the page's own pause. */
export const PAUSE_SECONDS = 2;
const BEAT_SECONDS = 1;

/**
 * The page's own pauses on one clock: a JS freeze, or a trip to the
 * background, in which its timers and events wait and then all come due at
 * once. While someone holds the watch, a beat runs every second; a beat (or
 * any poll) that comes more than PAUSE_SECONDS after the last shows that the
 * page was stopped in between. Each pause is told once, as [from, to] in
 * clock time, to the listeners, by whichever timer polls first; a timer that
 * makes a liveness or deadline decision polls before it decides, so time the
 * page itself was stopped is never counted against the other end.
 */
export class PauseWatch {
  private readonly users = new Set<symbol>();
  private gen = 0;
  private last = 0;
  private total = 0;
  private listeners = new Set<(from: number, to: number) => void>();
  private clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  /** Starts the beat for this user; the returned call stops it once every user has. */
  hold(): () => void {
    const user = Symbol("user");
    this.users.add(user);
    if (this.users.size === 1) {
      this.last = this.clock.now();
      this.beat(++this.gen);
    }
    return () => { this.users.delete(user); };
  }

  private beat(gen: number): void {
    this.clock.setTimeout(() => {
      if (gen !== this.gen || this.users.size === 0) return;
      this.poll();
      this.beat(gen);
    }, BEAT_SECONDS);
  }

  /** Tells the listeners of a pause that has just ended, if there was one. */
  poll(): void {
    if (this.users.size === 0) return;
    const now = this.clock.now();
    const from = this.last;
    this.last = now;
    if (now - from <= BEAT_SECONDS + PAUSE_SECONDS) return;
    this.total += now - from;
    for (const fn of [...this.listeners]) fn(from, now);
  }

  /** `fn(from, to)` on each pause; the returned call removes it. */
  on(fn: (from: number, to: number) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Seconds of pause told so far. */
  paused(): number {
    this.poll();
    return this.total;
  }

  /** `fn` once `seconds` of the page's awake time have passed: a pause in
   *  between is left out, so a deadline that came due inside a pause has
   *  only the awake time it had left before the pause. */
  after(fn: () => void, seconds: number): void {
    const start = this.clock.now();
    const mark = this.paused();
    const check = () => {
      const left = seconds - (this.clock.now() - start - (this.paused() - mark));
      // within a microsecond counts as due (a float clock can land a hair short)
      if (left > 1e-6) this.clock.setTimeout(check, left);
      else fn();
    };
    this.clock.setTimeout(check, seconds);
  }
}

const watches = new WeakMap<Clock, PauseWatch>();

/** The one pause watch of `clock`, so every session on the same page agrees
 *  on its pauses. */
export function pauseWatch(clock: Clock): PauseWatch {
  let w = watches.get(clock);
  if (!w) watches.set(clock, (w = new PauseWatch(clock)));
  return w;
}

/** Holds `watch` and hears its pauses; the returned call ends both. */
export function onPauses(watch: PauseWatch, fn: (from: number, to: number) => void): () => void {
  const release = watch.hold();
  const off = watch.on(fn);
  return () => {
    release();
    off();
  };
}
