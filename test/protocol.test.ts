import { describe, expect, it } from "vitest";
import { KEEPALIVE_TEXT, PING_TEXT, PONG_TEXT, helloText, isUpkeep, parseHello, parseObject, utf8Bytes } from "../src/index.js";

describe("the session frames", () => {
  it("are fixed texts (part of the wire format)", () => {
    expect(PING_TEXT).toBe('{"type":"nearby_ping"}');
    expect(PONG_TEXT).toBe('{"type":"nearby_pong"}');
    expect(KEEPALIVE_TEXT).toBe('{"type":"nearby_ka"}');
    expect([PING_TEXT, PONG_TEXT, KEEPALIVE_TEXT].every(isUpkeep)).toBe(true);
    expect(isUpkeep('{"type":"nearby_ping" }')).toBe(false);
  });

  it("the hello envelope leads with its type and version, and the app cannot override them", () => {
    expect(helloText(2, { name: "A", type: "x", nearby_v: 9 })).toBe('{"type":"nearby_hello","nearby_v":2,"name":"A"}');
    expect(parseHello({ type: "nearby_hello", nearby_v: 2 })).not.toBeNull();
    expect(parseHello({ type: "nearby_hello", nearby_v: "2" })).toBeNull();
    expect(parseHello({ type: "hello", nearby_v: 2 })).toBeNull();
  });

  it("parses only JSON objects and counts UTF-8 bytes", () => {
    expect(parseObject("[1]")).toBeNull();
    expect(parseObject("nope")).toBeNull();
    expect(parseObject('{"a":1}')).toEqual({ a: 1 });
    expect(utf8Bytes("é")).toBe(2);
  });
});
