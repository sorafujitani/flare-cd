import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApi } from "@flare-cd/api";
import {
  ApplicationController,
  bootstrapApplications,
  envCredentials,
  envSecrets,
} from "@flare-cd/controller";
import { createLogger, errorMessage, type Logger } from "@flare-cd/core";
import { GitHubSourceProvider, SourceController, type SourceProvider } from "@flare-cd/source";
import { GitCliSourceProvider, LocalDirectorySourceProvider } from "@flare-cd/source/node";
import { openSqliteStore } from "@flare-cd/store/node";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import packageJson from "../package.json" with { type: "json" };
import { readApplicationManifests, rewriteForDemo } from "./bootstrap.ts";
import { loadConfig, type ServerConfig } from "./config.ts";

/** Demo-only wiring: an in-memory Cloudflare API and the bundled example repository. */
interface Demo {
  fetch: typeof fetch;
  accountId: string;
  exampleRepo: string;
}

async function startDemo(env: Record<string, string | undefined>, logger: Logger): Promise<Demo> {
  // Loaded on demand so the fake API is never part of a production code path.
  const { FakeCloudflare } = await import("@flare-cd/cloudflare/testing");
  const fake = new FakeCloudflare({ zones: ["example.com"] });
  env.CLOUDFLARE_API_TOKEN = "demo-token";
  env.API_KEY ??= "demo-secret";
  logger.warn("DEMO MODE: using an in-memory fake Cloudflare API; nothing is sent to Cloudflare");
  return {
    fetch: fake.fetch,
    accountId: fake.accountId,
    exampleRepo: resolve(import.meta.dirname, "../../../examples/cf-config"),
  };
}

function sourceProviders(config: ServerConfig): SourceProvider[] {
  return [
    ...(config.allowLocalSources ? [new LocalDirectorySourceProvider()] : []),
    // The GitHub API provider avoids a local clone when a token is available.
    ...(config.githubToken ? [new GitHubSourceProvider({ token: config.githubToken })] : []),
    new GitCliSourceProvider({ cacheDir: config.gitCacheDir, token: config.gitToken }),
  ];
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    level: config.logLevel,
    pretty: config.logPretty,
    fields: { component: "flare-cd" },
  });
  const env: Record<string, string | undefined> = { ...process.env };
  const demo = config.demo ? await startDemo(env, logger) : undefined;
  const store = await openSqliteStore(config.database);

  const controller = new ApplicationController({
    store,
    sources: new SourceController({ providers: sourceProviders(config) }),
    credentials: envCredentials(env),
    secrets: envSecrets(env),
    cloudflare: { fetch: demo?.fetch, artifactHosts: config.artifactHosts },
    logger,
    reconcileIntervalMs: config.reconcileIntervalMs,
    tickIntervalMs: config.tickIntervalMs,
    selfHealBackoffMs: config.selfHealBackoffMs,
    appConcurrency: config.appConcurrency,
    shard: config.shard,
  });

  const applicationPaths =
    demo && config.applicationPaths.length === 0
      ? [join(demo.exampleRepo, "apps")]
      : config.applicationPaths;
  if (applicationPaths.length > 0) {
    let manifests = await readApplicationManifests(applicationPaths);
    if (demo) {
      const target = { repoURL: `file://${demo.exampleRepo}`, accountId: demo.accountId };
      manifests = manifests.map((m) => rewriteForDemo(m, target));
    }
    const names = await bootstrapApplications(controller, manifests);
    logger.info("bootstrapped applications", { applications: names });
  }

  const app = new Hono();
  app.route(
    "/",
    createApi({
      controller,
      auth: { tokens: config.tokens, anonymousRole: config.anonymousRole },
      githubWebhookSecret: config.githubWebhookSecret,
      version: packageJson.version,
      logger,
    }),
  );
  if (existsSync(join(config.uiDir, "index.html"))) {
    app.use("/*", serveStatic({ root: config.uiDir }));
    // Single-page app fallback for client-side routes.
    app.get("*", serveStatic({ root: config.uiDir, path: "index.html" }));
  } else {
    logger.warn("UI bundle not found; serving API only", { uiDir: config.uiDir });
  }

  if (config.tokens.length === 0 && !config.anonymousRole) {
    logger.warn("no API tokens configured (FLARECD_TOKENS); the API will reject every request");
  }

  controller.start();
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    logger.info("listening", {
      url: `http://${info.address === "0.0.0.0" ? "localhost" : info.address}:${info.port}`,
    });
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("shutting down", { signal });
    server.close();
    try {
      await controller.stop();
      await store.close();
    } catch (error) {
      logger.error("shutdown failed", { error: errorMessage(error) });
      process.exitCode = 1;
    }
    process.exit();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
