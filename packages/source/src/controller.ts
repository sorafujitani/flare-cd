import {
  normalizeRepoURL,
  type Application,
  type Manifest,
  type ManifestError,
} from "@flare-cd/core";
import { loadManifests } from "./loader.ts";
import { SourceError, type SourceProvider, type SourceSnapshot } from "./types.ts";

export interface SourceControllerOptions {
  providers: SourceProvider[];
  /** How long a resolved branch → SHA mapping is reused (deduplicates Applications sharing a repo). */
  resolveTtlMs?: number;
  /** Number of snapshots kept in memory. */
  snapshotCacheSize?: number;
  now?: () => number;
}

export interface RenderedSource {
  revision: string;
  snapshot: SourceSnapshot;
  manifests: Manifest[];
  errors: ManifestError[];
}

/**
 * Watches Git for Applications: resolves target revisions, caches immutable
 * snapshots and renders manifests. Webhooks call `invalidate()` so the next
 * reconciliation resolves the new commit immediately.
 */
export class SourceController {
  readonly #providers: SourceProvider[];
  readonly #resolveTtl: number;
  readonly #cacheSize: number;
  readonly #now: () => number;
  readonly #resolved = new Map<string, { revision: Promise<string>; at: number }>();
  readonly #snapshots = new Map<string, Promise<SourceSnapshot>>();

  constructor(options: SourceControllerOptions) {
    this.#providers = options.providers;
    this.#resolveTtl = options.resolveTtlMs ?? 15_000;
    this.#cacheSize = options.snapshotCacheSize ?? 32;
    this.#now = options.now ?? (() => Date.now());
  }

  provider(repoURL: string): SourceProvider {
    const provider = this.#providers.find((p) => p.supports(repoURL));
    if (!provider) throw new SourceError(`no source provider supports ${repoURL}`);
    return provider;
  }

  async resolve(
    repoURL: string,
    targetRevision: string,
    options: { force?: boolean } = {},
  ): Promise<string> {
    const key = `${normalizeRepoURL(repoURL)}#${targetRevision}`;
    const cached = this.#resolved.get(key);
    if (cached && !options.force && this.#now() - cached.at < this.#resolveTtl)
      return cached.revision;
    const revision = this.provider(repoURL).resolve(repoURL, targetRevision);
    this.#resolved.set(key, { revision, at: this.#now() });
    try {
      return await revision;
    } catch (error) {
      this.#resolved.delete(key);
      throw error;
    }
  }

  async snapshot(repoURL: string, revision: string): Promise<SourceSnapshot> {
    const key = `${normalizeRepoURL(repoURL)}@${revision}`;
    let snapshot = this.#snapshots.get(key);
    if (snapshot) {
      // Refresh LRU position.
      this.#snapshots.delete(key);
      this.#snapshots.set(key, snapshot);
      return snapshot;
    }
    snapshot = this.provider(repoURL).open(repoURL, revision);
    this.#snapshots.set(key, snapshot);
    while (this.#snapshots.size > this.#cacheSize) {
      const oldest = this.#snapshots.keys().next().value;
      if (oldest === undefined) break;
      this.#snapshots.delete(oldest);
    }
    try {
      return await snapshot;
    } catch (error) {
      this.#snapshots.delete(key);
      throw error;
    }
  }

  /** Forgets resolved revisions (all, or for one repository). */
  invalidate(repoURL?: string): void {
    if (!repoURL) {
      this.#resolved.clear();
      return;
    }
    const prefix = `${normalizeRepoURL(repoURL)}#`;
    for (const key of this.#resolved.keys()) if (key.startsWith(prefix)) this.#resolved.delete(key);
  }

  /** Resolves, fetches and renders the manifests of an Application. */
  async render(
    app: Application,
    options: { force?: boolean; revision?: string } = {},
  ): Promise<RenderedSource> {
    const { source } = app.spec;
    const revision = await this.resolve(
      source.repoURL,
      options.revision ?? source.targetRevision,
      options,
    );
    const snapshot = await this.snapshot(source.repoURL, revision);
    const { manifests, errors } = await loadManifests(snapshot, {
      path: source.path,
      recurse: source.directory?.recurse,
      exclude: source.directory?.exclude,
    });
    return { revision, snapshot, manifests, errors };
  }
}
