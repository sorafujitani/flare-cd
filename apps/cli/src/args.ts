import { parseArgs } from "node:util";

/** Invalid command line; printed without a stack trace. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

const options = {
  output: { type: "string", short: "o" },
  file: { type: "string", short: "f" },
  server: { type: "string" },
  token: { type: "string" },
  upsert: { type: "boolean" },
  cascade: { type: "boolean" },
  prune: { type: "string" },
  "dry-run": { type: "boolean" },
  revision: { type: "string" },
  resource: { type: "string", multiple: true },
  refresh: { type: "boolean" },
  hard: { type: "boolean" },
  "exit-code": { type: "boolean" },
  auto: { type: "string" },
  "self-heal": { type: "string" },
  root: { type: "string" },
  zone: { type: "string", multiple: true },
  help: { type: "boolean", short: "h" },
} as const;

/**
 * Flags that accept an optional `true|false` value: `--prune` is a switch for
 * `sync` and a setting for `set` (`--prune=false`). `parseArgs` has no
 * optional-value type, so a bare flag is rewritten to `--flag=true`.
 */
const optionalBooleans = new Set(["--prune", "--auto", "--self-heal"]);

function expandOptionalBooleans(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const next = argv[i + 1];
    if (optionalBooleans.has(arg)) {
      if (next === "true" || next === "false") {
        out.push(`${arg}=${next}`);
        i++;
      } else out.push(`${arg}=true`);
    } else out.push(arg);
  }
  return out;
}

/** Parses an optional `true|false` flag value. */
export function parseBool(value: string | undefined, flag: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === "true" || value === "") return true;
  if (value === "false") return false;
  throw new UsageError(`--${flag} must be true or false`);
}

/** Parses `Kind/name` (names may contain `/`). */
export function parseResourceRef(value: string): { kind: string; name: string } {
  const [kind, ...rest] = value.split("/");
  const name = rest.join("/");
  if (!kind || !name) throw new UsageError(`--resource must look like Kind/name, got ${value}`);
  return { kind, name };
}

/** Parses `cfops` arguments; invalid flags become a `UsageError`. */
export function parseCli(argv: readonly string[]) {
  try {
    return parseArgs({ args: expandOptionalBooleans(argv), allowPositionals: true, options });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

export type CliValues = ReturnType<typeof parseCli>["values"];
