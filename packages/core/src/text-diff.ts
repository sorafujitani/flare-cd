import { stringify } from "yaml";
import { toJson } from "./json.ts";

export interface DiffLine {
  type: "context" | "add" | "remove";
  text: string;
}

/** Renders a normalized state as stable YAML for human-facing diffs. */
export function toYaml(value: unknown): string {
  if (value === undefined || value === null) return "";
  return stringify(toJson(value), { sortMapEntries: true, lineWidth: 0 });
}

/** Line diff based on the longest common subsequence (inputs are small). */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === "" ? [] : after.replace(/\n$/, "").split("\n");
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () =>
    Array.from<number>({ length: m + 1 }).fill(0),
  );
  for (let i = n - 1; i >= 0; i--) {
    const row = lcs[i] as number[];
    const below = lcs[i + 1] as number[];
    for (let j = m - 1; j >= 0; j--) {
      row[j] =
        a[i] === b[j]
          ? (below[j + 1] as number) + 1
          : Math.max(below[j] as number, row[j + 1] as number);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push({ type: "context", text: a[i] as string });
      i++;
      j++;
    } else if ((lcs[i + 1]?.[j] ?? 0) >= (lcs[i]?.[j + 1] ?? 0)) {
      lines.push({ type: "remove", text: a[i++] as string });
    } else {
      lines.push({ type: "add", text: b[j++] as string });
    }
  }
  while (i < n) lines.push({ type: "remove", text: a[i++] as string });
  while (j < m) lines.push({ type: "add", text: b[j++] as string });
  return lines;
}

/** Unified diff text (live → desired) with `context` lines around each hunk. */
export function unifiedDiff(
  live: unknown,
  desired: unknown,
  options: { context?: number; fromLabel?: string; toLabel?: string } = {},
): string {
  const context = options.context ?? 3;
  const lines = diffLines(toYaml(live), toYaml(desired));
  if (!lines.some((line) => line.type !== "context")) return "";
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    if (line.type === "context") return;
    for (
      let k = Math.max(0, index - context);
      k <= Math.min(lines.length - 1, index + context);
      k++
    )
      keep.add(k);
  });
  const out = [`--- ${options.fromLabel ?? "live"}`, `+++ ${options.toLabel ?? "desired"}`];
  let previous = -1;
  lines.forEach((line, index) => {
    if (!keep.has(index)) return;
    if (previous !== -1 && index !== previous + 1) out.push("@@");
    const prefix = line.type === "add" ? "+" : line.type === "remove" ? "-" : " ";
    out.push(`${prefix} ${line.text}`);
    previous = index;
  });
  return `${out.join("\n")}\n`;
}
