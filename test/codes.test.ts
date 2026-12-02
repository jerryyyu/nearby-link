import { describe, expect, it } from "vitest";
import { DEFAULT_ALPHABET, DEFAULT_CODE_FORMAT, codeBits, isCode, newCode, normalizeCode } from "../src/index.js";

describe("pairing codes", () => {
  it("are drawn from the format's alphabet at its length", () => {
    for (let i = 0; i < 200; i++) {
      const c = newCode();
      expect(c).toHaveLength(DEFAULT_CODE_FORMAT.length);
      expect([...c].every((ch) => DEFAULT_ALPHABET.includes(ch))).toBe(true);
      expect(isCode(c)).toBe(true);
    }
  });

  it("leave out the symbols that read alike", () => {
    for (const ch of "IO01") expect(DEFAULT_ALPHABET).not.toContain(ch);
    expect(DEFAULT_ALPHABET).toHaveLength(32);
    expect(new Set(DEFAULT_ALPHABET).size).toBe(32);
  });

  it("use every byte value evenly with a 32-symbol alphabet, and reject bytes above a non-dividing one", () => {
    let next = 0;
    const counter = (b: Uint8Array) => { b.fill(next++ & 255); };
    const counts = new Map<string, number>();
    for (let i = 0; i < 256; i++) for (const ch of newCode({ alphabet: DEFAULT_ALPHABET, length: 1 }, counter)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    expect(new Set(counts.values())).toEqual(new Set([8]));
    // 3 symbols: 255 is above 255 - 256 % 3 = 255 - 1 → rejected
    const bytes = (b: Uint8Array) => { b.fill(255); b[3] = 4; };
    expect(newCode({ alphabet: "XYZ", length: 1 }, bytes)).toBe("Y");
  });

  it("normalize case and whitespace and refuse anything else", () => {
    expect(normalizeCode(" k7q2mx ")).toBe("K7Q2MX");
    expect(normalizeCode("K7Q2M")).toBeNull();
    expect(normalizeCode("K7Q2M0")).toBeNull();
    expect(normalizeCode("K7Q2M", { alphabet: DEFAULT_ALPHABET, length: 5 })).toBe("K7Q2M");
  });

  it("count their bits", () => {
    expect(codeBits()).toBe(30);
    expect(codeBits({ alphabet: DEFAULT_ALPHABET, length: 5 })).toBe(25);
  });

  it("refuse a format the native side would not accept", () => {
    for (const bad of [{ alphabet: "AAB", length: 4 }, { alphabet: "ABÉ", length: 4 }, { alphabet: "AB C", length: 4 },
      { alphabet: "abc", length: 4 }, { alphabet: "AB\u0001", length: 4 }, { alphabet: "ABC", length: 0 }]) {
      expect(() => newCode(bad), JSON.stringify(bad)).toThrow();
    }
    expect(newCode({ alphabet: "!#$%", length: 3 })).toHaveLength(3);
  });
});
