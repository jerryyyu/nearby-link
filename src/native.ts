// The transport on the native plugin. The plugin runs one session at a
// time, a hosted session or a join, and reports it through `peer`,
// `message` and `state` events.
import { Capacitor } from "@capacitor/core";
import type { NearbyLinkPlugin, PluginListenerHandle } from "./definitions";
import { silentLogger, type Logger } from "./log";
import { NearbyLink } from "./plugin";
import { LINK_STATES, NearbyError, type HostLink, type JoinLink, type LinkState, type NearbyTransport } from "./transport";

type Listener = PluginListenerHandle;

const STATES: ReadonlySet<string> = new Set(LINK_STATES);
const asState = (s: string): LinkState => (STATES.has(s) ? (s as LinkState) : "failed");

/** Which transport object owns a plugin. Every transport on one plugin
 *  shares one: each host() or join() takes the plugin over, and a session
 *  it replaced hears no more events and can no longer stop the plugin,
 *  which would end the newer session's link without either end being told. */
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

/** The native transport, or null outside a native app (or in one that does
 *  not register the plugin). */
export function nativeTransport(opts: NativeTransportOptions = {}): NearbyTransport | null {
  if (!opts.plugin && !(Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("NearbyLink"))) return null;
  const p = opts.plugin ?? NearbyLink;
  const log = opts.log ?? silentLogger;
  if (opts.log) void Promise.resolve(p.addListener("debugLog", (ev) => log("native", ev.text))).catch(() => {});
  return pluginTransport(p, deviceSession, log);
}

/** Opens the app's page in Settings, where Local Network is switched on. */
export function openNearbySettings(p: NearbyLinkPlugin = NearbyLink): void {
  void p.openSettings().catch(() => {});
}

/** The transport on `p`; every transport made on one plugin must share its
 *  `session`. Exposed for tests and for apps that simulate several devices. */
export function pluginTransport(p: NearbyLinkPlugin, session: PluginSession, log: Logger = silentLogger): NearbyTransport {
  let listeners: Listener[] = [];
  let mine = 0;
  const current = () => mine === session.owner;
  const unlisten = () => {
    for (const l of listeners) void l.remove();
    listeners = [];
  };
  /** Stops the plugin only while this object's session is the plugin's. */
  const stopMine = () => {
    if (current()) void p.stop().catch(() => {});
  };
  const fail = (e: unknown): never => {
    unlisten();
    stopMine();
    throw e instanceof NearbyError ? e : new NearbyError("failed", String(e));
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
      unlisten();
      const me = mine = ++session.owner;
      const live = () => me === session.owner;
      // the plugin's host() settles once the listener is ready; a denied
      // permission leaves it waiting, so a denial ends the wait instead
      let refuse: ((e: NearbyError) => void) | null = null;
      const refused = new Promise<never>((_, no) => { refuse = no; });
      listeners = await Promise.all([
        p.addListener("peer", (ev) => {
          if (live()) handlers.peer(ev.peer, ev.state === "connected", typeof ev.device === "string" ? ev.device : undefined);
        }),
        p.addListener("message", (ev) => { if (live()) handlers.message(ev.peer, ev.text); }),
        p.addListener("refused", (ev) => {
          if (live()) handlers.refused?.(typeof ev.reason === "string" ? ev.reason.slice(0, 32) : "?");
        }),
        p.addListener("state", (ev) => {
          if (!live()) return;
          const state = asState(ev.state);
          handlers.state(state, ev.detail);
          if (state === "denied" || state === "wifiOff") refuse?.(new NearbyError(state, ev.detail));
        }),
      ]);
      refused.catch(() => {});
      await Promise.race([p.host({ code }), refused]).catch(fail);
      refuse = null;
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
          unlisten();
          stopMine();
        },
      };
    },
    async join(code, handlers): Promise<JoinLink> {
      unlisten();
      const me = mine = ++session.owner;
      const live = () => me === session.owner;
      // the plugin's join() returns at once; the link is up when the host
      // peer connects, and a terminal state ends the attempt
      let open = false;
      let done = false;
      let peerToPeer = false;
      let settle: { ok: () => void; fail: (e: NearbyError) => void } | null = null;
      const linked = new Promise<void>((ok, no) => { settle = { ok, fail: no }; });
      const closed = () => {
        if (done) return;
        done = true;
        unlisten();
        // the plugin's join session ends with its link, whichever end closed
        // it, so its screen wake lock does not outlive the session; a
        // session a newer join replaced leaves that one's link alone
        if (live()) void p.stop().catch(() => {});
        if (open) handlers.closed();
        else settle!.fail(new NearbyError("failed", "closed"));
      };
      listeners = await Promise.all([
        p.addListener("peer", (ev) => {
          if (!live()) return;
          if (ev.state === "connected" && !open && !done) {
            open = true;
            peerToPeer = ev.via === "p2p";
            log("native", `link up via ${ev.via ?? "?"}`);
            settle!.ok();
          } else if (ev.state === "disconnected") closed();
        }),
        p.addListener("message", (ev) => { if (live() && open && !done) handlers.message(ev.text); }),
        p.addListener("state", (ev) => {
          if (!live()) return;
          const state = asState(ev.state);
          handlers.state(state, ev.detail);
          if (!open && !done && state !== "ready" && state !== "waiting") {
            done = true;
            unlisten();
            settle!.fail(new NearbyError(state, ev.detail));
          }
        }),
      ]);
      // replaced while its listeners were being added: the newer join owns
      // the plugin, so this one never starts
      if (!live()) fail(new NearbyError("failed", "replaced"));
      log("native", `join attempt (${handlers.resume ? "resume" : "first look"})`);
      await p.join({ code, resume: handlers.resume === true }).catch(fail);
      await linked.catch(fail);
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
