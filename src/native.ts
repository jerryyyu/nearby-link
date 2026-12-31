// The transport on the native plugin. The plugin runs one session at a
// time, a hosted session or a join, and reports it through `peer`,
// `message` and `state` events.
import { Capacitor } from "@capacitor/core";
import type { NearbyLinkPlugin, PluginListenerHandle } from "./definitions.js";
import { silentLogger, type Logger } from "./log.js";
import { NearbyLink } from "./plugin.js";
import { LINK_STATES, NearbyError, type HostLink, type JoinLink, type LinkState, type NearbyTransport } from "./transport.js";

const asState = (s: string): LinkState => LINK_STATES.find((state) => state === s) ?? "failed";

const asError = (e: unknown): NearbyError => (e instanceof NearbyError ? e : new NearbyError("failed", String(e)));

/** Kept for compatibility: ownership now lives with the plugin object
 *  itself, so every transport on one plugin agrees on it whatever session
 *  it was given. `owner` still counts the operations started through it. */
export interface PluginSession {
  owner: number;
}

const deviceSession: PluginSession = { owner: 0 };

/** What every transport on one plugin shares. */
interface PluginState {
  /** The operation that owns the plugin. */
  current: Operation | null;
  /** Who hears the native debug lines: one native listener however often a
   *  transport is made, and each distinct logger hears each line once. Kept
   *  when a registration fails, for the next attempt. */
  readonly loggers: Set<Logger>;
  listening: boolean;
}

const states = new WeakMap<NearbyLinkPlugin, PluginState>();

function stateOf(p: NearbyLinkPlugin): PluginState {
  const state = states.get(p) ?? { current: null, loggers: new Set(), listening: false };
  states.set(p, state);
  return state;
}

export interface NativeTransportOptions {
  /** Defaults to the registered `NearbyLink` plugin. */
  plugin?: NearbyLinkPlugin;
  /** Receives the session lines, and the native lines when the native
   *  config turns `debugLog` on. Retained per plugin, so pass a stable
   *  function rather than a fresh closure per call. */
  log?: Logger;
}

/** Runs a call whose failure changes nothing for the caller. */
async function quietly(call: () => Promise<void> | void): Promise<void> {
  try {
    await call();
  } catch {
    // stopping, closing or removing what is already gone
  }
}

async function hearDebugLog(p: NearbyLinkPlugin, log: Logger): Promise<void> {
  const state = stateOf(p);
  state.loggers.add(log);
  if (state.listening) return;
  state.listening = true;
  try {
    await p.addListener("debugLog", (ev) => {
      // a throwing logger must not silence the others
      for (const l of state.loggers) void quietly(() => l("native", ev.text));
    });
  } catch {
    state.listening = false;
  }
}

/** The native transport, or null outside a native app (or in one that does
 *  not register the plugin). */
export function nativeTransport(opts: NativeTransportOptions = {}): NearbyTransport | null {
  if (!opts.plugin && !(Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("NearbyLink"))) return null;
  const p = opts.plugin ?? NearbyLink;
  if (opts.log) void hearDebugLog(p, opts.log);
  return pluginTransport(p, deviceSession, opts.log);
}

/** Opens the app's page in Settings, where Local Network is switched on. */
export function openNearbySettings(p: NearbyLinkPlugin = NearbyLink): void {
  void quietly(() => p.openSettings());
}

/** One host() or join() on a plugin. A new one takes the plugin over; the
 *  one it replaced hears no more events and can no longer stop the plugin,
 *  which would end the newer session's link without either end being told. */
class Operation {
  phase: "starting" | "up" | "ended" = "starting";
  /** Resolves when the operation is up; rejects if it ends before that. */
  readonly settled: Promise<void>;
  private resolve: () => void = () => {};
  private reject: (why: NearbyError) => void = () => {};
  private readonly listeners: PluginListenerHandle[] = [];
  private readonly p: NearbyLinkPlugin;
  private readonly plugin: PluginState;
  private readonly onEnd: (was: "starting" | "up") => void;

  /** `onEnd` is called once, however the operation ends. */
  constructor(p: NearbyLinkPlugin, onEnd: (was: "starting" | "up") => void) {
    this.p = p;
    this.plugin = stateOf(p);
    this.onEnd = onEnd;
    this.settled = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // it can reject while the plugin's own call is still being awaited
    this.settled.catch(() => {});
    const previous = this.plugin.current;
    this.plugin.current = this;
    // told in a later microtask, once the caller has bound this operation:
    // the previous one's close callback may start yet another operation,
    // which must find this one complete
    queueMicrotask(() => previous?.end(new NearbyError("failed", "replaced")));
  }

  /** It owns the plugin: it has neither ended nor been replaced. */
  get live(): boolean {
    return this.plugin.current === this;
  }

  /** One step of starting. Rejects when the step fails, or when the operation
   *  has ended or been replaced, before or during it, without coming up. */
  async step(work: () => Promise<unknown>): Promise<void> {
    try {
      if (this.live) await work();
    } catch (e) {
      const error = asError(e);
      this.end(error);
      throw error;
    }
    if (!this.live) await this.settled;
  }

  /** Keeps a listener until the operation ends; one whose registration
   *  resolves after that is removed at once. */
  async listen(register: () => Promise<PluginListenerHandle> | PluginListenerHandle): Promise<void> {
    const listener = await register();
    if (this.phase === "ended") void quietly(() => listener.remove());
    else this.listeners.push(listener);
  }

  up(): void {
    if (!this.live) return;
    this.phase = "up";
    this.resolve();
  }

  /** Ends the operation, once: its listeners, and the plugin's session (with
   *  its screen wake lock) while it still owns it. */
  end(why: NearbyError): void {
    const was = this.phase;
    if (was === "ended") return;
    this.phase = "ended";
    for (const listener of this.listeners) void quietly(() => listener.remove());
    if (this.live) {
      this.plugin.current = null;
      void quietly(() => this.p.stop());
    }
    this.reject(why);
    this.onEnd(was);
  }
}

/** The transport on `p`. Exposed for tests and for apps that simulate
 *  several devices; every transport on one plugin shares its ownership.
 *
 *  Each host() or join() is its own operation: its listeners, its handle's
 *  stop and close, and its late send failures act on that operation alone,
 *  and only while it still owns the plugin. A newer operation, through this
 *  transport or another on the same plugin, supersedes it exactly once: a
 *  join not yet linked rejects, a linked join reports closed (on this side
 *  only: the plugin is not stopped), and a host still starting rejects. */
export function pluginTransport(p: NearbyLinkPlugin, session: PluginSession, log: Logger = silentLogger): NearbyTransport {
  return {
    path(fn) {
      let gone = false;
      const listener = Promise.resolve(p.addListener("path", (ev) => {
        log("native", `path ${ev.satisfied ? "satisfied" : "unsatisfied"}`);
        if (!gone) fn(ev.satisfied);
      }));
      listener.catch(() => {});
      return () => {
        gone = true;
        void quietly(async () => (await listener).remove());
      };
    },

    async host(code, handlers): Promise<HostLink> {
      session.owner += 1;
      const op = new Operation(p, () => {});
      await op.step(() => Promise.all([
        op.listen(() => p.addListener("peer", (ev) => { if (op.live) handlers.peer(ev.peer, ev.state === "connected", ev.device); })),
        op.listen(() => p.addListener("message", (ev) => { if (op.live) handlers.message(ev.peer, ev.text); })),
        op.listen(() => p.addListener("refused", (ev) => { if (op.live) handlers.refused?.(ev.reason?.slice(0, 32) ?? "?"); })),
        op.listen(() => p.addListener("state", (ev) => {
          if (!op.live) return;
          const state = asState(ev.state);
          handlers.state(state, ev.detail);
          // the plugin's host() can stay pending on a denied permission
          if (op.phase === "starting" && (state === "denied" || state === "wifiOff")) op.end(new NearbyError(state, ev.detail));
        })),
      ]));
      await op.step(async () => {
        await Promise.race([p.host({ code }), op.settled]);
        op.up();
      });
      return {
        send: (peer, text) => {
          if (!op.live) return;
          void p.send({ peer, text }).catch((e: unknown) => {
            log("native", `send to ${peer} failed: ${String(e)}`);
            if (op.live) handlers.sendFailed?.(peer, String(e));
          });
        },
        close: (peer) => { if (op.live) void quietly(() => p.close({ peer })); },
        stop: () => op.end(new NearbyError("failed", "stopped")),
      };
    },

    async join(code, handlers): Promise<JoinLink> {
      const { signal, resume = false } = handlers;
      let peerToPeer = false;
      const closed = () => op.end(new NearbyError("failed", "closed"));
      const aborted = () => op.end(new NearbyError("failed", "aborted"));
      session.owner += 1;
      const op = new Operation(p, (was) => {
        signal?.removeEventListener("abort", aborted);
        if (was !== "up") return;
        try {
          handlers.closed();
        } catch (e) {
          // the app's close callback must not break the plugin's events or
          // the operation that replaced this one
          log("native", `closed callback threw: ${String(e)}`);
        }
      });
      signal?.addEventListener("abort", aborted);
      if (signal?.aborted) aborted();
      await op.step(() => Promise.all([
        op.listen(() => p.addListener("peer", (ev) => {
          if (!op.live) return;
          if (ev.state === "disconnected") closed();
          else if (ev.state === "connected" && op.phase === "starting") {
            peerToPeer = ev.via === "p2p";
            log("native", `link up via ${ev.via ?? "?"}`);
            op.up();
          }
        })),
        op.listen(() => p.addListener("message", (ev) => { if (op.live && op.phase === "up") handlers.message(ev.text); })),
        op.listen(() => p.addListener("state", (ev) => {
          if (!op.live) return;
          const state = asState(ev.state);
          handlers.state(state, ev.detail);
          if (op.phase === "starting" && state !== "ready" && state !== "waiting") op.end(new NearbyError(state, ev.detail));
        })),
      ]));
      await op.step(async () => {
        log("native", `join attempt (${resume ? "resume" : "first look"})`);
        // the app's logger may have aborted or replaced this join
        if (op.live) await p.join({ code, resume });
      });
      await op.settled;
      return {
        peerToPeer,
        send: (text) => {
          if (!op.live) return;
          void p.send({ peer: "host", text }).catch((e: unknown) => {
            log("native", `send failed: ${String(e)}`);
            closed();
          });
        },
        close: closed,
      };
    },
  };
}
