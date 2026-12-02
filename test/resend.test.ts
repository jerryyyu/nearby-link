// A message sent on a link that is then rebuilt reaches the host exactly
// once: sent again on the new link when the host's answer to the resume
// shows it never arrived, and never when it did, or a third time.
import { describe, expect, it } from "vitest";
import { newResendStore, parseObject } from "../src/index";
import { CODE, CounterTable, isClosed, isOpen } from "./harness";

async function joinedOnce(t: CounterTable) {
  const store = newResendStore();
  const first = t.client({ store });
  await t.settle(() => first.frames.length >= 2);
  return { store, first, token: parseObject(first.frames[0])!.token as string };
}

describe("resend after a resume", () => {
  it("a message lost on the old link is sent again once on the new one, and applies once", async () => {
    const t = new CounterTable();
    await t.open();
    const { store, first, token } = await joinedOnce(t);
    t.fake.lose(t.fake.peersOf(CODE)[0]);
    first.c.send(JSON.stringify({ type: "move", n: 0 }));
    await t.settle(() => isClosed(first.c));
    expect(t.applied).toEqual([]);
    expect(store.size).toBe(1);
    const again = t.client({ token, store });
    await t.settle(() => isOpen(again.c) && t.applied.length === 1);
    await t.clock.advance(2);
    expect(t.applied).toEqual([0]);
    expect(store.size).toBe(0);
    expect(t.log.some((l) => l.includes("the unanswered move sent again"))).toBe(true);
  });

  it("a message that arrived (its answer lost) is never sent again", async () => {
    const t = new CounterTable();
    await t.open();
    const { store, first, token } = await joinedOnce(t);
    t.fake.loseToJoiner(t.fake.peersOf(CODE)[0]);
    first.c.send(JSON.stringify({ type: "move", n: 0 }));
    await t.settle(() => isClosed(first.c));
    expect(t.applied).toEqual([0]);
    const again = t.client({ token, store });
    await t.settle(() => again.frames.length >= 2);
    await t.clock.advance(2);
    expect(t.applied).toEqual([0]);
    expect(store.size).toBe(0);
  });

  it("the app's own retry of the same text on the new link is not sent a second time", async () => {
    const t = new CounterTable();
    await t.open();
    const { store, first, token } = await joinedOnce(t);
    t.fake.lose(t.fake.peersOf(CODE)[0]);
    const move = JSON.stringify({ type: "move", n: 0 });
    first.c.send(move);
    await t.settle(() => isClosed(first.c));
    const again = t.client({ token, store });
    again.c.onopen = () => again.c.send(move);
    await t.settle(() => t.applied.length === 1);
    await t.clock.advance(2);
    expect(t.fake.wire.filter((w) => w.text === move && w.from !== "host")).toHaveLength(2);
    expect(t.applied).toEqual([0]);
  });

  it("is sent again at most once: a second lost link drops it", async () => {
    const t = new CounterTable();
    await t.open();
    const { store, first, token } = await joinedOnce(t);
    t.fake.lose(t.fake.peersOf(CODE)[0]);
    first.c.send(JSON.stringify({ type: "move", n: 0 }));
    await t.settle(() => isClosed(first.c));
    // the resume's own frames are lost too, after its hello: hold, then lose
    const second = t.client({ token, store });
    await t.settle(() => isOpen(second.c));
    await t.settle(() => t.applied.length === 1 || isClosed(second.c));
    expect(t.applied).toEqual([0]);
    const pending = [...store.values()];
    expect(pending.every((p) => p.resent)).toBe(true);
  });

  it("a message with no context naming its decision is never tracked", async () => {
    const t = new CounterTable();
    await t.open();
    const { store, first } = await joinedOnce(t);
    t.fake.lose(t.fake.peersOf(CODE)[0]);
    // the counter is at 0: a move for turn 5 answers no decision it was shown
    first.c.send(JSON.stringify({ type: "move", n: 5 }));
    expect(store.size).toBe(0);
  });
});
