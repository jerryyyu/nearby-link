// The page's side of the native plugin, on a stand-in plugin: a join link
// the host closed ends the plugin's session, a host link passes the opaque
// device id through, a replaced join never touches the join that replaced
// it, and asynchronous send failures and native refusals reach the host.
import { describe, expect, it } from "vitest";
import type { NearbyLinkPlugin } from "../src/definitions.js";
import { DEFAULT_LIMITS, NearbyClient, NearbyError, nativeTransport, pluginTransport, type PluginSession } from "../src/index.js";
import { VirtualClock } from "../src/testing.js";

function standIn() {
  const listeners = new Map<string, Set<(ev: Record<string, unknown>) => void>>();
  const p = {
    listeners,
    stops: 0,
    hosts: [] as string[],
    emit(event: string, ev: Record<string, unknown>) { for (const fn of [...(listeners.get(event) ?? [])]) fn(ev); },
    capabilities: async () => ({ available: true }),
    openSettings: async () => {},
    host: async ({ code }: { code: string }) => { p.hosts.push(code); },
    join: async () => {},
    send: async (_o: { peer: string; text: string }) => {},
    close: async () => {},
    async stop() { p.stops += 1; },
    async addListener(event: string, fn: (ev: Record<string, unknown>) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
      return { remove: () => { listeners.get(event)!.delete(fn); } };
    },
  };
  return p;
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const transport = (p: ReturnType<typeof standIn>, session: PluginSession = { owner: 0 }) =>
  pluginTransport(p as unknown as NearbyLinkPlugin, session);

it("a join link the host closed stops the plugin's session", async () => {
  const p = standIn();
  const t = transport(p);
  let closed = 0;
  const linking = t.join("K7Q2MX", { message: () => {}, closed: () => { closed += 1; }, state: () => {} });
  await tick();
  p.emit("peer", { peer: "host", state: "connected", via: "p2p" });
  const link = await linking;
  expect(link.peerToPeer).toBe(true);
  const before = p.stops;
  p.emit("peer", { peer: "host", state: "disconnected" });
  expect(closed).toBe(1);
  expect(p.stops).toBe(before + 1);
});

it("a join rejects with the terminal state the plugin reports", async () => {
  const p = standIn();
  const t = transport(p);
  const states: string[] = [];
  const linking = t.join("K7Q2MX", { message: () => {}, closed: () => {}, state: (s) => states.push(s) });
  await tick();
  p.emit("state", { state: "waiting", detail: "prompt" });
  p.emit("state", { state: "notFound" });
  await expect(linking).rejects.toMatchObject({ state: "notFound" });
  p.emit("state", { state: "bogus" });
  expect(states).toEqual(["waiting", "notFound"]);
});

it("a host link passes the plugin's device id through", async () => {
  const p = standIn();
  const t = transport(p);
  const peers: unknown[][] = [];
  await t.host("K7Q2MX", { peer: (...a) => peers.push(a), message: () => {}, state: () => {} });
  p.emit("peer", { peer: "p1", state: "connected", device: "DEV1" });
  p.emit("peer", { peer: "p1", state: "disconnected" });
  expect(peers).toEqual([["p1", true, "DEV1"], ["p1", false, undefined]]);
});

it("a denied permission ends the host's wait for its listener", async () => {
  const p = standIn();
  p.host = () => new Promise<void>(() => {});
  const t = transport(p);
  const hosting = t.host("K7Q2MX", { peer: () => {}, message: () => {}, state: () => {} });
  await tick();
  p.emit("state", { state: "denied" });
  await expect(hosting).rejects.toBeInstanceOf(NearbyError);
  await expect(hosting).rejects.toMatchObject({ state: "denied" });
});

const live = (p: ReturnType<typeof standIn>) =>
  ["peer", "message", "state", "refused"].reduce((n, e) => n + (p.listeners.get(e)?.size ?? 0), 0);

for (const [name, second] of [
  ["the same transport", (_p: ReturnType<typeof standIn>, first: ReturnType<typeof transport>) => first],
  ["a second transport on the same plugin", (p: ReturnType<typeof standIn>) => transport(p)],
] as const) {
  it(`a join replaced before it connects, through ${name}, rejects once and leaves the replacement alone`, async () => {
    const p = standIn();
    const first = transport(p);
    let firstClosed = 0;
    const firstStates: string[] = [];
    const old = first.join("K7Q2MX", { message: () => {}, closed: () => { firstClosed += 1; }, state: (st) => firstStates.push(st) });
    await tick();
    const got: string[] = [];
    const fresh = second(p, first).join("K7Q2MX", { message: (t) => got.push(t), closed: () => {}, state: () => {} });
    await expect(old).rejects.toMatchObject({ state: "failed", message: "replaced" });
    await tick();
    // only the replacement's three listeners are left
    expect(live(p)).toBe(3);
    const before = p.stops;
    p.emit("peer", { peer: "host", state: "connected" });
    const link = await fresh;
    expect(p.stops).toBe(before);
    p.emit("message", { peer: "host", text: "x" });
    p.emit("state", { state: "notFound" });
    expect(got).toEqual(["x"]);
    expect(firstClosed).toBe(0);
    expect(firstStates).toEqual([]);
    link.close();
    expect(live(p)).toBe(0);
  });

  it(`a linked join replaced through ${name} is told it closed, once, without stopping the replacement`, async () => {
    const p = standIn();
    const first = transport(p);
    let firstClosed = 0;
    const old = first.join("K7Q2MX", { message: () => {}, closed: () => { firstClosed += 1; }, state: () => {} });
    await tick();
    p.emit("peer", { peer: "host", state: "connected" });
    const oldLink = await old;
    const got: string[] = [];
    const before = p.stops;
    const fresh = second(p, first).join("K7Q2MX", { message: (t) => got.push(t), closed: () => {}, state: () => {} });
    // told once the replacement is bound, in a later microtask
    expect(firstClosed).toBe(0);
    await tick();
    expect(firstClosed).toBe(1);
    p.emit("peer", { peer: "host", state: "connected" });
    await fresh;
    oldLink.close();
    p.emit("message", { peer: "host", text: "y" });
    expect(got).toEqual(["y"]);
    expect(firstClosed).toBe(1);
    expect(p.stops).toBe(before);
    expect(live(p)).toBe(3);
  });
}

it("a join whose listener registration fails part-way releases every registration, including one that resolves late", async () => {
  const p = standIn();
  const add = p.addListener.bind(p);
  let lateDone = () => {};
  p.addListener = async (event: string, fn: (ev: Record<string, unknown>) => void) => {
    if (event === "state") throw new Error("registration refused");
    if (event === "peer") {
      await new Promise<void>((ok) => { lateDone = ok; });
    }
    return add(event, fn);
  };
  const t = transport(p);
  await expect(t.join("K7Q2MX", { message: () => {}, closed: () => {}, state: () => {} })).rejects.toBeInstanceOf(NearbyError);
  expect(live(p)).toBe(0);
  lateDone();
  await tick();
  expect(live(p)).toBe(0);
});

it("a host whose listener registration fails part-way releases every registration", async () => {
  const p = standIn();
  const add = p.addListener.bind(p);
  let lateDone = () => {};
  p.addListener = async (event: string, fn: (ev: Record<string, unknown>) => void) => {
    if (event === "refused") throw new Error("registration refused");
    if (event === "message") await new Promise<void>((ok) => { lateDone = ok; });
    return add(event, fn);
  };
  const t = transport(p);
  await expect(t.host("K7Q2MX", { peer: () => {}, message: () => {}, state: () => {} })).rejects.toBeInstanceOf(NearbyError);
  lateDone();
  await tick();
  expect(live(p)).toBe(0);
  expect(p.hosts).toEqual([]);
});

it("a host send the plugin refuses reaches the host as a failed send, for its link alone", async () => {
  const p = standIn();
  const t = transport(p);
  const failed: string[][] = [];
  const link = await t.host("K7Q2MX", {
    peer: () => {}, message: () => {}, state: () => {},
    sendFailed: (peer, why) => failed.push([peer, why]),
  });
  p.send = async ({ peer }) => { if (peer === "p2") throw new Error("message over the limit"); };
  link.send("p1", "ok");
  link.send("p2", "x".repeat(17 * 1024));
  await tick();
  expect(failed).toEqual([["p2", "Error: message over the limit"]]);
});

it("an inbound link the plugin refused reaches the host by its reason, with no address", async () => {
  const p = standIn();
  const t = transport(p);
  const refused: string[] = [];
  await t.host("K7Q2MX", { peer: () => {}, message: () => {}, state: () => {}, refused: (r) => refused.push(r) });
  p.emit("refused", { reason: "connected" });
  p.emit("refused", {});
  expect(refused).toEqual(["connected", "?"]);
});

it("a stopped host link stops the plugin only while it still owns it", async () => {
  const p = standIn();
  const session: PluginSession = { owner: 0 };
  const a = transport(p, session);
  const b = transport(p, session);
  const hostA = await a.host("K7Q2MX", { peer: () => {}, message: () => {}, state: () => {} });
  await b.host("K7Q2MY", { peer: () => {}, message: () => {}, state: () => {} });
  const before = p.stops;
  hostA.stop();
  expect(p.stops).toBe(before);
});

it("an old join handle on the same transport cannot tear down the join that replaced it, even by a late send failure", async () => {
  const p = standIn();
  const t = transport(p);
  const late: ((e: Error) => void)[] = [];
  p.send = () => new Promise<void>((_, no) => { late.push(no); });
  let oldClosed = 0;
  const oldLinking = t.join("K7Q2MX", { message: () => {}, closed: () => { oldClosed += 1; }, state: () => {} });
  await tick();
  p.emit("peer", { peer: "host", state: "connected" });
  const oldLink = await oldLinking;
  oldLink.send("pending on the old link");
  const got: string[] = [];
  let freshClosed = 0;
  const freshLinking = t.join("K7Q2MX", { message: (x) => got.push(x), closed: () => { freshClosed += 1; }, state: () => {} });
  await tick();
  p.emit("peer", { peer: "host", state: "connected" });
  const fresh = await freshLinking;
  // replaced: the old caller was told its link closed, on this side only
  expect(oldClosed).toBe(1);
  const before = p.stops;
  oldLink.close();
  late[0](new Error("the old link's send failed"));
  await tick();
  expect(p.stops).toBe(before);
  p.emit("message", { peer: "host", text: "still here" });
  expect(got).toEqual(["still here"]);
  expect(freshClosed).toBe(0);
  fresh.close();
  expect(freshClosed).toBe(1);
  expect(p.stops).toBe(before + 1);
  expect(oldClosed).toBe(1);
});

it("an old host handle on the same transport cannot stop the host that replaced it", async () => {
  const p = standIn();
  const t = transport(p);
  const oldHost = await t.host("K7Q2MX", { peer: () => {}, message: () => {}, state: () => {} });
  const got: string[] = [];
  const fresh = await t.host("K7Q2MY", { peer: () => {}, message: (_peer, text) => got.push(text), state: () => {} });
  const before = p.stops;
  oldHost.stop();
  expect(p.stops).toBe(before);
  p.emit("message", { peer: "p1", text: "x" });
  expect(got).toEqual(["x"]);
  fresh.stop();
  expect(p.stops).toBe(before + 1);
});

it("a host replaced while its listeners were being added never starts the plugin or touches the newer session", async () => {
  const p = standIn();
  const session: PluginSession = { owner: 0 };
  const a = transport(p, session);
  const b = transport(p, session);
  const stale = a.host("K7Q2MX", { peer: () => {}, message: () => {}, state: () => {} });
  const got: string[] = [];
  const fresh = b.host("K7Q2MY", { peer: () => {}, message: (_peer, text) => got.push(text), state: () => {} });
  await expect(stale).rejects.toMatchObject({ state: "failed" });
  await fresh;
  expect(p.hosts).toEqual(["K7Q2MY"]);
  p.emit("message", { peer: "p1", text: "x" });
  expect(got).toEqual(["x"]);
});

it("a join that fails while the plugin's join call is still running leaves no unhandled rejection", async () => {
  const p = standIn();
  let finishJoin = () => {};
  p.join = () => new Promise<void>((ok) => { finishJoin = ok; });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const t = transport(p);
    const linking = t.join("K7Q2MX", { message: () => {}, closed: () => {}, state: () => {} });
    await tick();
    p.emit("state", { state: "notFound" });
    await tick();
    await tick();
    finishJoin();
    await expect(linking).rejects.toMatchObject({ state: "notFound" });
    await tick();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  expect(unhandled).toEqual([]);
});

it("an aborted join stops the plugin's join and hears nothing more", async () => {
  const p = standIn();
  const t = transport(p);
  const states: string[] = [];
  const abort = new AbortController();
  const linking = t.join("K7Q2MX", { message: () => {}, closed: () => {}, state: (s) => states.push(s), signal: abort.signal });
  await tick();
  const before = p.stops;
  abort.abort();
  await expect(linking).rejects.toBeInstanceOf(NearbyError);
  expect(p.stops).toBe(before + 1);
  for (const event of ["peer", "message", "state"]) expect(p.listeners.get(event)?.size ?? 0).toBe(0);
  p.emit("state", { state: "notFound" });
  expect(states).toEqual([]);
});

it("a client closed while it connects, or a resume that times out, ends the native join and its wake lock", async () => {
  const p = standIn();
  const t = transport(p);
  const clock = new VirtualClock();
  const c = new NearbyClient(t, "K7Q2MX", { clock });
  await tick();
  const before = p.stops;
  c.close();
  await tick();
  expect(p.stops).toBe(before + 1);
  for (const event of ["peer", "message", "state"]) expect(p.listeners.get(event)?.size ?? 0).toBe(0);

  const resumed = new NearbyClient(t, "K7Q2MX", { clock, resume: true });
  await tick();
  const mid = p.stops;
  await clock.advance(DEFAULT_LIMITS.linkSeconds + 1);
  expect(resumed.readyState).toBe(NearbyClient.CLOSED);
  expect(p.stops).toBe(mid + 1);
  for (const event of ["peer", "message", "state"]) expect(p.listeners.get(event)?.size ?? 0).toBe(0);
});

it("a native transport made many times with one logger adds one debugLog listener", () => {
  const p = standIn();
  const log = () => {};
  for (let i = 0; i < 5; i++) nativeTransport({ plugin: p as unknown as NearbyLinkPlugin, log });
  return tick().then(() => expect(p.listeners.get("debugLog")?.size).toBe(1));
});

it("a throwing debugLog logger does not silence other loggers on the same plugin", async () => {
  const p = standIn();
  const seen: string[] = [];
  nativeTransport({ plugin: p as unknown as NearbyLinkPlugin, log: () => { throw new Error("log bug"); } });
  nativeTransport({ plugin: p as unknown as NearbyLinkPlugin, log: (_tag, msg) => seen.push(msg) });
  await tick();
  p.emit("debugLog", { text: "hello native" });
  expect(seen).toEqual(["hello native"]);
});

it("a failed debugLog listener registration retains earlier loggers and retries cleanly", async () => {
  const p = standIn();
  const seen1: string[] = [];
  const seen2: string[] = [];
  const seen3: string[] = [];
  let rejectFirst!: (err: Error) => void;
  let attempts = 0;
  const orig = p.addListener.bind(p);
  p.addListener = (event: string, fn: (ev: Record<string, unknown>) => void) => {
    if (event === "debugLog") {
      attempts += 1;
      if (attempts === 1) {
        return new Promise((_res, rej) => { rejectFirst = rej; });
      }
    }
    return orig(event, fn);
  };
  // Two callers register while the first addListener promise is still pending.
  nativeTransport({ plugin: p as unknown as NearbyLinkPlugin, log: (_tag, msg) => seen1.push(msg) });
  nativeTransport({ plugin: p as unknown as NearbyLinkPlugin, log: (_tag, msg) => seen2.push(msg) });
  expect(attempts).toBe(1);
  rejectFirst(new Error("transient"));
  await tick();
  // A third caller triggers retry; all three retained loggers must hear the next event once.
  nativeTransport({ plugin: p as unknown as NearbyLinkPlugin, log: (_tag, msg) => seen3.push(msg) });
  await tick();
  expect(attempts).toBe(2);
  p.emit("debugLog", { text: "after async retry" });
  expect(seen1).toEqual(["after async retry"]);
  expect(seen2).toEqual(["after async retry"]);
  expect(seen3).toEqual(["after async retry"]);
});

it("a synchronous debugLog addListener throw is contained, retains the logger, and retries", async () => {
  const p = standIn();
  const seen1: string[] = [];
  const seen2: string[] = [];
  let failSync = true;
  const orig = p.addListener.bind(p);
  p.addListener = (event: string, fn: (ev: Record<string, unknown>) => void) => {
    if (event === "debugLog" && failSync) {
      failSync = false;
      throw new Error("sync failure");
    }
    return orig(event, fn);
  };
  expect(() => nativeTransport({ plugin: p as unknown as NearbyLinkPlugin, log: (_tag, msg) => seen1.push(msg) })).not.toThrow();
  nativeTransport({ plugin: p as unknown as NearbyLinkPlugin, log: (_tag, msg) => seen2.push(msg) });
  await tick();
  p.emit("debugLog", { text: "after sync retry" });
  expect(seen1).toEqual(["after sync retry"]);
  expect(seen2).toEqual(["after sync retry"]);
});

it("a join replaced in the microtask window after listener registration never calls plugin.join", async () => {
  for (let hops = 0; hops <= 6; hops++) {
    const calls: string[] = [];
    let resolveThird: (() => void) | null = null;
    let count = 0;
    const plugin = {
      addListener() {
        count += 1;
        if (count === 3) {
          return new Promise<{ remove: () => Promise<void> }>((res) => {
            resolveThird = () => res({ remove: () => Promise.resolve() });
          });
        }
        return Promise.resolve({ remove: () => Promise.resolve() });
      },
      host({ code }: { code: string }) { calls.push(`host:${code}`); return Promise.resolve(); },
      join({ code }: { code: string }) { calls.push(`join:${code}`); return Promise.resolve(); },
      stop() { calls.push("stop"); return Promise.resolve(); },
      send() { return Promise.resolve(); },
      close() { return Promise.resolve(); },
      openSettings() { return Promise.resolve(); },
    } as unknown as NearbyLinkPlugin;
    const t = pluginTransport(plugin, { owner: 0 });
    const oldJoin = t.join("OLD111", { message: () => {}, closed: () => {}, state: () => {} })
      .catch((e: NearbyError) => e.message);
    await Promise.resolve();
    await Promise.resolve();
    resolveThird!();
    let pr = Promise.resolve();
    for (let i = 0; i < hops; i++) pr = pr.then(() => {});
    let replacedStarted = false;
    void pr.then(() => {
      replacedStarted = true;
      calls.push("start:NEW222");
      void t.host("NEW222", { peer: () => {}, message: () => {}, state: () => {} }).catch(() => {});
    });
    await tick();
    await tick();
    expect(replacedStarted).toBe(true);
    expect(await oldJoin).toBe("replaced");
    // once NEW222 has started, OLD111 must never invoke plugin.join
    const startIdx = calls.indexOf("start:NEW222");
    const oldJoinIdx = calls.indexOf("join:OLD111");
    expect(oldJoinIdx === -1 || oldJoinIdx < startIdx).toBe(true);
  }
});

describe("a replaced client's onclose", () => {
  const openClient = async (t: ReturnType<typeof transport>, p: ReturnType<typeof standIn>, clock: VirtualClock) => {
    const c = new NearbyClient(t, "K7Q2MX", { clock });
    await tick();
    p.emit("peer", { peer: "host", state: "connected" });
    await tick();
    expect(c.readyState).toBe(NearbyClient.OPEN);
    return c;
  };

  it("that reconnects at once leaves the newest client open and receiving, and the one in between retired", async () => {
    const p = standIn();
    const t = transport(p);
    const clock = new VirtualClock();
    const first = await openClient(t, p, clock);
    let newest: NearbyClient | null = null;
    const got: string[] = [];
    first.onclose = () => {
      newest = new NearbyClient(t, "K7Q2MX", { clock });
      newest.onmessage = (ev) => got.push(ev.data as string);
    };
    const between = new NearbyClient(t, "K7Q2MX", { clock });
    let betweenClosed = 0;
    between.onclose = () => { betweenClosed += 1; };
    await tick();
    await tick();
    expect(first.readyState).toBe(NearbyClient.CLOSED);
    expect(newest).not.toBeNull();
    const c = newest! as NearbyClient;
    expect(between.readyState).toBe(NearbyClient.CLOSED);
    expect(betweenClosed).toBe(1);
    // only the newest join's listeners are left
    expect(live(p)).toBe(3);
    const stops = p.stops;
    p.emit("peer", { peer: "host", state: "connected" });
    await tick();
    expect(c.readyState).toBe(NearbyClient.OPEN);
    p.emit("message", { peer: "host", text: '{"type":"x"}' });
    expect(got).toEqual(['{"type":"x"}']);
    expect(p.stops).toBe(stops);
    c.close();
    expect(live(p)).toBe(0);
    expect(p.stops).toBe(stops + 1);
  });

  it("that throws does not strand the client that replaced it", async () => {
    const p = standIn();
    const t = transport(p);
    const clock = new VirtualClock();
    const first = await openClient(t, p, clock);
    first.onclose = () => { throw new Error("app bug"); };
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    process.on("uncaughtException", onUnhandled);
    try {
      const next = new NearbyClient(t, "K7Q2MX", { clock });
      const got: string[] = [];
      next.onmessage = (ev) => got.push(ev.data as string);
      await tick();
      expect(first.readyState).toBe(NearbyClient.CLOSED);
      p.emit("peer", { peer: "host", state: "connected" });
      await tick();
      expect(next.readyState).toBe(NearbyClient.OPEN);
      p.emit("message", { peer: "host", text: '{"type":"y"}' });
      expect(got).toEqual(['{"type":"y"}']);
      expect(live(p)).toBe(3);
      await tick();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      process.off("uncaughtException", onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });
});

it("a join aborted by the app's logger at the join attempt never starts the native join", async () => {
  const p = standIn();
  let joins = 0;
  p.join = async () => { joins += 1; };
  const ac = new AbortController();
  const logger = (_tag: string, text: string) => { if (text.startsWith("join attempt")) ac.abort(); };
  const t = pluginTransport(p as unknown as NearbyLinkPlugin, { owner: 0 }, logger as never);
  const err = await t.join("OLD111", { message() {}, closed() {}, state() {}, signal: ac.signal } as never).catch((e) => e);
  await tick(); await tick();
  expect(err).toBeInstanceOf(NearbyError);
  expect(joins).toBe(0);
});
