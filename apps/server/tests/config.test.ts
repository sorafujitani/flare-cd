import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vite-plus/test";
import { readApplicationManifests, rewriteForDemo } from "../src/bootstrap.ts";
import { loadConfig } from "../src/config.ts";

const tmp = mkdtempSync(join(tmpdir(), "flare-cd-server-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("loadConfig", () => {
  test("production defaults require tokens and disable local sources", () => {
    const config = loadConfig({});
    expect(config).toMatchObject({
      port: 8080,
      demo: false,
      anonymousRole: null,
      allowLocalSources: false,
      reconcileIntervalMs: 180_000,
      appConcurrency: 4,
      logLevel: "info",
      logPretty: false,
    });
    expect(config.database).toMatch(/flare-cd\.db$/);
  });

  test("demo mode is open, in-memory and allows the local example repository", () => {
    const config = loadConfig({ FLARECD_DEMO: "1" });
    expect(config).toMatchObject({
      demo: true,
      database: ":memory:",
      anonymousRole: "admin",
      allowLocalSources: true,
      reconcileIntervalMs: 30_000,
      logPretty: true,
    });
    // Configured tokens turn anonymous access off even in demo mode.
    expect(loadConfig({ FLARECD_DEMO: "true", FLARECD_TOKENS: "me:admin:x" }).anonymousRole).toBe(
      null,
    );
    expect(loadConfig({ FLARECD_DEMO: "1", FLARECD_ALLOW_LOCAL_SOURCES: "false" })).toMatchObject({
      allowLocalSources: false,
    });
  });

  test("rejects invalid values instead of silently using NaN or defaults", () => {
    expect(() => loadConfig({ PORT: "http" })).toThrow(/PORT/);
    expect(() => loadConfig({ FLARECD_APP_CONCURRENCY: "0" })).toThrow(/FLARECD_APP_CONCURRENCY/);
    expect(() => loadConfig({ FLARECD_LOG_LEVEL: "verbose" })).toThrow(/FLARECD_LOG_LEVEL/);
    expect(() => loadConfig({ FLARECD_SHARD: "3/3" })).toThrow(/shard/);
    expect(() => loadConfig({ FLARECD_ANONYMOUS_ROLE: "root" })).toThrow(/ANONYMOUS_ROLE/);
    expect(() => loadConfig({ FLARECD_DEMO: "yes" })).toThrow(/true\/false/);
    expect(() => loadConfig({ FLARECD_RECONCILE_INTERVAL: "soon" })).toThrow(/duration/);
  });

  test("parses lists and shards", () => {
    const config = loadConfig({
      FLARECD_APPS: "a.yaml, b\nc",
      FLARECD_ARTIFACT_HOSTS: "releases.example.com,",
      FLARECD_SHARD: "1/3",
      FLARECD_GIT_TOKEN: "",
      GITHUB_TOKEN: "gh",
    });
    expect(config.applicationPaths).toEqual(["a.yaml", "b", "c"]);
    expect(config.artifactHosts).toEqual(["releases.example.com"]);
    expect(config.shard).toEqual({ index: 1, total: 3 });
    expect(config.gitToken).toBe("gh");
  });
});

describe("bootstrap manifests", () => {
  test("reads only Application documents from files and directories", async () => {
    writeFileSync(
      join(tmp, "a.yaml"),
      "kind: Application\nmetadata: {name: a}\n---\nkind: DNSRecord\n---\n# empty\n",
    );
    writeFileSync(join(tmp, "b.json"), '{"kind": "Application", "metadata": {"name": "b"}}');
    writeFileSync(join(tmp, "notes.txt"), "kind: Application");
    const manifests = await readApplicationManifests([tmp]);
    expect(manifests.map((m) => (m.metadata as { name: string }).name)).toEqual(["a", "b"]);
  });

  test("reports YAML syntax errors with the file name", async () => {
    const file = join(tmp, "broken.yml");
    writeFileSync(file, "kind: [Application\n");
    await expect(readApplicationManifests([file])).rejects.toThrow(/broken\.yml/);
  });

  test("demo rewrite replaces repository and account without mutating the input", () => {
    const manifest = {
      kind: "Application",
      spec: {
        source: { repoURL: "https://github.com/o/r", path: "p" },
        destination: { accountId: "real", zones: ["example.com"] },
      },
    };
    const rewritten = rewriteForDemo(manifest, { repoURL: "file:///repo", accountId: "fake" });
    expect(rewritten.spec).toEqual({
      source: { repoURL: "file:///repo", path: "p" },
      destination: { accountId: "fake", zones: ["example.com"] },
    });
    expect(manifest.spec.source.repoURL).toBe("https://github.com/o/r");
    const invalid = { kind: "Application", spec: "nope" };
    expect(rewriteForDemo(invalid, { repoURL: "x", accountId: "y" })).toBe(invalid);
  });
});
