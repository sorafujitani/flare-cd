import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, test } from "vite-plus/test";
import { validateDirectory } from "../src/validate.ts";

const examples = resolve(import.meta.dirname, "../../../examples/cf-config");
const dir = mkdtempSync(join(tmpdir(), "flare-cd-validate-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("bundled examples are valid", async () => {
  for (const path of [
    "configs/prod/example.com",
    "configs/prod/shared",
    "configs/stg/example.com",
  ]) {
    const result = await validateDirectory({ root: examples, path, zones: ["example.com"] });
    expect(result.errors).toEqual([]);
    expect(result.resources.length).toBeGreaterThan(0);
  }
});

test("reports schema errors, unknown kinds and forbidden zones", async () => {
  mkdirSync(join(dir, "configs"), { recursive: true });
  writeFileSync(
    join(dir, "configs/bad.yaml"),
    [
      "apiVersion: cloudflare/v1\nkind: DNSRecord\nmetadata: {name: a}\nspec: {zone: example.com, type: CNAME}",
      "apiVersion: cloudflare/v1\nkind: Nope\nmetadata: {name: b}\nspec: {}",
      "apiVersion: cloudflare/v1\nkind: DNSRecord\nmetadata: {name: c}\nspec: {zone: other.com, type: A, content: 192.0.2.1}",
    ].join("\n---\n"),
  );
  const result = await validateDirectory({ root: dir, path: "configs", zones: ["example.com"] });
  expect(result.errors.map((e) => e.name)).toEqual(["a", "b", "c"]);
  expect(result.errors[2]?.message).toContain("not allowed");
});
