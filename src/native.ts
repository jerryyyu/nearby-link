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

/** Which operation owns a plugin. Every transport on one plugin shares one:
 *  each host() or join() takes the plugin over, and an operation it
 *  replaced hears no more events and can no longer stop the plugin, which
 *  would end the newer session's link without either end being told. */
export interface PluginSession {
  owner: number;
}

const deviceSession: PluginSession = { owner: 0 };

export interface NativeTransportOptions {
  /** Defaults to the registered `NearbyLink` plugin. */
  plugin?: NearbyLinkPlugin;
  /** Receives the session lines, and the native lines when the native
   *  config turns `debugLog` on. */
  log?: Logger;
}

/** The debugLog listener of each plugin, shared by every native transport
 *  made on it: one native listener however often a transport is made, and
 *  each distinct logger hears each line once. */
const debugLoggers = new WeakMap<NearbyLinkPlugin, Set<Logger>>();

/** The native transport, or null outside a native app (or in one that does
 *  not register the plugin). */
export function nativeTransport(opts: NativeTransportOptions = {}): NearbyTransport | null {
  if (!opts.plugin && !(Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("NearbyLink"))) return null;
  const p = opts.plugin ?? NearbyLink;
  const log = opts.log ?? silentLogger;
  if (opts.log) {
    let loggers = debugLoggers.get(p);
    if (!loggers) {
      const set = (loggers = new Set());
      debugLoggers.set(p, set);
      void Promise.resolve(p.addListener("debugLog", (ev) => { for (const l of set) l("native", ev.text); })).catch(() => {});
    }
    loggers.add(opts.log);
  }
  return pluginTransport(p, deviceSession, log);
}

/** Opens the app's page in Settings, where Local Network is switched on. */
export function openNearbySettings(p: NearbyLinkPlugin = NearbyLink): void {
  void p.openSettings().catch(() => {});
}

const removeAll = (added: readonly Listener[]) => {
  for (const l of added) {
    try {
      void Promise.resolve(l.remove()).catch(() => {});
    } catch {
      // a listener that cannot be removed is already gone
    }
  }
};

/** The transport on `p`; every transport made on one plugin must share its
 *  `session`. Exposed for tests and for apps that simulate several devices.
 *
 *  Each host() or join() is its own operation: its listeners, its handle's
 *  stop and close, and its late send failures act on that operation alone,
 *  and only while it still owns the plugin. A handle an operation returned
 *  can therefore never end or deafen the operation that replaced it, on this
 *  transport or another. */
export function pluginTransport(p: NearbyLinkPlugin, session: PluginSession, log: Logger = silentLogger): NearbyTransport {
  /** Ends this transport's latest operation's listeners when a newer one
   *  starts (the operation's own cleanup, never another's). */
  let endPrevious: () => void = () => {};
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
      endPrevious();
      const me = ++session.owner;
      const live = () => me === session.owner;
      let added: Listener[] = [];
      let ended = false;
      const unlisten = () => {
        ended = true;
        removeAll(added);
        added = [];
      };
      endPrevious = unlisten;
      const stopMine = () => {
        if (live()) void p.stop().catch(() => {});
      };
      const fail = (e: unknown): never => {
        unlisten();
        stopMine();
        throw e instanceof NearbyError ? e : new NearbyError("failed", String(e));
      };
      // the plugin's host() settles once the listener is ready; a denied
      // permission leaves it waiting, so a denial ends the wait instead
      let refuse: ((e: NearbyError) => void) | null = null;
      const refused = new Promise<never>((_, no) => { refuse = no; });
      refused.catch(() => {});
      const mine = await Promise.all([
        p.addListener("peer", (ev) => {
          if (live() && !ended) handlers.peer(ev.peer, ev.state === "connected", typeof ev.device === "string" ? ev.device : undefined);
        }),
        p.addListener("message", (ev) => { if (live() && !ended) handlers.message(ev.peer, ev.text); }),
        p.addListener("refused", (ev) => {
          if (live() && !ended) handlers.refused?.(typeof ev.reason === "string" ? ev.reason.slice(0, 32) : "?");
        }),
        p.addListener("state", (ev) => {
          if (!live() || ended) return;
          const state = asState(ev.state);
          handlers.state(state, ev.detail);
          if (state === "denied" || state === "wifiOff") refuse?.(new NearbyError(state, ev.detail));
        }),
      ]);
      if (ended || !live()) {
        // replaced while its listeners were being added: the newer session
        // owns the plugin, so this one never starts
        removeAll(mine);
        throw new NearbyError("failed", "replaced");
      }
      added = mine;
      await Promise.race([p.host({ code }), refused]).catch(fail);
      refuse = null;
      return {
        send: (peer, text) => {
          if (!live() || ended) return;
          void p.send({ peer, text }).catch((e: unknown) => {
            log("native", `send to ${peer} failed: ${String(e)}`);
            if (live() && !ended) handlers.sendFailed?.(peer, String(e));
          });
        },
        close: (peer) => { if (live() && !ended) void p.close({ peer }).catch(() => {}); },
        stop: () => {
          if (ended) return;
          unlisten();
          stopMine();
        },
      };
    },
    async join(code, handlers): Promise<JoinLink> {
      endPrevious();
      const me = ++session.owner;
      const live = () => me === session.owner;
      const signal = handlers.signal;
      // the plugin's join() returns at once; the link is up when the host
      // peer connects, and a terminal state ends the attempt
      let open = false;
      let done = false;
      let peerToPeer = false;
      let added: Listener[] = [];
      const unlisten = () => {
        removeAll(added);
        added = [];
      };
      let settle: { ok: () => void; fail: (e: NearbyError) => void } | null = null;
      const linked = new Promise<void>((ok, no) => { settle = { ok, fail: no }; });
      // a terminal state can reject it before the plugin's join() returns
      linked.catch(() => {});
      /** Ends this join: its listeners, and the plugin's session while this
       *  join still owns it (whichever end closed the link, so the screen
       *  wake lock does not outlive the session); a join a newer one
       *  replaced leaves that one alone. */
      const end = (why: NearbyError) => {
        if (done) return;
        done = true;
        unlisten();
        signal?.removeEventListener("abort", aborted);
        if (live()) void p.stop().catch(() => {});
        if (open) handlers.closed();
        else settle!.fail(why);
      };
      const closed = () => end(new NearbyError("failed", "closed"));
      const aborted = () => end(new NearbyError("failed", "aborted"));
      endPrevious = () => {
        if (done) return;
        done = true;
        unlisten();
        signal?.removeEventListener("abort", aborted);
      };
      const fail = (e: unknown): never => {
        end(e instanceof NearbyError ? e : new NearbyError("failed", String(e)));
        throw e instanceof NearbyError ? e : new NearbyError("failed", String(e));
      };
      if (signal?.aborted) fail(new NearbyError("failed", "aborted"));
      signal?.addEventListener("abort", aborted);
      const mine = await Promise.all([
        p.addListener("peer", (ev) => {
          if (!live() || done) return;
          if (ev.state === "connected" && !open) {
            open = true;
            peerToPeer = ev.via === "p2p";
            log("native", `link up via ${ev.via ?? "?"}`);
            settle!.ok();
          } else if (ev.state === "disconnected") closed();
        }),
        p.addListener("message", (ev) => { if (live() && open && !done) handlers.message(ev.text); }),
        p.addListener("state", (ev) => {
          if (!live() || done) return;
          const state = asState(ev.state);
          handlers.state(state, ev.detail);
          if (!open && state !== "ready" && state !== "waiting") end(new NearbyError(state, ev.detail));
        }),
      ]);
      if (done || !live()) {
        // replaced or aborted while its listeners were being added: the
        // newer join owns the plugin, so this one never starts
        removeAll(mine);
        if (!done) {
          done = true;
          signal?.removeEventListener("abort", aborted);
        }
        throw new NearbyError("failed", signal?.aborted ? "aborted" : "replaced");
      }
      added = mine;
      log("native", `join attempt (${handlers.resume ? "resume" : "first look"})`);
      await p.join({ code, resume: handlers.resume === true }).catch(fail);
      await linked.catch((e: unknown) => {
        throw e instanceof NearbyError ? e : new NearbyError("failed", String(e));
      });
      return {
        peerToPeer,
        send: (text) => {
          if (!live() || done) return;
          void p.send({ peer: "host", text }).catch((e: unknown) => {
            log("native", `send failed: ${String(e)}`);
            closed();
          });
        },
        close: () => closed(),
      };
    },
  };
}
