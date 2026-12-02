// Pairing codes. The code keys the link's TLS pre-shared key (see
// SECURITY.md), so it is drawn from crypto.getRandomValues, never
// Math.random. The default alphabet leaves out I, O, 0 and 1, which read
// alike. The native side must use the same format (its `codeLength` and
// `codeAlphabet` config), or it refuses the code.

export interface CodeFormat {
  alphabet: string;
  length: number;
}

export const DEFAULT_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** 6 symbols of 32: 30 bits. */
export const DEFAULT_CODE_FORMAT: Readonly<CodeFormat> = Object.freeze({ alphabet: DEFAULT_ALPHABET, length: 6 });

/** Bits of guessing a code of `format` takes. */
export function codeBits(format: CodeFormat = DEFAULT_CODE_FORMAT): number {
  return format.length * Math.log2(format.alphabet.length);
}

/** Throws unless `format` is one the native side accepts: 2 to 256
 *  distinct symbols of printable ASCII other than space and lower case,
 *  and a length of at least 1. */
export function checkFormat(format: CodeFormat): void {
  const symbols = [...format.alphabet];
  if (symbols.length < 2 || symbols.length > 256) throw new Error("alphabet must have 2 to 256 symbols");
  if (new Set(symbols).size !== symbols.length) throw new Error("alphabet symbols must be distinct");
  if (!/^[\x21-\x7E]+$/.test(format.alphabet) || format.alphabet !== format.alphabet.toUpperCase()) {
    throw new Error("alphabet must be printable ASCII with no space or lower case");
  }
  if (!Number.isInteger(format.length) || format.length < 1) throw new Error("code length must be a positive integer");
}

/** A fresh code. One byte per character with rejection above the largest
 *  multiple of the alphabet's size, so every symbol is equally likely. */
export function newCode(
  format: CodeFormat = DEFAULT_CODE_FORMAT,
  random: (buf: Uint8Array<ArrayBuffer>) => void = (b) => globalThis.crypto.getRandomValues(b),
): string {
  checkFormat(format);
  const n = format.alphabet.length;
  const limit = 256 - (256 % n);
  let out = "";
  const buf = new Uint8Array(16);
  while (out.length < format.length) {
    random(buf);
    for (const b of buf) {
      if (b >= limit) continue;
      out += format.alphabet[b % n];
      if (out.length === format.length) break;
    }
  }
  return out;
}

/** `raw` trimmed and upper-cased, or null when it is not a code of `format`. */
export function normalizeCode(raw: string, format: CodeFormat = DEFAULT_CODE_FORMAT): string | null {
  const code = raw.trim().toUpperCase();
  if ([...code].length !== format.length) return null;
  for (const ch of code) if (!format.alphabet.includes(ch)) return null;
  return code;
}

export function isCode(raw: string, format: CodeFormat = DEFAULT_CODE_FORMAT): boolean {
  return normalizeCode(raw, format) !== null;
}
