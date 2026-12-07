import { describe, expect, test } from "vite-plus/test";
import { UsageError, parseBool, parseCli, parseResourceRef } from "../src/args.ts";

describe("parseCli", () => {
  test("a bare --prune is a switch, --prune=false or --prune false a setting", () => {
    expect(parseCli(["app", "sync", "x", "--prune"]).values.prune).toBe("true");
    expect(parseCli(["app", "sync", "x", "--prune", "--dry-run"]).values).toMatchObject({
      prune: "true",
      "dry-run": true,
    });
    expect(parseCli(["app", "set", "x", "--prune=false"]).values.prune).toBe("false");
    const spaced = parseCli(["app", "set", "x", "--self-heal", "false", "--auto"]);
    expect(spaced.values).toMatchObject({ "self-heal": "false", auto: "true" });
    expect(spaced.positionals).toEqual(["app", "set", "x"]);
  });

  test("unknown or incomplete flags are usage errors", () => {
    expect(() => parseCli(["app", "list", "--nope"])).toThrow(UsageError);
    expect(() => parseCli(["app", "sync", "x", "--revision"])).toThrow(UsageError);
  });
});

describe("flag values", () => {
  test("parseBool", () => {
    expect(parseBool(undefined, "auto")).toBeUndefined();
    expect(parseBool("true", "auto")).toBe(true);
    expect(parseBool("false", "auto")).toBe(false);
    expect(() => parseBool("yes", "auto")).toThrow(/--auto must be true or false/);
  });

  test("parseResourceRef keeps slashes in names", () => {
    expect(parseResourceRef("Ruleset/waf/custom")).toEqual({ kind: "Ruleset", name: "waf/custom" });
    expect(() => parseResourceRef("DNSRecord")).toThrow(UsageError);
    expect(() => parseResourceRef("DNSRecord/")).toThrow(UsageError);
  });
});
