import { isPlainObject, toJson, type Json } from "./json.ts";
import type { FieldChange } from "./status.ts";

function escapePointer(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function unescapePointer(segment: string): string {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

/**
 * Field-level structural diff of two normalized states. `desired` is the target,
 * `live` the current value, so `from` is live and `to` is desired.
 */
export function diffJson(desired: unknown, live: unknown): FieldChange[] {
  const changes: FieldChange[] = [];
  walk(toJson(desired), toJson(live), "", changes);
  return changes;
}

function walk(desired: Json, live: Json, path: string, changes: FieldChange[]): void {
  if (isPlainObject(desired) && isPlainObject(live)) {
    const keys = new Set([...Object.keys(desired), ...Object.keys(live)]);
    for (const key of [...keys].sort()) {
      const child = `${path}/${escapePointer(key)}`;
      const d = desired[key];
      const l = live[key];
      if (d === undefined && l !== undefined) changes.push({ path: child, op: "remove", from: l });
      else if (d !== undefined && l === undefined) changes.push({ path: child, op: "add", to: d });
      else if (d !== undefined && l !== undefined) walk(d, l, child, changes);
    }
    return;
  }
  if (Array.isArray(desired) && Array.isArray(live)) {
    const length = Math.max(desired.length, live.length);
    for (let i = 0; i < length; i++) {
      const child = `${path}/${i}`;
      if (i >= desired.length) changes.push({ path: child, op: "remove", from: live[i] as Json });
      else if (i >= live.length) changes.push({ path: child, op: "add", to: desired[i] as Json });
      else walk(desired[i] as Json, live[i] as Json, child, changes);
    }
    return;
  }
  if (JSON.stringify(desired) !== JSON.stringify(live)) {
    changes.push({ path: path || "/", op: "replace", from: live, to: desired });
  }
}

/** Returns a deep copy of `value` with the given JSON pointers removed. */
export function removePointers(value: Json, pointers: readonly string[]): Json {
  let result = toJson(value);
  for (const pointer of pointers) result = removePointer(result, pointer);
  return result;
}

function removePointer(value: Json, pointer: string): Json {
  if (pointer === "" || pointer === "/") return null;
  const segments = pointer.split("/").slice(1).map(unescapePointer);
  return removeAt(value, segments);
}

function removeAt(value: Json, segments: string[]): Json {
  const [head, ...rest] = segments;
  if (head === undefined) return value;
  if (Array.isArray(value)) {
    if (head === "*") return value.map((item) => (rest.length === 0 ? item : removeAt(item, rest)));
    const index = Number(head);
    if (!Number.isInteger(index) || index < 0 || index >= value.length) return value;
    if (rest.length === 0) return value.filter((_, i) => i !== index);
    return value.map((item, i) => (i === index ? removeAt(item, rest) : item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, Json> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === head || head === "*") {
        if (rest.length === 0) continue;
        out[key] = removeAt(item, rest);
      } else {
        out[key] = item;
      }
    }
    return out;
  }
  return value;
}
