import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isPlainObject } from "@flare-cd/core";
import { parseAllDocuments } from "yaml";

/**
 * Reads every `kind: Application` document from the given files and
 * directories (non-recursive, `.yaml`/`.yml`/`.json`, sorted by name). Other
 * documents are ignored so a directory can also hold unrelated manifests.
 */
export async function readApplicationManifests(
  paths: readonly string[],
): Promise<Record<string, unknown>[]> {
  const documents: Record<string, unknown>[] = [];
  for (const path of paths) {
    const info = await stat(path);
    const files = info.isDirectory()
      ? (await readdir(path))
          .filter((f) => /\.(ya?ml|json)$/i.test(f))
          .sort()
          .map((f) => join(path, f))
      : [path];
    for (const file of files) {
      for (const doc of parseAllDocuments(await readFile(file, "utf8"))) {
        if (doc.errors.length > 0)
          throw new Error(`${file}: ${doc.errors.map((e) => e.message).join("; ")}`);
        const value: unknown = doc.toJS();
        if (isPlainObject(value) && value.kind === "Application") documents.push(value);
      }
    }
  }
  return documents;
}

/**
 * Demo mode: points the example Applications at the local example repository
 * and the fake Cloudflare account. Invalid documents are passed through
 * unchanged so validation still reports them.
 */
export function rewriteForDemo(
  manifest: Record<string, unknown>,
  target: { repoURL: string; accountId: string },
): Record<string, unknown> {
  const spec = manifest.spec;
  if (!isPlainObject(spec) || !isPlainObject(spec.source) || !isPlainObject(spec.destination))
    return manifest;
  return {
    ...manifest,
    spec: {
      ...spec,
      source: { ...spec.source, repoURL: target.repoURL },
      destination: { ...spec.destination, accountId: target.accountId },
    },
  };
}
