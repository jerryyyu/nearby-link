// @vitest-environment node
/// <reference types="node" />
// The TypeScript defaults and the native defaults agree: code format, frame
// limit, link caps and the resume timing that spans both sides.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_CODE_FORMAT, DEFAULT_LIMITS, LINK_STATES } from "../src/index.js";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const config = read("../ios/Sources/NearbyLinkCore/Config.swift");
const policies = read("../ios/Sources/NearbyLinkCore/Policies.swift");
const engine = read("../ios/Sources/NearbyLinkCore/Engine.swift");
const num = (src: string, re: RegExp) => Number(src.match(re)?.[1]?.replace(/_/g, ""));

describe("TypeScript and native defaults", () => {
  it("share the code format and the frame limit", () => {
    expect(config).toContain(`public var codeAlphabet = "${DEFAULT_CODE_FORMAT.alphabet}"`);
    expect(num(config, /public var codeLength = (\d+)/)).toBe(DEFAULT_CODE_FORMAT.length);
    expect(config).toContain("public var maxMessageBytes = 16 * 1024");
    expect(DEFAULT_LIMITS.frameBytes).toBe(16 * 1024);
  });

  it("the native side admits more links than the session layer, so the session layer's refusal is the one that runs", () => {
    expect(num(config, /public var maxConnected = (\d+)/)).toBeGreaterThanOrEqual(DEFAULT_LIMITS.peers + DEFAULT_LIMITS.unadmitted);
  });

  it("a resume's link deadline covers the native resume look and its handshake", () => {
    const look = num(policies, /resumeFindTimeout: TimeInterval = (\d+)/);
    const handshake = num(engine, /joinHandshakeTimeout: TimeInterval = (\d+)/);
    expect(DEFAULT_LIMITS.linkSeconds).toBeGreaterThan(look + handshake);
    // and the host's hello deadline outlasts the joiner's own wait for its answer
    expect(DEFAULT_LIMITS.helloSeconds).toBeGreaterThan(DEFAULT_LIMITS.resumeSeconds + DEFAULT_LIMITS.resumeGraceSeconds);
  });

  it("every state the engine emits is a LinkState", () => {
    const emitted = [...engine.matchAll(/emitState\("([a-zA-Z]+)"/g)].map((m) => m[1]);
    expect(emitted.length).toBeGreaterThan(5);
    for (const s of emitted) expect(LINK_STATES).toContain(s);
  });

  it("the plugin's methods are the JS interface's", () => {
    const plugin = read("../ios/Sources/NearbyLinkPlugin/NearbyLinkPlugin.swift");
    const methods = [...plugin.matchAll(/CAPPluginMethod\(name: "([a-zA-Z]+)"/g)].map((m) => m[1]).sort();
    expect(methods).toEqual(["capabilities", "close", "host", "join", "openSettings", "send", "stop"]);
    expect(plugin).toContain('public let jsName = "NearbyLink"');
  });
});
