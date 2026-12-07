export type JsonPrimitive = string | number | boolean | null;
export type Json = JsonPrimitive | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Converts arbitrary values into canonical JSON: drops `undefined`, sorts
 * object keys and converts non-finite numbers to null. Every comparison in the
 * diff engine runs on canonical JSON so key order never produces drift.
 */
export function toJson(value: unknown): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((item) => toJson(item));
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const out: JsonObject = {};
    for (const key of Object.keys(value).sort()) {
      // SAFETY: `value` is a non-array object and `key` one of its own keys.
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined) continue;
      out[key] = toJson(item);
    }
    return out;
  }
  return null;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(toJson(value));
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

/** Removes keys whose value is null/undefined, recursively for objects. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => compact(v)) as T;
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === null || item === undefined) continue;
      out[key] = compact(item);
    }
    return out as T;
  }
  return value;
}

/**
 * Projects `live` onto the shape of `desired`: only keys present in desired are
 * kept (recursively for nested objects). Used for API objects where the
 * provider adds server-side defaults that the user never declared, so those
 * fields stay unmanaged instead of showing up as perpetual drift.
 */
export function projectOnto(live: unknown, desired: unknown): Json {
  if (isPlainObject(desired) && isPlainObject(live)) {
    const out: JsonObject = {};
    for (const key of Object.keys(desired).sort()) {
      if (key in live && live[key] !== undefined) out[key] = projectOnto(live[key], desired[key]);
    }
    return out;
  }
  if (Array.isArray(desired) && Array.isArray(live)) {
    return live.map((item: unknown, index) =>
      index < desired.length ? projectOnto(item, desired[index]) : toJson(item),
    );
  }
  return toJson(live);
}

/** Sorts an array by the canonical JSON representation of each element. */
export function sortCanonical<T>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const x = stableStringify(a);
    const y = stableStringify(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

export function sortBy<T>(items: readonly T[], key: (item: T) => string | number): T[] {
  return [...items].sort((a, b) => {
    const x = key(a);
    const y = key(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

const encoder = new TextEncoder();

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  // SAFETY: WebCrypto copies the input; the narrower buffer type is only
  // required by the TypeScript lib, not by the runtime.
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashJson(value: unknown): Promise<string> {
  return sha256Hex(stableStringify(value));
}
