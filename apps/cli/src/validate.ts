import { resolve } from "node:path";
import { createCloudflareRegistry } from "@flare-cd/cloudflare";
import { parseApplication, resolveDesired, type ManifestError } from "@flare-cd/core";
import { loadManifests } from "@flare-cd/source";
import { LocalDirectorySourceProvider } from "@flare-cd/source/node";

export interface ValidateResult {
  resources: { kind: string; name: string; file: string }[];
  errors: ManifestError[];
}

/**
 * Offline validation for CI: parses every manifest under `dir` (relative to
 * `root`) and checks it against the built-in resource schemas.
 */
export async function validateDirectory(options: {
  root: string;
  path: string;
  zones?: string[];
}): Promise<ValidateResult> {
  const root = resolve(options.root);
  const provider = new LocalDirectorySourceProvider();
  const snapshot = await provider.open(root, await provider.resolve(root));
  const loaded = await loadManifests(snapshot, { path: options.path });
  const app = parseApplication({
    apiVersion: "gitops.cloudflare/v1",
    kind: "Application",
    metadata: { name: "validate" },
    spec: {
      source: { repoURL: root, path: options.path },
      destination: { accountId: "validate", zones: options.zones },
    },
  });
  const { desired, errors } = resolveDesired(app, loaded.manifests, createCloudflareRegistry());
  return {
    resources: desired.map((d) => ({
      kind: d.ref.kind,
      name: d.ref.name,
      file: d.manifest.origin.file,
    })),
    errors: [...loaded.errors, ...errors],
  };
}
