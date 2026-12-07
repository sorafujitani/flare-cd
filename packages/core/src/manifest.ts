import { parseAllDocuments } from "yaml";
import * as z from "zod";

export const RESOURCE_API_VERSION = "cloudflare/v1";
export const APPLICATION_API_VERSION = "gitops.cloudflare/v1";

const nameSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^[a-z0-9]([-a-z0-9._]*[a-z0-9])?$/,
    "must be lowercase alphanumeric, '-', '.', or '_', and start/end with an alphanumeric character",
  );

export const DeletionPolicySchema = z.enum(["Delete", "Orphan"]);
export type DeletionPolicy = z.infer<typeof DeletionPolicySchema>;

export const ObjectMetaSchema = z.object({
  name: nameSchema,
  labels: z.record(z.string(), z.string()).optional(),
  annotations: z.record(z.string(), z.string()).optional(),
  /** `Orphan` keeps the Cloudflare object when it is pruned from Git. */
  deletionPolicy: DeletionPolicySchema.optional(),
  /** Lower waves are applied first; deletes run in reverse wave order. */
  syncWave: z.number().int().optional(),
});
export type ObjectMeta = z.infer<typeof ObjectMetaSchema>;

export const ManifestEnvelopeSchema = z.object({
  apiVersion: z.string().min(1),
  kind: z.string().min(1),
  metadata: ObjectMetaSchema,
  spec: z.unknown().optional(),
});

export interface ManifestOrigin {
  /** Repository-relative path of the file that declared the manifest. */
  file: string;
  /** Zero-based document index within a multi-document YAML file. */
  index: number;
}

export interface Manifest {
  apiVersion: string;
  kind: string;
  metadata: ObjectMeta;
  spec: unknown;
  origin: ManifestOrigin;
}

export interface ManifestError {
  file: string;
  index?: number;
  kind?: string;
  name?: string;
  message: string;
}

export interface ParsedManifests {
  manifests: Manifest[];
  errors: ManifestError[];
}

export function resourceKey(kind: string, name: string): string {
  return `${kind}/${name}`;
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

/** Parses a (multi-document) YAML or JSON file into manifest envelopes. */
export function parseManifestFile(text: string, file: string): ParsedManifests {
  const manifests: Manifest[] = [];
  const errors: ManifestError[] = [];
  const documents = parseAllDocuments(text, { prettyErrors: true });
  const list = Array.isArray(documents) ? documents : [documents];
  list.forEach((doc, index) => {
    if (doc.errors.length > 0) {
      errors.push({ file, index, message: doc.errors.map((e) => e.message).join("; ") });
      return;
    }
    const value = doc.toJS() as unknown;
    if (value === null || value === undefined) return;
    const parsed = ManifestEnvelopeSchema.safeParse(value);
    if (!parsed.success) {
      errors.push({ file, index, message: formatZodError(parsed.error) });
      return;
    }
    manifests.push({ ...parsed.data, spec: parsed.data.spec ?? {}, origin: { file, index } });
  });
  return { manifests, errors };
}

/** Detects duplicate kind/name pairs, which would make ownership ambiguous. */
export function findDuplicateManifests(manifests: readonly Manifest[]): ManifestError[] {
  const seen = new Map<string, Manifest>();
  const errors: ManifestError[] = [];
  for (const manifest of manifests) {
    const key = resourceKey(manifest.kind, manifest.metadata.name);
    const previous = seen.get(key);
    if (previous) {
      errors.push({
        file: manifest.origin.file,
        index: manifest.origin.index,
        kind: manifest.kind,
        name: manifest.metadata.name,
        message: `duplicate resource ${key} (first declared in ${previous.origin.file})`,
      });
    } else {
      seen.set(key, manifest);
    }
  }
  return errors;
}
