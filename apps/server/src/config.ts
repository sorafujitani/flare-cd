import { join, resolve } from "node:path";
import { parseTokenList, type ApiToken } from "@flare-cd/api";
import { parseDuration, type LogLevel, type Role } from "@flare-cd/core";

export interface ServerConfig {
  port: number;
  host: string;
  dataDir: string;
  /** SQLite file, or `:memory:`. */
  database: string;
  gitCacheDir: string;
  /** Application manifests (files or directories) upserted at startup. */
  applicationPaths: string[];
  reconcileIntervalMs: number;
  tickIntervalMs: number;
  selfHealBackoffMs: number;
  appConcurrency: number;
  tokens: ApiToken[];
  anonymousRole: Role | null;
  githubWebhookSecret?: string;
  githubToken?: string;
  gitToken?: string;
  artifactHosts: string[];
  /**
   * Allows `file://` and absolute-path repository URLs. Off by default outside
   * demo mode because any admin could otherwise point an Application at a
   * directory on the controller host.
   */
  allowLocalSources: boolean;
  shard?: { index: number; total: number };
  uiDir: string;
  logLevel: LogLevel;
  logPretty: boolean;
  /** Runs against an in-memory fake Cloudflare API with the bundled example repository. */
  demo: boolean;
}

const logLevels: readonly string[] = ["debug", "info", "warn", "error"] satisfies LogLevel[];
const isLogLevel = (value: string): value is LogLevel => logLevels.includes(value);

function flag(value: string | undefined): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new Error(`expected true/false (or 1/0), got ${value}`);
}

function role(value: string | undefined): Role | null {
  if (!value || value === "none") return null;
  if (value === "readonly" || value === "operator" || value === "admin") return value;
  throw new Error(`invalid FLARECD_ANONYMOUS_ROLE ${value}`);
}

function shard(value: string | undefined): ServerConfig["shard"] {
  if (!value) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) throw new Error(`FLARECD_SHARD must look like 0/3, got ${value}`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total < 1 || index >= total) throw new Error(`invalid shard ${value}`);
  return { index, total };
}

function integer(name: string, value: string | undefined, fallback: number, min: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}`);
  return n;
}

function logLevel(value: string | undefined): LogLevel {
  if (value === undefined || value === "") return "info";
  if (isLogLevel(value)) return value;
  throw new Error(`FLARECD_LOG_LEVEL must be one of ${logLevels.join(", ")}`);
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[,\n]/)
    .map((v) => v.trim())
    .filter(Boolean);
}

/** Reads the server configuration from environment variables (see README). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const demo = flag(env.FLARECD_DEMO) ?? false;
  const dataDir = resolve(env.FLARECD_DATA_DIR ?? "data");
  const tokens = parseTokenList(env.FLARECD_TOKENS);
  return {
    port: integer("PORT", env.PORT, 8080, 0),
    host: env.HOST ?? "0.0.0.0",
    dataDir,
    database: env.FLARECD_DB ?? (demo ? ":memory:" : join(dataDir, "flare-cd.db")),
    gitCacheDir: env.FLARECD_GIT_CACHE ?? join(dataDir, "git"),
    applicationPaths: list(env.FLARECD_APPS),
    reconcileIntervalMs: parseDuration(env.FLARECD_RECONCILE_INTERVAL ?? (demo ? "30s" : "3m")),
    tickIntervalMs: parseDuration(env.FLARECD_TICK_INTERVAL ?? "10s"),
    selfHealBackoffMs: parseDuration(env.FLARECD_SELF_HEAL_BACKOFF ?? "5s"),
    appConcurrency: integer("FLARECD_APP_CONCURRENCY", env.FLARECD_APP_CONCURRENCY, 4, 1),
    tokens,
    // Without configured tokens the API is open only in demo mode.
    anonymousRole: role(
      env.FLARECD_ANONYMOUS_ROLE ?? (demo && tokens.length === 0 ? "admin" : "none"),
    ),
    githubWebhookSecret: env.FLARECD_GITHUB_WEBHOOK_SECRET || undefined,
    githubToken: env.GITHUB_TOKEN || undefined,
    gitToken: env.FLARECD_GIT_TOKEN || env.GITHUB_TOKEN || undefined,
    artifactHosts: list(env.FLARECD_ARTIFACT_HOSTS),
    allowLocalSources: flag(env.FLARECD_ALLOW_LOCAL_SOURCES) ?? demo,
    shard: shard(env.FLARECD_SHARD),
    uiDir: resolve(env.FLARECD_UI_DIR ?? join(import.meta.dirname, "../../ui/dist")),
    logLevel: logLevel(env.FLARECD_LOG_LEVEL),
    logPretty: env.FLARECD_LOG_FORMAT === "pretty" || (demo && env.FLARECD_LOG_FORMAT !== "json"),
    demo,
  };
}
