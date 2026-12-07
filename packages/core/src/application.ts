import { parse as parseYaml } from "yaml";
import * as z from "zod";
import { APPLICATION_API_VERSION, ObjectMetaSchema, formatZodError } from "./manifest.ts";
import { parseDuration } from "./util.ts";

export const SyncOptionNames = [
  "Validate",
  "RespectOwnership",
  "AdoptExisting",
  "PruneLast",
  "ApplyOutOfSyncOnly",
] as const;
export type SyncOptionName = (typeof SyncOptionNames)[number];

const syncOptionSchema = z
  .string()
  .regex(
    new RegExp(`^(${SyncOptionNames.join("|")})=(true|false)$`),
    `sync options must look like Name=true|false where Name is one of ${SyncOptionNames.join(", ")}`,
  );

const durationSchema = z.string().refine((value) => {
  try {
    parseDuration(value);
    return true;
  } catch {
    return false;
  }
}, "invalid duration (expected e.g. 30s, 3m, 1h)");

export const ApplicationSpecSchema = z.object({
  source: z.object({
    repoURL: z.string().min(1),
    path: z.string().default("."),
    targetRevision: z.string().default("HEAD"),
    directory: z
      .object({
        recurse: z.boolean().default(true),
        /** Path globs (relative to `path`) to skip, e.g. `drafts/**`. */
        exclude: z.array(z.string()).default([]),
      })
      .optional(),
  }),
  destination: z.object({
    accountId: z.string().min(1),
    /** Optional allow-list of zones this Application may touch. */
    zones: z.array(z.string()).optional(),
    /** Name of the credential (environment variable / secret) holding the API token. */
    credentialsRef: z.string().optional(),
  }),
  syncPolicy: z
    .object({
      automated: z
        .object({
          prune: z.boolean().default(false),
          selfHeal: z.boolean().default(false),
          /** Allow automated prune even when Git renders zero resources. */
          allowEmpty: z.boolean().default(false),
        })
        .optional(),
      syncOptions: z.array(syncOptionSchema).default([]),
      retry: z
        .object({
          limit: z.number().int().min(0).default(5),
          backoff: z
            .object({
              duration: durationSchema.default("5s"),
              factor: z.number().min(1).default(2),
              maxDuration: durationSchema.default("3m"),
            })
            .prefault({}),
        })
        .optional(),
    })
    .prefault({}),
  ignoreDifferences: z
    .array(
      z.object({
        kind: z.string(),
        name: z.string().optional(),
        /** RFC 6901 JSON pointers into the normalized resource state. */
        jsonPointers: z.array(z.string().startsWith("/")),
      }),
    )
    .default([]),
  /** Overrides the controller-wide reconciliation interval for this Application. */
  refreshInterval: durationSchema.optional(),
});

export const ApplicationSchema = z.object({
  apiVersion: z.literal(APPLICATION_API_VERSION),
  kind: z.literal("Application"),
  metadata: ObjectMetaSchema.pick({ name: true, labels: true, annotations: true }),
  spec: ApplicationSpecSchema,
});

export type Application = z.infer<typeof ApplicationSchema>;
export type ApplicationInput = z.input<typeof ApplicationSchema>;
export type ApplicationSpec = Application["spec"];
export type SyncPolicy = ApplicationSpec["syncPolicy"];

export class InvalidApplicationError extends Error {
  override readonly name = "InvalidApplicationError";
}

export function parseApplication(value: unknown): Application {
  const result = ApplicationSchema.safeParse(value);
  if (!result.success) throw new InvalidApplicationError(formatZodError(result.error));
  return result.data;
}

/** Parses an Application from YAML or JSON text. */
export function parseApplicationText(text: string): Application {
  return parseApplication(parseYaml(text));
}

export interface ResolvedSyncOptions {
  validate: boolean;
  respectOwnership: boolean;
  adoptExisting: boolean;
  pruneLast: boolean;
  applyOutOfSyncOnly: boolean;
}

export function resolveSyncOptions(app: Application): ResolvedSyncOptions {
  const values = new Map<string, boolean>();
  for (const option of app.spec.syncPolicy.syncOptions) {
    const [name, value] = option.split("=");
    if (name) values.set(name, value === "true");
  }
  return {
    validate: values.get("Validate") ?? true,
    respectOwnership: values.get("RespectOwnership") ?? true,
    adoptExisting: values.get("AdoptExisting") ?? true,
    pruneLast: values.get("PruneLast") ?? true,
    applyOutOfSyncOnly: values.get("ApplyOutOfSyncOnly") ?? true,
  };
}

/** Canonical repository URL used to match webhooks to Applications. */
export function normalizeRepoURL(url: string): string {
  let value = url.trim();
  const scp = /^[\w.-]+@([^:]+):(.+)$/.exec(value);
  if (scp) value = `https://${scp[1]}/${scp[2]}`;
  value = value.replace(/^ssh:\/\/[^@]+@/, "https://").replace(/^git:\/\//, "https://");
  value = value.replace(/\.git\/?$/, "").replace(/\/+$/, "");
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return value;
  }
}
