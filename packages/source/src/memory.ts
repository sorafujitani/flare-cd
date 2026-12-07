import { normalizeRepoURL, sha256Hex, stableStringify } from "@flare-cd/core";
import {
  SourceError,
  snapshotFromFiles,
  type SourceProvider,
  type SourceSnapshot,
} from "./types.ts";

interface MemoryRepo {
  refs: Map<string, string>;
  commits: Map<string, Record<string, string>>;
}

/**
 * In-memory Git-like source: `commit()` records a file tree under a branch.
 * Used by tests and the demo server; URLs use the `memory://` scheme.
 */
export class MemorySourceProvider implements SourceProvider {
  readonly name = "memory";
  readonly #repos = new Map<string, MemoryRepo>();

  supports(repoURL: string): boolean {
    return repoURL.startsWith("memory://");
  }

  async commit(repoURL: string, files: Record<string, string>, branch = "main"): Promise<string> {
    const key = normalizeRepoURL(repoURL);
    const repo = this.#repos.get(key) ?? { refs: new Map(), commits: new Map() };
    this.#repos.set(key, repo);
    const sha = (
      await sha256Hex(stableStringify({ files, parent: repo.refs.get(branch) ?? null }))
    ).slice(0, 40);
    repo.commits.set(sha, { ...files });
    repo.refs.set(branch, sha);
    if (!repo.refs.has("HEAD") || branch === "main") repo.refs.set("HEAD", sha);
    return sha;
  }

  files(repoURL: string, branch = "main"): Record<string, string> {
    const repo = this.#repos.get(normalizeRepoURL(repoURL));
    const sha = repo?.refs.get(branch);
    return { ...(sha ? repo?.commits.get(sha) : undefined) };
  }

  resolve(repoURL: string, targetRevision: string): Promise<string> {
    const repo = this.#repos.get(normalizeRepoURL(repoURL));
    if (!repo) return Promise.reject(new SourceError(`repository ${repoURL} not found`));
    const sha =
      repo.refs.get(targetRevision) ??
      (repo.commits.has(targetRevision) ? targetRevision : undefined);
    return sha
      ? Promise.resolve(sha)
      : Promise.reject(new SourceError(`revision ${targetRevision} not found in ${repoURL}`));
  }

  open(repoURL: string, revision: string): Promise<SourceSnapshot> {
    const files = this.#repos.get(normalizeRepoURL(repoURL))?.commits.get(revision);
    if (!files)
      return Promise.reject(new SourceError(`revision ${revision} not found in ${repoURL}`));
    const encoder = new TextEncoder();
    return Promise.resolve(
      snapshotFromFiles(repoURL, revision, Object.keys(files), (path) =>
        Promise.resolve(encoder.encode(files[path] ?? "")),
      ),
    );
  }
}
