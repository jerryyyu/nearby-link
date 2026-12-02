// @vitest-environment node
/// <reference types="node" />
// The published build is native ESM ("type": "module"): Node resolves a
// relative import only by its full file name, so every relative specifier in
// src/ names its .js file. (CI also imports the built entries in Node.)
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../src/", import.meta.url));

describe("the ESM build", () => {
  it("names the .js file in every relative import and export", () => {
    const bare: string[] = [];
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const src = readFileSync(dir + name, "utf8");
      for (const m of src.matchAll(/(?:from\s+|import\()\s*["'](\.{1,2}\/[^"']*)["']/g)) {
        if (!m[1].endsWith(".js")) bare.push(`${name}: ${m[1]}`);
      }
    }
    expect(bare).toEqual([]);
  });
});
