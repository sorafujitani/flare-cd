import {
  SourceError,
  snapshotFromFiles,
  type SourceProvider,
  type SourceSnapshot,
} from "./types.ts";

export interface GitHubSourceOptions {
  /** Token with `contents:read`; optional for public repositories. */
  token?: string;
  apiBase?: string;
  fetch?: typeof fetch;
}

interface TreeEntry {
  path: string;
  type: "blob" | "tree" | "commit";
  sha: string;
}

const githubUrl = /^(?:https:\/\/|git@)github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/;

/**
 * Reads repositories through the GitHub REST API. Needs only `fetch`, so it
 * works inside Cloudflare Workers where spawning `git` is impossible.
 */
export class GitHubSourceProvider implements SourceProvider {
  readonly name = "github";
  readonly #token?: string;
  readonly #apiBase: string;
  readonly #fetch: typeof fetch;

  constructor(options: GitHubSourceOptions = {}) {
    this.#token = options.token;
    const apiBase = (options.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    // The base is operator configuration (GitHub Enterprise); repository URLs from
    // Applications only contribute the owner/repo path validated by `githubUrl`.
    if (!apiBase.startsWith("https://"))
      throw new SourceError(`GitHub API base must use https: ${apiBase}`);
    this.#apiBase = apiBase;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  supports(repoURL: string): boolean {
    return githubUrl.test(repoURL);
  }

  #repo(repoURL: string): string {
    const match = githubUrl.exec(repoURL);
    if (!match) throw new SourceError(`not a GitHub repository URL: ${repoURL}`);
    return `${match[1]}/${match[2]}`;
  }

  async #get(path: string, accept: string, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      accept,
      "user-agent": "flare-cd",
      "x-github-api-version": "2022-11-28",
    };
    if (this.#token) headers.authorization = `Bearer ${this.#token}`;
    const response = await this.#fetch(`${this.#apiBase}${path}`, { headers, signal });
    if (!response.ok) {
      throw new SourceError(
        `GitHub ${path} failed with HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`,
      );
    }
    return response;
  }

  async resolve(repoURL: string, targetRevision: string, signal?: AbortSignal): Promise<string> {
    const ref = targetRevision === "HEAD" ? "HEAD" : encodeURIComponent(targetRevision);
    const response = await this.#get(
      `/repos/${this.#repo(repoURL)}/commits/${ref}`,
      "application/vnd.github.sha",
      signal,
    );
    return (await response.text()).trim();
  }

  async open(repoURL: string, revision: string, signal?: AbortSignal): Promise<SourceSnapshot> {
    const repo = this.#repo(repoURL);
    const response = await this.#get(
      `/repos/${repo}/git/trees/${revision}?recursive=1`,
      "application/vnd.github+json",
      signal,
    );
    const tree = (await response.json()) as { tree: TreeEntry[]; truncated?: boolean };
    if (tree.truncated)
      throw new SourceError(`repository tree of ${repo} is too large for the GitHub trees API`);
    const blobs = new Map(tree.tree.filter((e) => e.type === "blob").map((e) => [e.path, e.sha]));
    const cache = new Map<string, Promise<Uint8Array>>();
    return snapshotFromFiles(repoURL, revision, [...blobs.keys()], (path) => {
      // SAFETY: snapshotFromFiles only reads paths from `blobs.keys()`.
      const sha = blobs.get(path) as string;
      let blob = cache.get(sha);
      if (!blob) {
        blob = this.#get(`/repos/${repo}/git/blobs/${sha}`, "application/vnd.github.raw+json").then(
          async (r) => new Uint8Array(await r.arrayBuffer()),
        );
        cache.set(sha, blob);
      }
      return blob;
    });
  }
}
