import { createHmac } from "node:crypto";
import { FakeCloudflare } from "@flare-cd/cloudflare/testing";
import { ApplicationController, envCredentials, envSecrets } from "@flare-cd/controller";
import { MemorySourceProvider, SourceController } from "@flare-cd/source";
import { MemoryStore } from "@flare-cd/store";
import { describe, expect, test } from "vite-plus/test";
import { createApi, parseTokenList } from "../src/index.ts";

const REPO = "memory://github.com/acme/cf-config";

async function setup() {
  const fake = new FakeCloudflare({ zones: ["example.com"] });
  const git = new MemorySourceProvider();
  await git.commit(REPO, {
    "prod/dns.yaml":
      "apiVersion: cloudflare/v1\nkind: DNSRecord\nmetadata: {name: www}\nspec: {zone: example.com, type: A, content: 192.0.2.1}\n",
  });
  const controller = new ApplicationController({
    store: new MemoryStore(),
    sources: new SourceController({ providers: [git], resolveTtlMs: 0 }),
    credentials: envCredentials({ CLOUDFLARE_API_TOKEN: "t" }),
    secrets: envSecrets({}),
    cloudflare: { fetch: fake.fetch, inventoryTtlMs: 0 },
  });
  const app = createApi({
    controller,
    auth: {
      tokens: parseTokenList("viewer:readonly:r-token,ci:operator:o-token,root:admin:a-token"),
    },
    githubWebhookSecret: "hook-secret",
  });
  const call = (
    method: string,
    path: string,
    token?: string,
    body?: string,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method,
      body,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
  return { fake, controller, call };
}

const applicationYaml = `apiVersion: gitops.cloudflare/v1
kind: Application
metadata: {name: example-prod}
spec:
  source: {repoURL: "${REPO}", path: prod, targetRevision: main}
  destination: {accountId: acc0000000000000000000000000000001}
`;

describe("REST API", () => {
  test("enforces authentication and roles", async () => {
    const { call } = await setup();
    expect((await call("GET", "/api/v1/applications")).status).toBe(401);
    expect((await call("GET", "/api/v1/applications", "wrong")).status).toBe(401);
    expect((await call("GET", "/api/v1/applications", "r-token")).status).toBe(200);
    expect((await call("POST", "/api/v1/applications", "o-token", applicationYaml)).status).toBe(
      403,
    );
    expect(
      (
        await call("POST", "/api/v1/applications", "a-token", applicationYaml, {
          "content-type": "application/yaml",
        })
      ).status,
    ).toBe(201);
    expect((await call("POST", "/api/v1/applications", "a-token", applicationYaml)).status).toBe(
      409,
    );
    expect(
      (await call("POST", "/api/v1/applications/example-prod/sync", "r-token", "{}")).status,
    ).toBe(403);
    expect(await (await call("GET", "/api/v1/whoami", "o-token")).json()).toEqual({
      name: "ci",
      role: "operator",
    });
    expect((await call("GET", "/api/v1/applications/nope", "r-token")).status).toBe(404);
    expect(
      (await call("POST", "/api/v1/applications", "a-token", "kind: Application")).status,
    ).toBe(400);
  });

  test("sync, diff, history and sync-policy flow", async () => {
    const { call, controller, fake } = await setup();
    await call("POST", "/api/v1/applications", "a-token", applicationYaml);
    await controller.idle();

    const diff = (await (
      await call("GET", "/api/v1/applications/example-prod/diff", "r-token")
    ).json()) as { resources: { reason: string }[] };
    expect(diff.resources[0]?.reason).toBe("Missing");

    const sync = await call(
      "POST",
      "/api/v1/applications/example-prod/sync",
      "o-token",
      JSON.stringify({ prune: true }),
      { "content-type": "application/json" },
    );
    expect(sync.status).toBe(200);
    expect(((await sync.json()) as { operation: { phase: string } }).operation.phase).toBe(
      "Succeeded",
    );
    expect(fake.state.dnsRecords.get(fake.zone("example.com").id)).toHaveLength(1);

    const history = (await (
      await call("GET", "/api/v1/applications/example-prod/history", "r-token")
    ).json()) as { entries: { initiatedBy: unknown }[] };
    expect(history.entries[0]?.initiatedBy).toEqual({ username: "ci" });

    const patched = await call(
      "PATCH",
      "/api/v1/applications/example-prod/sync-policy",
      "a-token",
      JSON.stringify({ automated: { selfHeal: true } }),
      {
        "content-type": "application/json",
      },
    );
    expect(
      ((await patched.json()) as { application: { spec: { syncPolicy: { automated: unknown } } } })
        .application.spec.syncPolicy.automated,
    ).toEqual({
      prune: false,
      selfHeal: true,
      allowEmpty: false,
    });
    const deleted = await call(
      "DELETE",
      "/api/v1/applications/example-prod?cascade=true",
      "a-token",
    );
    expect(deleted.status).toBe(200);
    expect(fake.state.dnsRecords.get(fake.zone("example.com").id)).toHaveLength(0);
  });

  test("GitHub webhook requires a valid signature", async () => {
    const { call } = await setup();
    await call("POST", "/api/v1/applications", "a-token", applicationYaml);
    const payload = JSON.stringify({
      ref: "refs/heads/main",
      after: "abc",
      repository: { clone_url: `${REPO}.git` },
    });
    const sign = (body: string) =>
      `sha256=${createHmac("sha256", "hook-secret").update(body).digest("hex")}`;
    expect(
      (
        await call("POST", "/api/v1/webhooks/github", undefined, payload, {
          "x-github-event": "push",
          "x-hub-signature-256": "sha256=00",
        })
      ).status,
    ).toBe(401);
    const ok = await call("POST", "/api/v1/webhooks/github", undefined, payload, {
      "x-github-event": "push",
      "x-hub-signature-256": sign(payload),
    });
    expect(await ok.json()).toEqual({ applications: ["example-prod"] });
  });

  test("a failed cascade delete keeps the Application and answers 409", async () => {
    const { call, controller, fake } = await setup();
    await call("POST", "/api/v1/applications", "a-token", applicationYaml);
    await controller.idle();
    await call("POST", "/api/v1/applications/example-prod/sync", "o-token", "{}");
    expect(fake.state.dnsRecords.get(fake.zone("example.com").id)).toHaveLength(1);
    fake.failNext("DELETE", /dns_records\/.+$/, 400, 10);
    const failed = await call(
      "DELETE",
      "/api/v1/applications/example-prod?cascade=true",
      "a-token",
    );
    expect(failed.status).toBe(409);
    expect(((await failed.json()) as { error: string }).error).toBe("CascadeDeleteFailed");
    expect((await call("GET", "/api/v1/applications/example-prod", "r-token")).status).toBe(200);
    expect(fake.state.dnsRecords.get(fake.zone("example.com").id)).toHaveLength(1);
  });

  test("rejects malformed request bodies with 400 and oversized ones with 413", async () => {
    const { call, controller } = await setup();
    await call("POST", "/api/v1/applications", "a-token", applicationYaml);
    await controller.idle();
    const json = { "content-type": "application/json" };
    const sync = "/api/v1/applications/example-prod/sync";
    const policy = "/api/v1/applications/example-prod/sync-policy";
    const cases: [string, string, string, string][] = [
      ["POST", sync, "o-token", "null"],
      ["POST", sync, "o-token", "[1, 2]"],
      ["POST", sync, "o-token", '{"prune": "yes"}'],
      ["POST", sync, "o-token", '{"revision": 42}'],
      ["POST", sync, "o-token", '{"resources": [{"kind": "DNSRecord"}]}'],
      ["POST", sync, "o-token", "{not json"],
      ["PATCH", policy, "a-token", '{"automated": true}'],
      ["PATCH", policy, "a-token", '{"automated": {"selfHeal": "true"}}'],
      ["PATCH", policy, "a-token", '{"syncOptions": "Validate=false"}'],
      ["PATCH", policy, "a-token", '{"syncOptions": ["Nope=true"]}'],
      ["POST", "/api/v1/webhooks/git", "o-token", '{"repoURL": 1}'],
    ];
    for (const [method, path, token, body] of cases) {
      const response = await call(method, path, token, body, json);
      expect({ body, status: response.status }).toEqual({ body, status: 400 });
    }
    const huge = await call("POST", sync, "o-token", `{"x": "${"a".repeat(1024 * 1024)}"}`, json);
    expect(huge.status).toBe(413);

    // An empty body is a valid "sync everything" request.
    const ok = await call("POST", sync, "o-token", "");
    expect(ok.status).toBe(200);
  });

  test("history and event limits are clamped", async () => {
    const { call, controller } = await setup();
    await call("POST", "/api/v1/applications", "a-token", applicationYaml);
    await controller.idle();
    for (const limit of ["0", "-1", "abc", "1.5", "100000"]) {
      const response = await call(
        "GET",
        `/api/v1/applications/example-prod/events?limit=${limit}`,
        "r-token",
      );
      expect(response.status).toBe(200);
    }
    const one = (await (
      await call("GET", "/api/v1/applications/example-prod/events?limit=1", "r-token")
    ).json()) as { events: unknown[] };
    expect(one.events).toHaveLength(1);
    expect((await call("GET", "/api/v1/applications/missing/history", "r-token")).status).toBe(404);
  });

  test("GitHub webhook is disabled without a secret and ignores other events", async () => {
    const { controller } = await setup();
    const open = createApi({ controller, auth: { tokens: [] } });
    expect((await open.request("/api/v1/webhooks/github", { method: "POST" })).status).toBe(404);

    const { call } = await setup();
    const sign = (body: string) =>
      `sha256=${createHmac("sha256", "hook-secret").update(body).digest("hex")}`;
    const ping = await call("POST", "/api/v1/webhooks/github", undefined, "{}", {
      "x-github-event": "ping",
      "x-hub-signature-256": sign("{}"),
    });
    expect(await ping.json()).toEqual({ ok: true });
    const issue = await call("POST", "/api/v1/webhooks/github", undefined, "{}", {
      "x-github-event": "issues",
      "x-hub-signature-256": sign("{}"),
    });
    expect(await issue.json()).toEqual({ ignored: "issues" });
    const noRepo = await call("POST", "/api/v1/webhooks/github", undefined, "{}", {
      "x-github-event": "push",
      "x-hub-signature-256": sign("{}"),
    });
    expect(noRepo.status).toBe(400);
  });

  test("anonymous role applies only to requests without a token", async () => {
    const { controller } = await setup();
    const app = createApi({
      controller,
      auth: { tokens: parseTokenList("ci:operator:o-token"), anonymousRole: "readonly" },
    });
    expect(await (await app.request("/api/v1/whoami")).json()).toEqual({
      name: "anonymous",
      role: "readonly",
    });
    const wrong = await app.request("/api/v1/whoami", {
      headers: { authorization: "Bearer nope" },
    });
    expect(wrong.status).toBe(401);
    const sync = await app.request("/api/v1/applications/x/sync", { method: "POST" });
    expect(sync.status).toBe(403);
  });

  test("parseTokenList rejects malformed entries", () => {
    expect(parseTokenList(" a:admin:x:y ,\nb:readonly:z ")).toEqual([
      { name: "a", role: "admin", token: "x:y" },
      { name: "b", role: "readonly", token: "z" },
    ]);
    expect(() => parseTokenList("a:root:x")).toThrow(/expected name:role:token/);
    expect(() => parseTokenList("a:admin:")).toThrow();
    // The token itself never appears in the error message.
    expect(() => parseTokenList("a:root:s3cr3t")).not.toThrow(/s3cr3t/);
  });

  test("metrics and health endpoints are public", async () => {
    const { call } = await setup();
    expect(await (await call("GET", "/healthz")).text()).toBe("ok");
    expect(await (await call("GET", "/metrics")).text()).toContain(
      "flarecd_cloudflare_requests_total",
    );
  });
});
