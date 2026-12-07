/** Immutable view of a repository at one commit. */
export interface SourceSnapshot {
  repoURL: string;
  /** Resolved revision (commit SHA or content hash). */
  revision: string;
  /** Repository-relative paths of every file below `dir` (recursive, sorted). */
  listFiles(dir: string): Promise<string[]>;
  readFile(path: string): Promise<Uint8Array>;
}

export interface SourceProvider {
  readonly name: string;
  supports(repoURL: string): boolean;
  /** Resolves a branch, tag, `HEAD` or SHA to an immutable revision. */
  resolve(repoURL: string, targetRevision: string, signal?: AbortSignal): Promise<string>;
  open(repoURL: string, revision: string, signal?: AbortSignal): Promise<SourceSnapshot>;
}

export class SourceError extends Error {
  override readonly name = "SourceError";
}

/** Normalizes a repository-relative directory (`./a/../b/` → `b`, `.` → ``). */
export function normalizeDir(dir: string): string {
  const parts: string[] = [];
  for (const segment of dir.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) throw new SourceError(`path ${dir} escapes the repository root`);
      parts.pop();
    } else parts.push(segment);
  }
  return parts.join("/");
}

export function isUnder(file: string, dir: string): boolean {
  return dir === "" || file === dir || file.startsWith(`${dir}/`);
}

/** Snapshot over an in-memory list of files (used by several providers). */
export function snapshotFromFiles(
  repoURL: string,
  revision: string,
  paths: readonly string[],
  read: (path: string) => Promise<Uint8Array>,
): SourceSnapshot {
  const sorted = [...paths].sort();
  const known = new Set(sorted);
  return {
    repoURL,
    revision,
    listFiles: (dir) => {
      const normalized = normalizeDir(dir);
      return Promise.resolve(sorted.filter((p) => p !== normalized && isUnder(p, normalized)));
    },
    readFile: (path) => {
      const normalized = normalizeDir(path);
      if (!known.has(normalized))
        return Promise.reject(new SourceError(`file ${path} not found at ${revision}`));
      return read(normalized);
    },
  };
}
