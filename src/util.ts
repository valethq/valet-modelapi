import { randomUUID } from "node:crypto";

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Plain objects merge recursively; anything else in `extra` replaces. */
export function deepMerge(
  base: Record<string, unknown>,
  ...extras: (Record<string, unknown> | undefined)[]
): Record<string, unknown> {
  const out = { ...base };
  for (const extra of extras) {
    if (!extra) continue;
    for (const [k, v] of Object.entries(extra)) {
      const cur = out[k];
      out[k] = isPlain(cur) && isPlain(v) ? deepMerge(cur, v) : v;
    }
  }
  return out;
}

/** Escapes raw control characters that appear inside JSON strings.
 * Models stream long arguments (a multi-line script, say) with literal newlines and tabs inside a string,
 * which JSON forbids. Escaping them yields the same value the model meant, and changes nothing outside a
 * string, so a valid document comes back untouched. */
function escapeControlChars(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of raw) {
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      const code = ch.charCodeAt(0);
      out += code < 0x20 ? `\\u${code.toString(16).padStart(4, "0")}` : ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

/** Tool input JSON; empty means no arguments. Throws on invalid JSON.
 * A payload that only fails because of unescaped control characters is repaired rather than rejected, so one
 * multi-line argument cannot end a run. Anything else still throws, so a truncated call is never half-run. */
export function parseArgs(raw: string): unknown {
  const text = raw.trim();
  if (text === "") return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    const repaired = escapeControlChars(text);
    if (repaired !== text) {
      try {
        return JSON.parse(repaired);
      } catch {
        // Still not JSON: report the original failure.
      }
    }
    throw error;
  }
}

export const newCallId = () => `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`;

export type BlobReader = (blobId: string) => Promise<string>;
