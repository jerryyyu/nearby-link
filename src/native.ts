// The transport on the native plugin. The plugin runs one session at a
// time, a hosted session or a join, and reports it through `peer`,
// `message` and `state` events.
import { Capacitor } from "@capacitor/core";
import type { NearbyLinkPlugin, PluginListenerHandle } from "./definitions.js";
import { silentLogger, type Logger } from "./log.js";
import { NearbyLink } from "./plugin.js";
import { LINK_STATES, NearbyError, type HostLink, type JoinLink, type LinkState, type NearbyTransport } from "./transport.js";

type Listener = PluginListenerHandle;

const STATES: ReadonlySet<string> = new Set(LINK_STATES);
const asState = (s: string): LinkState => (STATES.has(s) ? (s as LinkState) : "failed");

/** Kept for compatibility: ownership now lives with the plugin object
 *  itself, so every transport on one plugin agrees on it whatever session
 *  it was given. `owner` still counts the operations started through it. */
export interface PluginSession {
  owner: number;
}

const deviceSession: PluginSession = { owner: 0 };

/** One host() or join() on a plugin: the listeners it registered (as each
 *  registration resolves), and how it is told that a newer operation took
 *  the plugin over. */
interface Operation {
  listeners: Listener[];
  /** Its listeners are gone: a registration that resolves later is
   *  removed at once. */
  released: boolean;
  /** Called once, by the operation that replaced it. */
  superseded: () => void;
}

/** Which operation owns each plugin. Every transport on one plugin shares
 *  this: each host() or join() takes the plugin over, and the operation it
 *  replaced is told so (a pending join rejects, a linked one closes on this
 *  side), hears no more events and can no longer stop the plugin, which
 *  would end the newer session's link without either end being told. */
const owners = new WeakMap<NearbyLinkPlugin, { current: Operation | null }>();

function ownerOf(p: NearbyLinkPlugin): { current: Operation | null } {
  let o = owners.get(p);
  if (!o) owners.set(p, (o = { current: null }));
  return o;
}

export interface NativeTransportOptions {
  /** Defaults to the registered `NearbyLink` plugin. */
  plugin?: NearbyLinkPlugin;
  /** Receives the session lines, and the native lines when the native
   *  config turns `debugLog` on. Retained per plugin, so pass a stable
   *  function rather than a fresh closure per call. */
  log?: Logger;
}

/** The debugLog listener of each plugin, shared by every native transport
 *  made on it: one native listener however often a transport is made, and
 *  each distinct logger hears each line once. The logger set persists across
 *  registration retries so callers registered before a failed attempt still
 *  hear lines once registration succeeds. */
interface DebugLogState {
  loggers: Set<Logger>;
  registered: boolean;
}
const debugLogStates = new WeakMap<NearbyLinkPlugin, DebugLogState>();

/** The native transport, or null outside a native app (or in one that does
 *  not register the plugin). */
export function nativeTransport(opts: NativeTransportOptions = {}): NearbyTransport | null {
  if (!opts.plugin && !(Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("NearbyLink"))) return null;
  const p = opts.plugin ?? NearbyLink;
  const log = opts.log ?? silentLogger;
  if (opts.log) {
    let state = debugLogStates.get(p);
    if (!state) {
      state = { loggers: new Set(), registered: false };
      debugLogStates.set(p, state);
    }
    state.loggers.add(opts.log);
    if (!state.registered) {
      state.registered = true;
      const current = state;
      try {
        void Promise.resolve(p.addListener("debugLog", (ev) => {
          for (const l of current.loggers) {
            try {
              l("native", ev.text);
            } catch {
              // a throwing logger must not silence the others
            }
          }
        })).catch(() => {
          current.registered = false;
        });
      } catch {
        current.registered = false;
      }
    }
  }
  return pluginTransport(p, deviceSession, log);
}

/** Opens the app's page in Settings, where Local Network is switched on. */
export function openNearbySettings(p: NearbyLinkPlugin = NearbyLink): void {
  void p.openSettings().catch(() => {});
}

const removeOne = (l: Listener) => {
  try {
    void Promise.resolve(l.remove()).catch(() => {});
  } catch {
    // a listener that cannot be removed is already gone
  }
};

const release = (op: Operation) => {
  op.released = true;
  for (const l of op.listeners.splice(0)) removeOne(l);
};

/** Registers `adds` for `op`, keeping each handle as it arrives. If one
 *  registration fails, the operation is released: the handles already kept
 *  are removed, and any that resolve later are removed as they arrive. */
async function register(op: Operation, adds: (() => Promise<Listener> | Listener)[]): Promise<void> {
  try {
    await Promise.all(adds.map((add) => Promise.resolve().then(add).then((l) => {
      if (op.released) removeOne(l);
      else op.listeners.push(l);
    })));
  } catch (e) {
    release(op);
    throw e instanceof NearbyError ? e : new NearbyError("failed", String(e));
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
  const plugin = ownerOf(p);
  /** Makes a new operation the plugin's. The one it replaced is told in a
   *  later microtask, once the caller has bound the new operation: its
   *  caller's close callback may start yet another operation, which must
   *  find this one complete. A callback that throws is contained, so it
   *  never strands the operation that replaced it. */
  const begin = (superseded: () => void): Operation => {
    session.owner += 1;
    const op: Operation = { listeners: [], released: false, superseded };
    const previous = plugin.current;
    plugin.current = op;
    if (previous) {
      void Promise.resolve().then(() => {
        try {
          previous.superseded();
        } catch (e) {
          log("native", `a replaced session's callback threw: ${String(e)}`);
        }
      });
    }
    return op;
  };
  /** The plugin's session ends with this operation, while it owns it. */
  const stopIfOwner = (op: Operation) => {
    if (plugin.current !== op) return;
    plugin.current = null;
    void p.stop().catch(() => {});
  };
  return {
    path(fn) {
      let gone = false;
      let listener: Listener | null = null;
      void Promise.resolve(p.addListener("path", (ev) => {
        log("native", `path ${ev.satisfied ? "satisfied" : "unsatisfied"}`);
        if (!gone) fn(ev.satisfied === true);
      })).then((l) => { if (gone) void l.remove(); else listener = l; }, () => {});
      return () => {
        gone = true;
        void listener?.remove();
      };
    },
    async host(code, handlers): Promise<HostLink> {
      let ended = false;
      // the plugin's host() settles once the listener is ready; a denied
      // permission, or a newer operation, ends the wait instead
      let refuse: ((e: NearbyError) => void) | null = null;
      const refused = new Promise<never>((_, no) => { refuse = no; });
      refused.catch(() => {});
      const op: Operation = begin(() => {
        if (ended) return;
        ended = true;
        release(op);
        refuse?.(new NearbyError("failed", "replaced"));
      });
      const live = () => plugin.current === op && !ended;
      const fail = (e: unknown): never => {
        if (!ended) {
          ended = true;
          release(op);
          stopIfOwner(op);
        }
        throw e instanceof NearbyError ? e : new NearbyError("failed", String(e));
      };
      await register(op, [
        () => p.addListener("peer", (ev) => {
          if (live()) handlers.peer(ev.peer, ev.state === "connected", typeof ev.device === "string" ? ev.device : undefined);
        }),
        () => p.addListener("message", (ev) => { if (live()) handlers.message(ev.peer, ev.text); }),
        () => p.addListener("refused", (ev) => {
          if (live()) handlers.refused?.(typeof ev.reason === "string" ? ev.reason.slice(0, 32) : "?");
        }),
        () => p.addListener("state", (ev) => {
          if (!live()) return;
          const state = asState(ev.state);
          handlers.state(state, ev.detail);
          if (state === "denied" || state === "wifiOff") refuse?.(new NearbyError(state, ev.detail));
        }),
      ]).catch(fail);
      // replaced while its listeners were being added: the newer operation
      // owns the plugin, so this one never starts
      if (!live()) fail(new NearbyError("failed", "replaced"));
      await Promise.race([p.host({ code }), refused]).catch(fail);
      refuse = null;
      if (!live()) fail(new NearbyError("failed", "replaced"));
      return {
        send: (peer, text) => {
          if (!live()) return;
          void p.send({ peer, text }).catch((e: unknown) => {
            log("native", `send to ${peer} failed: ${String(e)}`);
            if (live()) handlers.sendFailed?.(peer, String(e));
          });
        },
        close: (peer) => { if (live()) void p.close({ peer }).catch(() => {}); },
        stop: () => {
          if (ended) return;
          ended = true;
          release(op);
          stopIfOwner(op);
        },
      };
    },
    async join(code, handlers): Promise<JoinLink> {
      const signal = handlers.signal;
      // the plugin's join() returns at once; the link is up when the host
      // peer connects, and a terminal state ends the attempt
      let open = false;
      let done = false;
      let peerToPeer = false;
      let settle: { ok: () => void; fail: (e: NearbyError) => void } | null = null;
      const linked = new Promise<void>((ok, no) => { settle = { ok, fail: no }; });
      // a terminal state can reject it before the plugin's join() returns
      linked.catch(() => {});
      /** Ends this join, once: its listeners, the plugin's session while
       *  this join still owns it (so the screen wake lock does not outlive
       *  it), and its caller: closed if linked, else a rejection. A join a
       *  newer operation replaced no longer owns the plugin, so it ends here
       *  only, leaving the newer one alone. */
      const end = (why: NearbyError) => {
        if (done) return;
        done = true;
        release(op);
        signal?.removeEventListener("abort", aborted);
        stopIfOwner(op);
        if (!open) return settle!.fail(why);
        try {
          handlers.closed();
        } catch (e) {
          // the app's close callback must not break the plugin's events or
          // the operation that replaced this one
          log("native", `closed callback threw: ${String(e)}`);
        }
      };
      const closed = () => end(new NearbyError("failed", "closed"));
      const aborted = () => end(new NearbyError("failed", "aborted"));
      const op: Operation = begin(() => end(new NearbyError("failed", "replaced")));
      const live = () => plugin.current === op && !done;
      const fail = (e: unknown): never => {
        const err = e instanceof NearbyError ? e : new NearbyError("failed", String(e));
        end(err);
        throw err;
      };
      if (signal?.aborted) fail(new NearbyError("failed", "aborted"));
      signal?.addEventListener("abort", aborted);
      await register(op, [
        () => p.addListener("peer", (ev) => {
          if (!live()) return;
          if (ev.state === "connected" && !open) {
            open = true;
            peerToPeer = ev.via === "p2p";
            log("native", `link up via ${ev.via ?? "?"}`);
            settle!.ok();
          } else if (ev.state === "disconnected") closed();
        }),
        () => p.addListener("message", (ev) => { if (live() && open) handlers.message(ev.text); }),
        () => p.addListener("state", (ev) => {
          if (!live()) return;
          const state = asState(ev.state);
          handlers.state(state, ev.detail);
          if (!open && state !== "ready" && state !== "waiting") end(new NearbyError(state, ev.detail));
        }),
      ]).catch(fail);
      // replaced or aborted while its listeners were being added: it has
      // already rejected, and the newer operation owns the plugin
      if (done) await linked;
      const resume = handlers.resume === true;
      log("native", `join attempt (${resume ? "resume" : "first look"})`);
      // checked after the app's logger runs, immediately before the plugin
      // call: a replacement or an abort in either place must not start it
      if (done) await linked;
      if (!live()) fail(new NearbyError("failed", "replaced"));
      await p.join({ code, resume }).catch(fail);
      await linked;
      return {
        peerToPeer,
        send: (text) => {
          if (!live()) return;
          void p.send({ peer: "host", text }).catch((e: unknown) => {
            log("native", `send failed: ${String(e)}`);
            if (!done) closed();
          });
        },
        close: () => closed(),
      };
    },
  };
}
