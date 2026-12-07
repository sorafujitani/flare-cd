#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { FlareCdApiError, FlareCdClient } from "@flare-cd/client";
import { UsageError, parseBool, parseCli, parseResourceRef, type CliValues } from "./args.ts";
import {
  color,
  formatApp,
  formatAppList,
  formatDiff,
  formatHistory,
  statusSummary,
  table,
} from "./format.ts";
import { validateDirectory } from "./validate.ts";

const usage = `cfops - flare-cd command line

Usage:
  cfops app list [-o wide|json]
  cfops app get <name> [-o json] [--refresh] [--hard]
  cfops app create -f <application.yaml> [--upsert]
  cfops app delete <name> [--cascade]
  cfops app sync <name> [--prune] [--dry-run] [--revision <rev>] [--resource Kind/name ...]
  cfops app refresh <name> [--hard]
  cfops app diff <name> [--refresh] [--exit-code]
  cfops app history <name> [-o json]
  cfops app events <name>
  cfops app set <name> [--auto=true|false] [--prune=true|false] [--self-heal=true|false]
  cfops validate <dir> [--root <repo>] [--zone <zone> ...]
  cfops whoami | version

Environment:
  FLARECD_SERVER  API origin (default http://localhost:8080)
  FLARECD_TOKEN   bearer token
`;

// Parsed lazily inside `run()` so invalid flags are reported as usage errors.
let values: CliValues = {};
let group: string | undefined;
let command: string | undefined;
let name: string | undefined;

const serverUrl = () => values.server ?? process.env.FLARECD_SERVER ?? "http://localhost:8080";

function client(): FlareCdClient {
  return new FlareCdClient({
    server: serverUrl(),
    token: values.token ?? process.env.FLARECD_TOKEN,
  });
}

/** Node's fetch reports connection failures as "fetch failed" with the reason in `cause`. */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error instanceof TypeError && error.message === "fetch failed") {
    const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
    return `cannot reach the flare-cd server at ${serverUrl()}${cause}`;
  }
  return error.message;
}

function requireName(): string {
  if (!name) throw new UsageError(`missing application name\n\n${usage}`);
  return name;
}

const json = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function runApp(): Promise<number> {
  const api = client();
  switch (command) {
    case "list": {
      const apps = await api.listApplications();
      if (values.output === "json") json(apps);
      else console.log(formatAppList(apps, values.output === "wide"));
      return 0;
    }
    case "get": {
      const app = values.refresh
        ? await api.refresh(requireName(), { hard: values.hard })
        : await api.getApplication(requireName());
      if (values.output === "json") json(app);
      else console.log(formatApp(app));
      return 0;
    }
    case "create": {
      if (!values.file) throw new UsageError("cfops app create requires -f <file>");
      const view = await api.createApplication(await readFile(values.file, "utf8"), {
        upsert: values.upsert,
      });
      console.log(
        `application ${view.application.metadata.name} ${values.upsert ? "applied" : "created"}`,
      );
      return 0;
    }
    case "delete": {
      const result = await api.deleteApplication(requireName(), { cascade: values.cascade });
      console.log(
        `application ${name} deleted${result.operation ? ` (${result.operation.message ?? result.operation.phase})` : ""}`,
      );
      return 0;
    }
    case "sync": {
      const operation = await api.sync(requireName(), {
        prune: parseBool(values.prune, "prune") ?? false,
        dryRun: values["dry-run"],
        revision: values.revision,
        resources: values.resource?.map(parseResourceRef),
      });
      if (values.output === "json") {
        json(operation);
      } else {
        console.log(
          table(
            ["KIND", "NAME", "ACTION", "RESULT", "MESSAGE"],
            operation.resources.map((r) => [
              r.kind,
              r.name,
              r.action,
              r.status === "Failed" ? color.red(r.status) : r.status,
              r.message ?? "",
            ]),
          ),
        );
        console.log(
          `\n${operation.phase === "Succeeded" ? color.green(operation.phase) : color.red(operation.phase)}: ${operation.message ?? ""}`,
        );
      }
      return operation.phase === "Succeeded" ? 0 : 1;
    }
    case "refresh": {
      const view = await api.refresh(requireName(), { hard: values.hard });
      console.log(`${view.application.metadata.name}: ${statusSummary(view.status)}`);
      return 0;
    }
    case "diff": {
      const diff = await api.diff(requireName(), { refresh: values.refresh });
      if (values.output === "json") json(diff);
      else console.log(formatDiff(diff));
      const changed = diff.resources.some((r) => r.status !== "Synced");
      return values["exit-code"] && changed ? 1 : 0;
    }
    case "history": {
      const entries = await api.history(requireName());
      if (values.output === "json") json(entries);
      else console.log(formatHistory(entries));
      return 0;
    }
    case "events": {
      const events = await api.events(requireName());
      console.log(
        table(
          ["TIME", "TYPE", "REASON", "MESSAGE"],
          events.map((e) => [
            e.at,
            e.type === "Warning" ? color.yellow(e.type) : e.type,
            e.reason,
            e.message,
          ]),
        ),
      );
      return 0;
    }
    case "set": {
      const auto = parseBool(values.auto, "auto");
      const view = await api.patchSyncPolicy(requireName(), {
        automated:
          auto === false
            ? null
            : auto === undefined && values.prune === undefined && values["self-heal"] === undefined
              ? undefined
              : {
                  prune: parseBool(values.prune, "prune"),
                  selfHeal: parseBool(values["self-heal"], "self-heal"),
                },
      });
      const automated = view.application.spec.syncPolicy.automated;
      console.log(
        `${name}: ${automated ? `automated (prune=${automated.prune}, selfHeal=${automated.selfHeal})` : "manual sync"}`,
      );
      return 0;
    }
    default:
      throw new UsageError(usage);
  }
}

async function run(): Promise<number> {
  const parsed = parseCli(process.argv.slice(2));
  values = parsed.values;
  [group, command, name] = parsed.positionals;
  if (values.help || !group) {
    console.log(usage);
    return 0;
  }
  switch (group) {
    case "app":
      return runApp();
    case "validate": {
      const path = command ?? ".";
      const result = await validateDirectory({
        root: values.root ?? process.cwd(),
        path,
        zones: values.zone,
      });
      for (const error of result.errors) {
        console.error(
          color.red(
            `✗ ${error.file}${error.index !== undefined ? `#${error.index}` : ""} ${error.kind ? `${error.kind}/${error.name} ` : ""}${error.message}`,
          ),
        );
      }
      console.log(`${result.resources.length} resource(s) valid, ${result.errors.length} error(s)`);
      return result.errors.length > 0 ? 1 : 0;
    }
    case "whoami": {
      const me = await client().whoami();
      console.log(`${me.name} (${me.role})`);
      return 0;
    }
    case "version": {
      const version = await client().version();
      console.log(`server ${version.version}; kinds: ${version.kinds.join(", ")}`);
      return 0;
    }
    default:
      throw new UsageError(usage);
  }
}

run().then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof UsageError) console.error(error.message);
    else if (error instanceof FlareCdApiError)
      console.error(color.red(`error (${error.status} ${error.code}): ${error.message}`));
    else console.error(color.red(`error: ${describeFailure(error)}`));
    process.exit(2);
  },
);
