import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { KeyedMutex } from "@flare-cd/core";
import {
  SourceError,
  snapshotFromFiles,
  type SourceProvider,
  type SourceSnapshot,
} from "../types.ts";

export interface GitCliSourceOptions {
  /** Directory holding bare clones (one per repository). */
  cacheDir: string;
  /** HTTPS token sent as basic auth (e.g. a GitHub token); never written to disk. */
  token?: string;
  /** Username paired with `token` (GitHub accepts `x-access-token`). */
  username?: string;
  gitBinary?: string;
  /** Repository URL schemes handled by this provider. */
  schemes?: string[];
}

const fullSha = /^[0-9a-f]{40}$/;

/** Uses the `git` CLI with a cache of bare clones. Works with any Git host. */
export class GitCliSourceProvider implements SourceProvider {
  readonly name = "git";
  readonly #options: GitCliSourceOptions;
  readonly #locks = new KeyedMutex();

  constructor(options: GitCliSourceOptions) {
    this.#options = options;
  }

  supports(repoURL: string): boolean {
    const schemes = this.#options.schemes ?? ["https://", "http://", "ssh://", "git@", "git://"];
    return schemes.some((s) => repoURL.startsWith(s));
  }

  #authArgs(): string[] {
    if (!this.#options.token) return [];
    const basic = Buffer.from(
      `${this.#options.username ?? "x-access-token"}:${this.#options.token}`,
    ).toString("base64");
    return ["-c", `http.extraHeader=Authorization: Basic ${basic}`];
  }

  #git(args: string[], options: { cwd?: string; encoding?: "buffer" } = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      execFile(
        this.#options.gitBinary ?? "git",
        [...this.#authArgs(), ...args],
        {
          cwd: options.cwd,
          encoding: "buffer",
          maxBuffer: 256 * 1024 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" },
        },
        (error, stdout, stderr) => {
          if (error) {
            // Never echo the auth header back in errors.
            const message = stderr.toString().trim() || error.message;
            reject(
              new SourceError(
                `git ${args[0] ?? ""} failed: ${message.replaceAll(this.#options.token ?? "\u0000", "***")}`,
              ),
            );
          } else resolve(stdout);
        },
      );
    });
  }

  #repoDir(repoURL: string): string {
    return join(
      this.#options.cacheDir,
      `${createHash("sha256").update(repoURL).digest("hex").slice(0, 24)}.git`,
    );
  }

  async #ensureRepo(repoURL: string): Promise<string> {
    const dir = this.#repoDir(repoURL);
    const exists = await stat(join(dir, "HEAD")).then(
      () => true,
      () => false,
    );
    if (!exists) {
      await mkdir(dir, { recursive: true });
      await this.#git(["init", "--bare", "--quiet"], { cwd: dir });
      await this.#git(["remote", "add", "origin", repoURL], { cwd: dir });
    }
    return dir;
  }

  async #hasCommit(dir: string, sha: string): Promise<boolean> {
    return this.#git(["cat-file", "-e", `${sha}^{commit}`], { cwd: dir }).then(
      () => true,
      () => false,
    );
  }

  async #fetch(dir: string): Promise<void> {
    await this.#git(
      [
        "fetch",
        "--prune",
        "--quiet",
        "origin",
        "+refs/heads/*:refs/heads/*",
        "+refs/tags/*:refs/tags/*",
      ],
      { cwd: dir },
    );
  }

  async resolve(repoURL: string, targetRevision: string): Promise<string> {
    if (fullSha.test(targetRevision)) return targetRevision;
    const refs =
      targetRevision === "HEAD"
        ? ["HEAD"]
        : [
            `refs/heads/${targetRevision}`,
            `refs/tags/${targetRevision}`,
            `refs/tags/${targetRevision}^{}`,
          ];
    const output = (await this.#git(["ls-remote", repoURL, ...refs])).toString();
    const lines = output
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t") as [string, string]);
    const peeled = lines.find(([, ref]) => ref.endsWith("^{}"));
    const match = peeled ?? lines[0];
    if (!match) throw new SourceError(`revision ${targetRevision} not found in ${repoURL}`);
    return match[0];
  }

  async open(repoURL: string, revision: string): Promise<SourceSnapshot> {
    const dir = await this.#locks.run(repoURL, async () => {
      const repoDir = await this.#ensureRepo(repoURL);
      if (!(await this.#hasCommit(repoDir, revision))) await this.#fetch(repoDir);
      if (!(await this.#hasCommit(repoDir, revision))) {
        await this.#git(["fetch", "--quiet", "origin", revision], { cwd: repoDir }).catch(
          () => undefined,
        );
      }
      if (!(await this.#hasCommit(repoDir, revision)))
        throw new SourceError(`commit ${revision} not found in ${repoURL}`);
      return repoDir;
    });
    const files = (await this.#git(["ls-tree", "-r", "-z", "--name-only", revision], { cwd: dir }))
      .toString()
      .split("\u0000")
      .filter(Boolean);
    return snapshotFromFiles(repoURL, revision, files, async (path) => {
      const content = await this.#git(["cat-file", "blob", `${revision}:${path}`], { cwd: dir });
      return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
    });
  }
}
