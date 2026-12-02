import { jsonClone } from "../../shared/json.js";

/** Deep-clone a payload, truncating every string to maxChars and stripping
 * keys that commonly carry secrets. Applied before anything leaves the
 * process — the journal stays complete, exports stay bounded. */
export function redactPayload(value: unknown, maxChars: number): unknown {
  const cloned = jsonClone(value);
  return scrub(cloned, maxChars, 0);
}

const SENSITIVE_KEYS = /^(secret|password|token|apikey|api_key|authorization|auth|credential)/i;

function scrub(value: unknown, maxChars: number, depth: number): unknown {
  if (depth > 8) return "[max-depth]";
  if (typeof value === "string") {
    return value.length > maxChars ? `${value.slice(0, maxChars)}…[truncated]` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => scrub(item, maxChars, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEYS.test(key) ? "[redacted]" : scrub(entry, maxChars, depth + 1);
    }
    return out;
  }
  return value;
}
