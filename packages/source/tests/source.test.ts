import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseApplication } from "@flare-cd/core";
import { afterAll, describe, expect, test } from "vite-plus/test";
import {
  MemorySourceProvider,
  SourceController,
  globToRegExp,
  loadManifests,
} from "../src/index.ts";
import { GitCliSourceProvider, LocalDirectorySourceProvider } from "../src/node/index.ts";

const dns = (name: string) =>
  `apiVersion: cloudflare/v1\nkind: DNSRecord\nmetadata: {name: ${name}}\nspec: {zone: example.com, type: A, content: 192.0.2.1}\n`;

const app = (repoURL: string, path = "configs/prod") =>
  parseApplication({
    apiVersion: "gitops.cloudflare/v1",
    kind: "Application",
    metadata: { name: "example" },
    spec: {
      source: { repoURL, path, targetRevision: "main", directory: { exclude: ["drafts/**"] } },
      destination: { accountId: "a" },
    },
  });

describe("loader", () => {
  test("globs", () => {
    expect(globToRegExp("drafts/**").test("drafts/a/b.yaml")).toBe(true);
    expect(globToRegExp("*.yaml").test("a/b.yaml")).toBe(false);
    expect(globToRegExp("**/x.yaml").test("x.yaml")).toBe(true);
  });

  test("skips hidden, underscore and excluded files", async () => {
    const provider = new MemorySourceProvider();
    const sha = await provider.commit("memory://repo", {
      "configs/prod/dns.yaml": dns("www"),
      "configs/prod/nested/more.yml": dns("api"),
      "configs/prod/_helpers.yaml": "not: a manifest",
      "configs/prod/drafts/wip.yaml": dns("wip"),
      "configs/prod/README.md": "#",
      "configs/stg/dns.yaml": dns("stg"),
    });
    const snapshot = await provider.open("memory://repo", sha);
    const { manifests, errors } = await loadManifests(snapshot, {
      path: "configs/prod",
      exclude: ["drafts/**"],
    });
    expect(errors).toEqual([]);
    expect(manifests.map((m) => m.metadata.name).sort()).toEqual(["api", "www"]);
  });
});

describe("SourceController", () => {
  test("caches resolution until invalidated", async () => {
    const provider = new MemorySourceProvider();
    const controller = new SourceController({ providers: [provider], resolveTtlMs: 60_000 });
    const first = await provider.commit("memory://repo", { "configs/prod/dns.yaml": dns("www") });
    expect((await controller.render(app("memory://repo"))).revision).toBe(first);
    const second = await provider.commit("memory://repo", { "configs/prod/dns.yaml": dns("www2") });
    expect((await controller.render(app("memory://repo"))).revision).toBe(first);
    controller.invalidate("memory://repo");
    const rendered = await controller.render(app("memory://repo"));
    expect(rendered.revision).toBe(second);
    expect(rendered.manifests[0]?.metadata.name).toBe("www2");
  });
});

describe("node providers", () => {
  const dir = mkdtempSync(join(tmpdir(), "flare-cd-source-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("git CLI provider resolves branches and reads files at a commit", async () => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "configs/prod"), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    writeFileSync(join(repo, "configs/prod/dns.yaml"), dns("www"));
    git("add", ".");
    git("commit", "--quiet", "-m", "one");
    const sha1 = git("rev-parse", "HEAD");

    const provider = new GitCliSourceProvider({
      cacheDir: join(dir, "cache"),
      schemes: ["file://"],
    });
    const controller = new SourceController({ providers: [provider], resolveTtlMs: 0 });
    const url = `file://${repo}`;
    expect((await controller.render(app(url))).revision).toBe(sha1);

    writeFileSync(join(repo, "configs/prod/dns.yaml"), dns("www-v2"));
    git("commit", "--quiet", "-am", "two");
    const rendered = await controller.render(app(url));
    expect(rendered.revision).toBe(git("rev-parse", "HEAD"));
    expect(rendered.manifests[0]?.metadata.name).toBe("www-v2");
    // Older commits stay readable.
    const old = await controller.snapshot(url, sha1);
    expect(new TextDecoder().decode(await old.readFile("configs/prod/dns.yaml"))).toContain(
      "name: www}",
    );
  });

  test("local directory provider fingerprints content", async () => {
    const root = join(dir, "local");
    mkdirSync(join(root, "configs/prod"), { recursive: true });
    writeFileSync(join(root, "configs/prod/dns.yaml"), dns("www"));
    const provider = new LocalDirectorySourceProvider();
    const rev1 = await provider.resolve(`file://${root}`);
    writeFileSync(join(root, "configs/prod/dns.yaml"), dns("changed-name"));
    expect(await provider.resolve(`file://${root}`)).not.toBe(rev1);
  });
});
