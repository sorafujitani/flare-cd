import { describe, expect, test } from "vite-plus/test";
import { FlareCdApiError, FlareCdClient, validateServer } from "../src/index.ts";

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function recorder(response: () => Response) {
  const calls: Recorded[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    calls.push({
      url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? "GET",
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return Promise.resolve(response());
  };
  return { calls, fetch };
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

describe("validateServer", () => {
  test("accepts same-origin and http(s) URLs, keeping a path prefix", () => {
    expect(validateServer("")).toBe("");
    expect(validateServer("https://cd.example.com/")).toBe("https://cd.example.com");
    expect(validateServer("http://localhost:8080/flare-cd//")).toBe(
      "http://localhost:8080/flare-cd",
    );
  });

  test("rejects URLs that could leak the token elsewhere", () => {
    expect(() => validateServer("cd.example.com")).toThrow(/invalid/);
    expect(() => validateServer("ftp://cd.example.com")).toThrow(/http\(s\)/);
    expect(() => validateServer("https://user:pw@cd.example.com")).toThrow(/credentials/);
    expect(() => validateServer("https://cd.example.com/?next=https://evil")).toThrow(/query/);
    expect(() => validateServer("https://cd.example.com/#x")).toThrow(/fragment/);
  });
});

describe("FlareCdClient", () => {
  test("sends the bearer token and encodes application names", async () => {
    const { calls, fetch } = recorder(() => json({ application: {}, status: undefined }));
    const client = new FlareCdClient({ server: "https://cd.example.com", token: "t0k", fetch });
    await client.getApplication("a/b c");
    expect(calls[0]).toMatchObject({
      url: "https://cd.example.com/api/v1/applications/a%2Fb%20c",
      method: "GET",
      headers: { authorization: "Bearer t0k", accept: "application/json" },
    });
  });

  test("omits the authorization header without a token", async () => {
    const { calls, fetch } = recorder(() => json({ name: "anonymous", role: "readonly" }));
    await new FlareCdClient({ server: "", fetch }).whoami();
    expect(calls[0]?.url).toBe("/api/v1/whoami");
    expect(calls[0]?.headers.authorization).toBeUndefined();
  });

  test("sends YAML text as-is and objects as JSON", async () => {
    const { calls, fetch } = recorder(() => json({ application: {} }, 201));
    const client = new FlareCdClient({ server: "", fetch });
    await client.createApplication("kind: Application\n", { upsert: true });
    await client.createApplication({
      apiVersion: "gitops.cloudflare/v1",
      kind: "Application",
      metadata: { name: "x" },
      spec: { source: { repoURL: "https://github.com/o/r" }, destination: { accountId: "a" } },
    });
    expect(calls[0]).toMatchObject({
      url: "/api/v1/applications?upsert=true",
      method: "POST",
      headers: { "content-type": "application/yaml" },
      body: "kind: Application\n",
    });
    expect(calls[1]?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(calls[1]?.body ?? "")).toMatchObject({ metadata: { name: "x" } });
  });

  test("unwraps list and operation envelopes", async () => {
    const operation = { id: "op", phase: "Succeeded", resources: [] };
    const responses = [json({ items: [{ application: { metadata: { name: "a" } } }] })];
    responses.push(json({ operation }));
    const { calls, fetch } = recorder(() => responses.shift() ?? json({}));
    const client = new FlareCdClient({ server: "", fetch });
    expect(await client.listApplications()).toHaveLength(1);
    expect(await client.sync("a", { dryRun: true })).toEqual(operation);
    expect(JSON.parse(calls[1]?.body ?? "")).toEqual({ dryRun: true });
  });

  test("maps error responses to FlareCdApiError", async () => {
    const client = new FlareCdClient({
      server: "",
      fetch: recorder(() => json({ error: "NotFound", message: "application x not found" }, 404))
        .fetch,
    });
    const error = await client.getApplication("x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FlareCdApiError);
    expect(error).toMatchObject({
      status: 404,
      code: "NotFound",
      message: "application x not found",
    });
  });

  test("tolerates non-JSON error bodies from proxies", async () => {
    const html = `<html>${"x".repeat(1000)}</html>`;
    const client = new FlareCdClient({
      server: "",
      fetch: recorder(() => new Response(html, { status: 502 })).fetch,
    });
    const error = await client.whoami().catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 502, code: "HttpError" });
    expect((error as Error).message.length).toBeLessThanOrEqual(200);
  });
});
