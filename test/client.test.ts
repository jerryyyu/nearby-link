// The joiner's client: it opens, keeps the link honest (pings, silence,
// stuck links, keepalive) and handles a resume's hello and its answer.
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, KEEPALIVE_TEXT, NearbyClient, PING_TEXT, RESUME_REFUSED, parseObject } from "../src/index.js";
import { CODE, CounterTable, isClosed, isOpen } from "./harness.js";

describe("a joiner's client", () => {
  it("a first join sends its hello and opens at once; the host's frames follow in order", async () => {
    const t = new CounterTable();
    await t.open();
    const { c, frames } = t.client();
    await t.settle(() => frames.length >= 2);
    expect(isOpen(c)).toBe(true);
    expect(frames.map((f) => parseObject(f)?.type)).toEqual(["welcome", "state"]);
    expect(t.fake.wire[0].text).toBe('{"type":"nearby_hello","nearby_v":1,"token":null}');
  });

  it("a resume opens only once the host has answered its hello, and hands over the frames that came with the answer", async () => {
    const t = new CounterTable();
    await t.open();
    const first = t.client();
    await t.settle(() => first.frames.length >= 2);
    const token = parseObject(first.frames[0])!.token as string;
    first.c.close();
    let openedAfter = -1;
    const again = t.client({ token });
    again.c.onopen = () => { openedAfter = again.frames.length; };
    await t.settle(() => isOpen(again.c));
    expect(openedAfter).toBe(0);
    await t.settle(() => again.frames.length >= 2);
    expect(again.frames.map((f) => parseObject(f)?.type)).toEqual(["welcome", "state"]);
  });

  it("a resume the host refuses reports RESUME_REFUSED and closes", async () => {
    const t = new CounterTable();
    await t.open();
    const states: string[] = [];
    const { c } = t.client({ token: "forged", onState: (s, d) => states.push(`${s}:${d ?? ""}`) });
    await t.settle(() => isClosed(c));
    expect(states).toContain(`failed:${RESUME_REFUSED}`);
  });

  it("a resume with no link by linkSeconds gives up, for the app's fresh attempt", async () => {
    const t = new CounterTable();
    await t.open();
    t.fake.network(false, undefined, "stall");
    const { c } = t.client({ token: "t1" });
    await t.clock.advance(DEFAULT_LIMITS.linkSeconds - 0.5);
    expect(isClosed(c)).toBe(false);
    await t.clock.advance(1);
    expect(isClosed(c)).toBe(true);
  });

  it("a link whose frames stop reaching the host is closed as stuck within the pong window of a message", async () => {
    const t = new CounterTable();
    await t.open();
    const { c, frames } = t.client();
    await t.settle(() => frames.length >= 2);
    t.fake.lose(t.fake.peersOf(CODE)[0]);
    const sentAt = t.clock.now();
    c.send(JSON.stringify({ type: "move", n: 0 }));
    await t.settle(() => isClosed(c));
    expect(t.clock.now() - sentAt).toBeLessThanOrEqual(DEFAULT_LIMITS.pongSeconds + 0.01);
    expect(t.applied).toEqual([]);
  });

  it("gives stuck links up no faster than stuckSpacingSeconds on one clock", async () => {
    const t = new CounterTable();
    await t.open();
    const a = t.client();
    const b = t.client();
    await t.settle(() => a.frames.length >= 2 && b.frames.length >= 2);
    for (const p of t.fake.peersOf(CODE)) t.fake.lose(p);
    a.c.send(JSON.stringify({ type: "move", n: 0 }));
    b.c.send(JSON.stringify({ type: "move", n: 0 }));
    await t.settle(() => isClosed(a.c) || isClosed(b.c));
    const first = t.clock.now();
    await t.settle(() => isClosed(a.c) && isClosed(b.c));
    expect(t.clock.now() - first).toBeGreaterThanOrEqual(DEFAULT_LIMITS.stuckSpacingSeconds - 0.01);
  });

  it("closes when the host goes silent, and not because its own page froze", async () => {
    const t = new CounterTable();
    await t.open();
    const { c, frames } = t.client();
    await t.settle(() => frames.length >= 2);
    t.clock.freeze(40);
    await t.clock.advance(DEFAULT_LIMITS.pingSeconds + 1);
    expect(isOpen(c)).toBe(true);
    t.fake.loseToJoiner(t.fake.peersOf(CODE)[0]);
    await t.settle(() => isClosed(c));
    expect(isClosed(c)).toBe(true);
  });

  it("pings every pingSeconds while open, and stops when closed", async () => {
    const t = new CounterTable();
    await t.open();
    const { c, frames } = t.client();
    await t.settle(() => frames.length >= 2);
    const pings = () => t.fake.wire.filter((w) => w.text === PING_TEXT).length;
    const before = pings();
    await t.clock.advance(DEFAULT_LIMITS.pingSeconds * 3 + 0.1);
    expect(pings() - before).toBe(3);
    c.close();
    await t.clock.advance(DEFAULT_LIMITS.pingSeconds * 2);
    expect(pings() - before).toBe(3);
  });

  it("runs the keepalive only on a peer-to-peer link the app marked active", async () => {
    const t = new CounterTable();
    t.fake.peerToPeer = true;
    await t.open();
    const { c, frames } = t.client();
    await t.settle(() => frames.length >= 2);
    const kas = () => t.fake.wire.filter((w) => w.text === KEEPALIVE_TEXT && w.from !== "host").length;
    await t.clock.advance(1);
    expect(kas()).toBe(0);
    c.setActive(true);
    await t.clock.advance(1);
    expect(kas()).toBeGreaterThanOrEqual(3);
    c.setActive(false);
    const n = kas();
    await t.clock.advance(1);
    expect(kas() - n).toBeLessThanOrEqual(1);
  });

  it("sends only what the outbound filter allows, under the frame limit, and never the link's own frames", async () => {
    const t = new CounterTable();
    await t.open();
    const { c, frames } = t.client({ outbound: (d) => (parseObject(d)?.type === "move" ? d : null) });
    await t.settle(() => frames.length >= 2);
    const before = t.fake.wire.length;
    c.send(JSON.stringify({ type: "chat", text: "hi" }));
    c.send(PING_TEXT);
    c.send(JSON.stringify({ type: "move", n: 0, pad: "x".repeat(DEFAULT_LIMITS.frameBytes) }));
    expect(t.fake.wire.slice(before).filter((w) => w.from !== "host")).toEqual([]);
    c.send(JSON.stringify({ type: "move", n: 0 }));
    await t.settle(() => t.applied.length === 1);
    expect(t.applied).toEqual([0]);
  });

  it("a client the app closed while it was connecting closes the link that comes up", async () => {
    const t = new CounterTable();
    await t.open();
    const c = new NearbyClient(t.fake, CODE, { clock: t.clock });
    c.close();
    await t.clock.advance(1);
    expect(t.fake.peersOf(CODE)).toEqual([]);
  });

  it("a host that is not there reports notFound and closes", async () => {
    const t = new CounterTable();
    const states: string[] = [];
    const c = new NearbyClient(t.fake, CODE, { clock: t.clock, onState: (s) => states.push(s) });
    await t.clock.advance(1);
    expect(states).toEqual(["notFound"]);
    expect(isClosed(c)).toBe(true);
  });
});
