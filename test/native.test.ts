// The page's side of the native plugin, on a stand-in plugin: a join link
// the host closed ends the plugin's session, a host link passes the opaque
// device id through, a replaced join never touches the join that replaced
// it, and asynchronous send failures and native refusals reach the host.
import { expect, it } from "vitest";
import type { NearbyLinkPlugin } from "../src/definitions";
import { NearbyError, pluginTransport, type PluginSession } from "../src/index";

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

it("a join the page gave up on while it connected cannot end the join that replaced it", async () => {
  const p = standIn();
  const session: PluginSession = { owner: 0 };
  const first = transport(p, session);
  const second = transport(p, session);
  let firstClosed = 0;
  const old = first.join("K7Q2MX", { message: () => {}, closed: () => { firstClosed += 1; }, state: () => {} });
  await tick();
  const got: string[] = [];
  const fresh = second.join("K7Q2MX", { message: (t) => got.push(t), closed: () => {}, state: () => {} });
  await tick();
  const before = p.stops;
  p.emit("peer", { peer: "host", state: "connected" });
  const link = await fresh;
  await expect(Promise.race([old.then(() => "linked", () => "failed"), tick().then(() => "pending")])).resolves.toBe("pending");
  expect(p.stops).toBe(before);
  p.emit("message", { peer: "host", text: "x" });
  expect(got).toEqual(["x"]);
  expect(firstClosed).toBe(0);
  link.close();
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
