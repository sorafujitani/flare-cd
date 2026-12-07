import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SourceError,
  snapshotFromFiles,
  type SourceProvider,
  type SourceSnapshot,
} from "../types.ts";

const ignoredDirs = new Set([".git", "node_modules", ".wrangler"]);

function rootOf(repoURL: string): string {
  if (repoURL.startsWith("file://")) {
    try {
      return fileURLToPath(repoURL);
    } catch {
      throw new SourceError(`invalid file URL: ${repoURL}`);
    }
  }
  return resolvePath(repoURL);
}

async function walk(root: string, dir = root): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) files.push(...(await walk(root, join(dir, entry.name))));
    } else if (entry.isFile()) {
      files.push(relative(root, join(dir, entry.name)).split(sep).join("/"));
    }
  }
  return files;
}

/**
 * Serves a working directory (`file:///path/to/repo` or an absolute path) for
 * local development. The revision is a fingerprint of the files, so edits are
 * picked up on the next reconciliation without committing.
 */
export class LocalDirectorySourceProvider implements SourceProvider {
  readonly name = "local";

  supports(repoURL: string): boolean {
    return repoURL.startsWith("file://") || isAbsolute(repoURL);
  }

  async resolve(repoURL: string): Promise<string> {
    const root = rootOf(repoURL);
    const files = (await walk(root)).sort();
    const hash = createHash("sha256");
    for (const file of files) {
      const info = await stat(join(root, file));
      hash.update(`${file}\u0000${info.size}\u0000${info.mtimeMs}\n`);
    }
    return `local-${hash.digest("hex").slice(0, 16)}`;
  }

  async open(repoURL: string, revision: string): Promise<SourceSnapshot> {
    const root = rootOf(repoURL);
    const files = await walk(root);
    return snapshotFromFiles(
      repoURL,
      revision,
      files,
      async (path) => new Uint8Array(await readFile(join(root, path))),
    );
  }
}
