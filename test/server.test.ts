// The host boundary: what a joiner may send, how fast, and for how long it
// may stay silent or unadmitted.
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, KEEPALIVE_TEXT, PING_TEXT, PONG_TEXT, helloText } from "../src/index";
import { CODE, CounterTable, isOpen } from "./harness";

async function rawPeer(t: CounterTable): Promise<{ peer: string; got: string[]; closed: () => boolean }> {
  const got: string[] = [];
  let closed = false;
  const before = new Set(t.fake.peersOf(CODE));
  await t.fake.join(CODE, { message: (x) => got.push(x), closed: () => { closed = true; }, state: () => {} });
  const peer = t.fake.peersOf(CODE).find((p) => !before.has(p))!;
  await t.clock.advance(0.1);
  return { peer, got, closed: () => closed };
}

describe("the host boundary", () => {
  it("answers pings and keepalives itself, before and after admission", async () => {
    const t = new CounterTable();
    await t.open();
    const j = await rawPeer(t);
    t.fake.inject(CODE, j.peer, PING_TEXT);
    t.fake.inject(CODE, j.peer, KEEPALIVE_TEXT);
    await t.clock.advance(0.2);
    expect(j.got).toEqual([PONG_TEXT, KEEPALIVE_TEXT]);
  });

  it("ends a link with no hello by helloSeconds", async () => {
    const t = new CounterTable();
    await t.open();
    const j = await rawPeer(t);
    await t.clock.advance(DEFAULT_LIMITS.helloSeconds - 0.5);
    expect(j.closed()).toBe(false);
    await t.clock.advance(1);
    expect(j.closed()).toBe(true);
    expect(t.server.refusedCounts.hello_timeout).toBe(1);
  });

  it("extends the hello deadline only when the app asks", async () => {
    const t = new CounterTable();
    await t.open();
    const j = await rawPeer(t);
    t.server.extendHello(j.peer, 30);
    await t.clock.advance(20);
    expect(j.closed()).toBe(false);
    await t.clock.advance(11);
    expect(j.closed()).toBe(true);
  });

  it("refuses a first frame that is not a hello, and a hello of another version with the app's reply", async () => {
    const t = new CounterTable();
    await t.open();
    const a = await rawPeer(t);
    t.fake.inject(CODE, a.peer, JSON.stringify({ type: "move", n: 0 }));
    await t.clock.advance(0.2);
    expect(a.closed()).toBe(true);
    expect(t.server.refusedCounts.hello).toBe(1);
    const b = await rawPeer(t);
    t.fake.inject(CODE, b.peer, helloText(7, {}));
    await t.clock.advance(0.2);
    expect(b.got).toEqual([JSON.stringify({ type: "error", code: "version", theirs: 7 })]);
    await t.clock.advance(DEFAULT_LIMITS.drainSeconds + 0.2);
    expect(b.closed()).toBe(true);
    expect(t.applied).toEqual([]);
  });

  it("ends a link over the frame limit, the message rate, or sending non-JSON", async () => {
    const t = new CounterTable();
    await t.open();
    const big = await rawPeer(t);
    t.fake.inject(CODE, big.peer, "x".repeat(DEFAULT_LIMITS.frameBytes + 1));
    const flood = await rawPeer(t);
    t.fake.inject(CODE, flood.peer, helloText(1, {}));
    for (let i = 0; i <= DEFAULT_LIMITS.perSecond; i++) t.fake.inject(CODE, flood.peer, JSON.stringify({ type: "noise" }));
    const junk = await rawPeer(t);
    t.fake.inject(CODE, junk.peer, "not json");
    await t.clock.advance(0.2);
    expect([big.closed(), flood.closed(), junk.closed()]).toEqual([true, true, true]);
    expect(t.server.refusedCounts).toMatchObject({ size: 1, rate: 1, json: 1 });
  });

  it("gives upkeep its own wider budget", async () => {
    const t = new CounterTable();
    await t.open();
    const j = await rawPeer(t);
    for (let i = 0; i < DEFAULT_LIMITS.upkeepPerSecond; i++) t.fake.inject(CODE, j.peer, KEEPALIVE_TEXT);
    await t.clock.advance(0.2);
    expect(j.closed()).toBe(false);
    for (let i = 0; i <= DEFAULT_LIMITS.upkeepPerSecond; i++) t.fake.inject(CODE, j.peer, KEEPALIVE_TEXT);
    await t.clock.advance(0.2);
    expect(j.closed()).toBe(true);
  });

  it("caps links overall and links not yet admitted", async () => {
    const t = new CounterTable();
    await t.open();
    const waiting = [];
    for (let i = 0; i < DEFAULT_LIMITS.unadmitted + 1; i++) waiting.push(await rawPeer(t));
    await t.clock.advance(0.2);
    expect(waiting.map((w) => w.closed())).toEqual([false, false, false, true]);
    expect(t.server.refusedCounts.unadmitted).toBe(1);
  });

  it("ends an admitted link silent for silentSeconds, but not for the host page's own pause", async () => {
    const t = new CounterTable();
    await t.open();
    const j = await rawPeer(t);
    t.fake.inject(CODE, j.peer, helloText(1, {}));
    await t.clock.advance(1);
    expect(t.server.isAdmitted(j.peer)).toBe(true);
    // the page itself froze for 30 s: its links' frames were queued, not missing
    t.clock.freeze(30);
    await t.clock.advance(0.5);
    expect(j.closed()).toBe(false);
    await t.clock.advance(DEFAULT_LIMITS.silentSeconds + 1);
    expect(j.closed()).toBe(true);
    expect(t.server.refusedCounts.silent).toBe(1);
  });

  it("a handler that throws ends that link and nothing else", async () => {
    const t = new CounterTable();
    await t.open();
    const a = await rawPeer(t);
    const b = await rawPeer(t);
    for (const p of [a, b]) t.fake.inject(CODE, p.peer, helloText(1, {}));
    await t.clock.advance(0.2);
    t.server["handlers"].message = () => { throw new Error("bug"); };
    t.fake.inject(CODE, a.peer, JSON.stringify({ type: "x" }));
    await t.clock.advance(0.2);
    expect([a.closed(), b.closed()]).toEqual([true, false]);
    expect(t.server.refusedCounts.exception).toBe(1);
  });
});

describe("hellos before admission", () => {
  it("a link may send several hellos (a look, then a join) until the app admits it", async () => {
    const t = new CounterTable();
    const hellos: unknown[] = [];
    const hello = t.server["handlers"].hello;
    t.server["handlers"].hello = (peer, h) => { hellos.push(h.look); if (h.look !== true) hello(peer, h); };
    await t.open();
    const { c, frames } = t.client({ hello: () => ({ look: true }) });
    await t.settle(() => isOpen(c));
    c.send(helloText(1, { token: null }));
    await t.settle(() => frames.length >= 2);
    expect(hellos).toEqual([true, undefined]);
    expect(frames.map((f) => JSON.parse(f).type)).toEqual(["welcome", "state"]);
  });
});
