// Logging is the app's: every session takes an optional callback, and
// nothing is logged when none is given. Lines name frame types and peer ids,
// never frame contents.

/** `scope` is "client", "server" or "native". */
export type Logger = (scope: string, text: string) => void;

export const silentLogger: Logger = () => {};

/** A frame's `type` field, for a log line: never its contents. */
export function frameType(text: string): string {
  const m = /^\{"type":"([A-Za-z0-9_.-]{1,40})"/.exec(text);
  return m ? m[1] : "?";
}

/** "n=12 p50 40 p95 380 max 512 ms", or "none". */
export function spread(ms: readonly number[]): string {
  if (!ms.length) return "none";
  const sorted = [...ms].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return `n=${sorted.length} p50 ${at(0.5)} p95 ${at(0.95)} max ${sorted[sorted.length - 1]} ms`;
}
