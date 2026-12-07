import {
  createCloudflareRegistry,
  type CloudflareContext,
  type SecretResolver,
} from "@flare-cd/cloudflare";
import {
  KeyedMutex,
  comparisonToStatus,
  compareApplication,
  countResources,
  errorMessage,
  executeSync,
  normalizeRepoURL,
  parseApplication,
  parseDuration,
  planSync,
  planToResults,
  silentLogger,
  unifiedDiff,
  type AppEvent,
  type AppStatus,
  type Application,
  type ApplicationView,
  type Comparison,
  type Condition,
  type DiffView,
  type HandlerRegistry,
  type HistoryEntry,
  type Initiator,
  type Logger,
  type OperationState,
  type PatchSyncPolicyRequest,
  type PushNotification,
  type SyncOptions,
} from "@flare-cd/core";
import type { RenderedSource, SourceController } from "@flare-cd/source";
import type { StateStore } from "@flare-cd/store";
import { Metrics } from "./metrics.ts";
import { decideAutoSync } from "./policy.ts";
import { CloudflareRuntime, type CredentialsProvider } from "./runtime.ts";
import { WorkQueue } from "./work-queue.ts";

export interface ControllerOptions {
  store: StateStore;
  sources: SourceController;
  credentials: CredentialsProvider;
  secrets: SecretResolver;
  registry?: HandlerRegistry<CloudflareContext>;
  cloudflare?: {
    baseUrl?: string;
    fetch?: typeof fetch;
    artifactFetch?: typeof fetch;
    artifactHosts?: string[];
    inventoryTtlMs?: number;
  };
  logger?: Logger;
  clock?: () => Date;
  /** Default time between reconciliations of an Application (default 3m). */
  reconcileIntervalMs?: number;
  /** How often the scheduler looks for due Applications (default 10s). */
  tickIntervalMs?: number;
  selfHealBackoffMs?: number;
  /** Applications reconciled in parallel. */
  appConcurrency?: number;
  /** Cloudflare calls in parallel per Application. */
  resourceConcurrency?: number;
  /** Only handle Applications whose name hashes to this shard. */
  shard?: { index: number; total: number };
  newId?: () => string;
}

export class ApplicationNotFoundError extends Error {
  override readonly name = "ApplicationNotFoundError";
  constructor(name: string) {
    super(`application ${name} not found`);
  }
}

export class ApplicationExistsError extends Error {
  override readonly name = "ApplicationExistsError";
  constructor(name: string) {
    super(`application ${name} already exists`);
  }
}

/** A cascade delete could not prune every owned object; the Application is kept. */
export class CascadeDeleteError extends Error {
  override readonly name = "CascadeDeleteError";
  readonly operation: OperationState;
  constructor(name: string, operation: OperationState) {
    super(`cascade delete of application ${name} failed: ${operation.message ?? operation.phase}`);
    this.operation = operation;
  }
}

/** Rendered desired state; `revision` is absent for synthetic renders (cascade delete). */
type RenderInput = Pick<RenderedSource, "manifests" | "errors"> & {
  revision?: string;
  snapshot?: RenderedSource["snapshot"];
};

/** Why a reconciliation was started (logged for troubleshooting). */
export type ReconcileTrigger = "interval" | "webhook" | "manual" | "created" | "startup";

interface QueuedReconcile {
  hard: boolean;
  trigger: ReconcileTrigger;
}

function shardOf(name: string, total: number): number {
  let hash = 0;
  for (const char of name) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return hash % total;
}

/**
 * The Application controller: renders Git, compares it with Cloudflare,
 * persists status and applies syncs according to each Application's policy.
 * It is runtime-agnostic; the Node server drives it with `start()`, the
 * Workers build drives it with `reconcileDue()` from Durable Object alarms.
 */
export class ApplicationController {
  readonly store: StateStore;
  readonly sources: SourceController;
  readonly registry: HandlerRegistry<CloudflareContext>;
  readonly metrics = new Metrics();
  readonly #runtime: CloudflareRuntime;
  readonly #logger: Logger;
  readonly #clock: () => Date;
  readonly #interval: number;
  readonly #tick: number;
  readonly #selfHealBackoff: number;
  readonly #resourceConcurrency: number;
  readonly #shard?: { index: number; total: number };
  readonly #newId: () => string;
  readonly #locks = new KeyedMutex();
  readonly #queue: WorkQueue;
  #timer?: ReturnType<typeof setInterval>;
  #stopped = false;
  /** Options of queued reconciliations; a hard request is never downgraded by a later soft one. */
  readonly #queued = new Map<string, QueuedReconcile>();

  constructor(options: ControllerOptions) {
    this.store = options.store;
    this.sources = options.sources;
    this.registry = options.registry ?? createCloudflareRegistry();
    this.#logger = options.logger ?? silentLogger;
    this.#clock = options.clock ?? (() => new Date());
    this.#interval = options.reconcileIntervalMs ?? 180_000;
    this.#tick = options.tickIntervalMs ?? 10_000;
    this.#selfHealBackoff = options.selfHealBackoffMs ?? 5_000;
    this.#resourceConcurrency = options.resourceConcurrency ?? 8;
    this.#shard = options.shard;
    this.#newId = options.newId ?? (() => crypto.randomUUID());
    this.#runtime = new CloudflareRuntime({
      credentials: options.credentials,
      secrets: options.secrets,
      baseUrl: options.cloudflare?.baseUrl,
      fetch: options.cloudflare?.fetch,
      artifactFetch: options.cloudflare?.artifactFetch,
      artifactHosts: options.cloudflare?.artifactHosts,
      inventoryTtlMs: options.cloudflare?.inventoryTtlMs,
      logger: this.#logger,
    });
    this.#queue = new WorkQueue({
      concurrency: options.appConcurrency ?? 4,
      worker: async (name) => {
        const queued = this.#queued.get(name) ?? { hard: false, trigger: "interval" };
        this.#queued.delete(name);
        try {
          await this.refresh(name, queued);
        } catch (error) {
          // Deleted after it was queued: nothing left to reconcile.
          if (!(error instanceof ApplicationNotFoundError)) throw error;
        }
      },
      onError: (name, error) => this.#logger.error("reconcile failed", { app: name, error }),
    });
  }

  // ------------------------------------------------------------------ lifecycle

  /**
   * Starts the periodic reconciliation loop (long-running runtimes). Every
   * owned Application is reconciled once immediately, then on its interval.
   */
  start(): void {
    if (this.#timer || this.#stopped) return;
    const tick = (options: { force?: boolean }) => {
      // A failing store must not crash the process; the next tick retries.
      this.reconcileDue(options).catch((error: unknown) =>
        this.#logger.error("scheduling reconciliations failed", { error: errorMessage(error) }),
      );
    };
    tick({ force: true });
    this.#timer = setInterval(() => tick({}), this.#tick);
    this.#logger.info("controller started", { intervalMs: this.#interval, shard: this.#shard });
  }

  /**
   * Stops the loop, drops queued work and waits for running reconciliations.
   * A stopped controller cannot be started again.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#queue.stop();
    this.#queued.clear();
    await this.#queue.idle();
  }

  /** Queues a reconciliation; returns immediately. */
  enqueue(name: string, options: { hard?: boolean; trigger?: ReconcileTrigger } = {}): void {
    if (this.#stopped) return;
    const previous = this.#queued.get(name);
    this.#queued.set(name, {
      hard: (previous?.hard ?? false) || options.hard === true,
      trigger: options.trigger ?? previous?.trigger ?? "interval",
    });
    this.#queue.add(name);
  }

  /** Resolves when queued reconciliations have finished. */
  idle(): Promise<void> {
    return this.#queue.idle();
  }

  #owns(name: string): boolean {
    return !this.#shard || shardOf(name, this.#shard.total) === this.#shard.index;
  }

  /** Enqueues every Application whose refresh interval has elapsed (or all with `force`). */
  async reconcileDue(options: { force?: boolean; wait?: boolean } = {}): Promise<string[]> {
    const now = this.#clock().getTime();
    const due: string[] = [];
    for (const app of await this.store.listApplications()) {
      const name = app.metadata.name;
      if (!this.#owns(name)) continue;
      const status = await this.store.getStatus(name);
      const interval = app.spec.refreshInterval
        ? parseDuration(app.spec.refreshInterval)
        : this.#interval;
      const last = status?.reconciledAt ? Date.parse(status.reconciledAt) : 0;
      // Retry/self-heal backoffs are shorter than the refresh interval.
      const pendingAuto =
        status?.sync.status === "OutOfSync" && app.spec.syncPolicy.automated !== undefined;
      const wait = pendingAuto
        ? Math.min(interval, Math.max(this.#selfHealBackoff, this.#tick))
        : interval;
      if (options.force || now - last >= wait) {
        due.push(name);
        this.enqueue(name, { trigger: options.force ? "startup" : "interval" });
      }
    }
    if (options.wait) await this.#queue.idle();
    return due;
  }

  // ------------------------------------------------------------------ applications

  /** Every registered Application with its last stored status (all shards). */
  async listApplications(): Promise<ApplicationView[]> {
    const apps = await this.store.listApplications();
    return Promise.all(
      apps.map(async (application) => ({
        application,
        status: await this.store.getStatus(application.metadata.name),
      })),
    );
  }

  /** @throws ApplicationNotFoundError */
  async getApplication(name: string): Promise<ApplicationView> {
    const application = await this.store.getApplication(name);
    if (!application) throw new ApplicationNotFoundError(name);
    return { application, status: await this.store.getStatus(name) };
  }

  /**
   * Validates and stores an Application, then queues a hard refresh.
   * @throws InvalidApplicationError when `input` is not a valid Application
   * @throws ApplicationExistsError when it exists and `upsert` is not set
   */
  async createApplication(
    input: unknown,
    options: { upsert?: boolean } = {},
  ): Promise<ApplicationView> {
    const app = parseApplication(input);
    const name = app.metadata.name;
    const existing = await this.store.getApplication(name);
    if (existing && !options.upsert) throw new ApplicationExistsError(name);
    await this.store.putApplication(app);
    await this.#event(name, {
      type: "Normal",
      reason: existing ? "ApplicationUpdated" : "ApplicationCreated",
      message: `application ${name} ${existing ? "updated" : "created"}`,
    });
    if (this.#owns(name)) this.enqueue(name, { hard: true, trigger: "created" });
    return { application: app, status: await this.store.getStatus(name) };
  }

  /**
   * Changes `spec.syncPolicy` in place (e.g. to pause automation during an
   * incident). `automated: null` switches to manual sync.
   */
  async patchSyncPolicy(
    name: string,
    patch: PatchSyncPolicyRequest,
    initiator: Initiator,
  ): Promise<ApplicationView> {
    return this.#locks.run(name, async () => {
      const { application } = await this.getApplication(name);
      const policy = { ...application.spec.syncPolicy };
      if (patch.automated === null) delete policy.automated;
      else if (patch.automated) {
        policy.automated = {
          prune: patch.automated.prune ?? policy.automated?.prune ?? false,
          selfHeal: patch.automated.selfHeal ?? policy.automated?.selfHeal ?? false,
          allowEmpty: patch.automated.allowEmpty ?? policy.automated?.allowEmpty ?? false,
        };
      }
      if (patch.syncOptions) policy.syncOptions = patch.syncOptions;
      const updated = parseApplication({
        ...application,
        spec: { ...application.spec, syncPolicy: policy },
      });
      await this.store.putApplication(updated);
      await this.#event(name, {
        type: "Normal",
        reason: "SyncPolicyChanged",
        message: `sync policy changed by ${initiator.username ?? "unknown"}: automated=${JSON.stringify(updated.spec.syncPolicy.automated ?? null)}`,
      });
      return { application: updated, status: await this.store.getStatus(name) };
    });
  }

  /**
   * Deletes an Application. With `cascade`, every owned Cloudflare object is
   * pruned first (respecting `deletionPolicy: Orphan`).
   */
  async deleteApplication(
    name: string,
    options: { cascade?: boolean; initiator?: Initiator } = {},
  ): Promise<OperationState | undefined> {
    return this.#locks.run(name, async () => {
      const { application } = await this.getApplication(name);
      let operation: OperationState | undefined;
      if (options.cascade) {
        operation = await this.#syncWith(
          application,
          { revision: undefined, manifests: [], errors: [] },
          { prune: true },
          options.initiator ?? { username: "unknown" },
        );
        if (operation.phase !== "Succeeded") throw new CascadeDeleteError(name, operation);
      }
      await this.store.deleteApplication(name);
      this.metrics.forget(name);
      await this.#event(name, {
        type: "Normal",
        reason: "ApplicationDeleted",
        message: `application ${name} deleted${options.cascade ? " with cascade" : ""}`,
      });
      return operation;
    });
  }

  // ------------------------------------------------------------------ reconciliation

  /** Compares Git with Cloudflare, stores the status and runs automated sync when due. */
  async refresh(
    name: string,
    options: { hard?: boolean; trigger?: ReconcileTrigger } = {},
  ): Promise<ApplicationView> {
    return this.#locks.run(name, async () => {
      const application = await this.store.getApplication(name);
      if (!application) throw new ApplicationNotFoundError(name);
      await this.#reconcile(application, options);
      return { application, status: await this.store.getStatus(name) };
    });
  }

  async #render(
    app: Application,
    options: { hard?: boolean; revision?: string },
  ): Promise<RenderedSource> {
    return this.sources.render(app, { force: options.hard, revision: options.revision });
  }

  async #compare(app: Application, rendered: RenderInput, hard = false) {
    const ctx = await this.#runtime.context(app, rendered.snapshot, { hard });
    const comparison = await compareApplication({
      app,
      manifests: rendered.manifests,
      manifestErrors: rendered.errors,
      revision: rendered.revision,
      registry: this.registry,
      ctx,
      records: await this.store.listOwned(app.metadata.name),
      ownerOf: (kind, externalId) => this.store.findOwner(kind, externalId),
      clock: this.#clock,
      concurrency: this.#resourceConcurrency,
    });
    return { ctx, comparison };
  }

  async #reconcile(
    app: Application,
    options: { hard?: boolean; trigger?: ReconcileTrigger },
  ): Promise<void> {
    const name = app.metadata.name;
    const started = Date.now();
    this.#logger.debug("reconciling", {
      app: name,
      trigger: options.trigger ?? "manual",
      hard: options.hard === true,
    });
    const previous = await this.store.getStatus(name);
    const now = this.#clock().toISOString();
    let rendered: RenderedSource;
    let comparison: Comparison<CloudflareContext>;
    try {
      rendered = await this.#render(app, options);
      ({ comparison } = await this.#compare(app, rendered, options.hard));
    } catch (error) {
      const message = errorMessage(error);
      this.#logger.warn("comparison failed", { app: name, error: message });
      const condition: Condition = { type: "ComparisonError", message, lastTransitionTime: now };
      await this.store.putStatus(name, {
        ...previous,
        sync: { ...previous?.sync, status: "Unknown", comparedAt: now },
        health: previous?.health ?? { status: "Unknown" },
        conditions: [condition],
        resources: previous?.resources ?? [],
        counts: previous?.counts ?? countResources([]),
        reconciledAt: now,
      });
      this.metrics.reconciled(name, "error", Date.now() - started);
      return;
    }

    let status = comparisonToStatus(comparison, previous, now);
    if (
      previous?.sync.status === "Synced" &&
      status.sync.status === "OutOfSync" &&
      previous.sync.revision === status.sync.revision
    ) {
      const drifted = status.resources
        .filter((r) => r.status === "OutOfSync")
        .map((r) => `${r.kind}/${r.name}`);
      await this.#event(name, {
        type: "Warning",
        reason: "DriftDetected",
        message: `live state drifted from Git: ${drifted.join(", ")}`,
      });
    }

    const decision = decideAutoSync(app, previous, comparison, {
      now: this.#clock(),
      selfHealBackoffMs: this.#selfHealBackoff,
    });
    status.autoSyncMessage = decision.sync ? undefined : decision.message;
    await this.store.putStatus(name, status);
    this.metrics.reconciled(name, "ok", Date.now() - started);
    this.metrics.setAppStatus(name, status);

    if (!decision.sync) return;
    this.#logger.info("automated sync", {
      app: name,
      reason: decision.reason,
      revision: comparison.revision,
    });
    await this.#event(name, {
      type: "Normal",
      reason: `AutoSync${decision.reason}`,
      message: `automated sync (${decision.reason}) to ${comparison.revision ?? "unknown"}`,
    });
    const operation = await this.#syncWith(
      app,
      rendered,
      { prune: decision.prune },
      { automated: true },
      comparison,
    );
    status = (await this.store.getStatus(name)) ?? status;
    const failed = operation.phase !== "Succeeded";
    await this.store.putStatus(name, {
      ...status,
      lastAutoSyncAttemptAt: operation.startedAt,
      lastAutoSyncRevision: comparison.revision,
      autoSyncFailures: failed
        ? (previous?.lastAutoSyncRevision === comparison.revision
            ? (previous?.autoSyncFailures ?? 0)
            : 0) + 1
        : 0,
    });
  }

  // ------------------------------------------------------------------ sync

  /**
   * Manual sync (UI/CLI/API): renders the latest (or requested) revision and
   * applies it. Failures are returned as the operation's phase, not thrown.
   */
  async sync(name: string, options: SyncOptions, initiator: Initiator): Promise<OperationState> {
    return this.#locks.run(name, async () => {
      const app = await this.store.getApplication(name);
      if (!app) throw new ApplicationNotFoundError(name);
      let rendered: RenderedSource;
      try {
        rendered = await this.#render(app, { hard: true, revision: options.revision });
      } catch (error) {
        const operation = this.#operation(options, initiator, undefined);
        return this.#finish(app, {
          ...operation,
          phase: "Error",
          message: errorMessage(error),
          finishedAt: this.#clock().toISOString(),
        });
      }
      const operation = await this.#syncWith(app, rendered, options, initiator);
      if (operation.phase === "Succeeded" && !options.dryRun) {
        const status = await this.store.getStatus(name);
        if (status) await this.store.putStatus(name, { ...status, autoSyncFailures: 0 });
      }
      return operation;
    });
  }

  #operation(
    options: SyncOptions,
    initiator: Initiator,
    revision: string | undefined,
  ): OperationState {
    return {
      id: this.#newId(),
      phase: "Running",
      startedAt: this.#clock().toISOString(),
      initiatedBy: initiator,
      options,
      revision,
      resources: [],
    };
  }

  async #syncWith(
    app: Application,
    rendered: RenderInput,
    options: SyncOptions,
    initiator: Initiator,
    existing?: Comparison<CloudflareContext>,
  ): Promise<OperationState> {
    const name = app.metadata.name;
    let operation = this.#operation(options, initiator, rendered.revision);
    const previous = await this.store.getStatus(name);
    if (!options.dryRun) {
      await this.store.putStatus(name, {
        ...this.#emptyStatus(previous),
        operationState: operation,
      });
    }
    try {
      const { ctx, comparison } = existing
        ? { ctx: await this.#runtime.context(app, rendered.snapshot), comparison: existing }
        : await this.#compare(app, rendered, true);
      const plan = planSync(comparison, {
        prune: options.prune ?? false,
        resources: options.resources,
      });
      if (options.dryRun) {
        const resources = planToResults(plan);
        return {
          ...operation,
          phase: "Succeeded",
          finishedAt: this.#clock().toISOString(),
          message: `dry run: ${resources.filter((r) => r.status === "Planned").length} change(s) planned`,
          resources,
        };
      }
      const result = await executeSync({
        comparison,
        plan,
        ctx,
        concurrency: Math.max(1, Math.floor(this.#resourceConcurrency / 2)),
        clock: this.#clock,
        sink: {
          putRecord: (record) => this.store.putOwned(record),
          deleteRecord: (appName, kind, resourceName) =>
            this.store.deleteOwned(appName, kind, resourceName),
          event: (event) => this.#event(name, event),
        },
      });
      operation = {
        ...operation,
        phase: result.phase,
        message: result.message,
        resources: result.resources,
        finishedAt: this.#clock().toISOString(),
      };
    } catch (error) {
      operation = {
        ...operation,
        phase: "Error",
        message: errorMessage(error),
        finishedAt: this.#clock().toISOString(),
      };
    }
    return this.#finish(app, operation, rendered);
  }

  async #finish(
    app: Application,
    operation: OperationState,
    rendered?: RenderInput,
  ): Promise<OperationState> {
    const name = app.metadata.name;
    const entry: HistoryEntry = {
      id: operation.id,
      app: name,
      revision: operation.revision,
      phase: operation.phase,
      startedAt: operation.startedAt,
      finishedAt: operation.finishedAt,
      initiatedBy: operation.initiatedBy,
      dryRun: false,
      prune: operation.options.prune ?? false,
      message: operation.message,
      resources: operation.resources,
    };
    await this.store.appendHistory(entry);
    this.metrics.synced(name, operation.phase, operation.initiatedBy.automated === true);
    await this.#event(name, {
      type: operation.phase === "Succeeded" ? "Normal" : "Warning",
      reason: operation.phase === "Succeeded" ? "OperationCompleted" : "OperationFailed",
      message: `sync ${operation.phase.toLowerCase()}${operation.message ? `: ${operation.message}` : ""}`,
    });

    // Re-compare so the stored status reflects the post-sync live state.
    let status = this.#emptyStatus(await this.store.getStatus(name));
    if (
      rendered &&
      (rendered.manifests.length > 0 || rendered.errors.length > 0) &&
      (await this.store.getApplication(name))
    ) {
      try {
        const { comparison } = await this.#compare(app, rendered);
        status = comparisonToStatus(comparison, status, this.#clock().toISOString());
      } catch (error) {
        this.#logger.warn("post-sync comparison failed", { app: name, error: errorMessage(error) });
      }
    }
    const succeeded = operation.phase === "Succeeded";
    const syncError: Condition[] = succeeded
      ? []
      : [
          {
            type: "SyncError",
            message: operation.message ?? operation.phase,
            lastTransitionTime: operation.finishedAt ?? operation.startedAt,
          },
        ];
    await this.store.putStatus(name, {
      ...status,
      conditions: [...status.conditions.filter((c) => c.type !== "SyncError"), ...syncError],
      operationState: operation,
      ...(succeeded
        ? { lastSyncedRevision: operation.revision, lastSyncedAt: operation.finishedAt }
        : {}),
    });
    this.metrics.setAppStatus(name, status);
    return operation;
  }

  #emptyStatus(previous: AppStatus | undefined): AppStatus {
    return (
      previous ?? {
        sync: { status: "Unknown" },
        health: { status: "Unknown" },
        conditions: [],
        resources: [],
        counts: countResources([]),
      }
    );
  }

  // ------------------------------------------------------------------ queries

  /** Diff of every resource as of the last comparison (`refresh` first for live data). */
  async diff(name: string, options: { refresh?: boolean } = {}): Promise<DiffView> {
    if (options.refresh) await this.refresh(name, { hard: true, trigger: "manual" });
    const { status } = await this.getApplication(name);
    return {
      app: name,
      revision: status?.sync.revision,
      comparedAt: status?.sync.comparedAt,
      resources: (status?.resources ?? []).map((r) => ({
        kind: r.kind,
        name: r.name,
        scope: r.scope,
        status: r.status,
        reason: r.reason,
        requiresPruning: r.requiresPruning,
        changes: r.diff ?? [],
        unified:
          r.status === "Synced"
            ? ""
            : unifiedDiff(r.live ?? null, r.requiresPruning ? null : (r.desired ?? null)),
      })),
    };
  }

  /** Sync operations, newest first. */
  history(name: string, limit?: number): Promise<HistoryEntry[]> {
    return this.store.listHistory(name, limit);
  }

  /** Events, newest first. */
  events(name: string, limit?: number): Promise<AppEvent[]> {
    return this.store.listEvents(name, limit);
  }

  /**
   * Handles a Git push notification: invalidates the source cache and queues
   * every Application tracking the pushed repository/branch.
   */
  async notifyPush(push: PushNotification): Promise<string[]> {
    const repo = normalizeRepoURL(push.repoURL);
    const branch = push.ref?.replace(/^refs\/(heads|tags)\//, "");
    this.sources.invalidate(push.repoURL);
    const matched: string[] = [];
    for (const app of await this.store.listApplications()) {
      if (normalizeRepoURL(app.spec.source.repoURL) !== repo) continue;
      const target = app.spec.source.targetRevision;
      if (branch && target !== "HEAD" && target !== branch && target !== push.revision) continue;
      matched.push(app.metadata.name);
      if (this.#owns(app.metadata.name)) this.enqueue(app.metadata.name, { trigger: "webhook" });
    }
    return matched;
  }

  /** Prometheus exposition of controller metrics. */
  renderMetrics(): string {
    return this.metrics.render({
      cloudflareRequests: this.#runtime.requestCount(),
      queueDepth: this.#queue.size,
    });
  }

  async #event(app: string, event: Omit<AppEvent, "id" | "app" | "at">): Promise<void> {
    await this.store.appendEvent({
      id: this.#newId(),
      app,
      at: this.#clock().toISOString(),
      ...event,
    });
  }
}

/**
 * Upserts Application manifests (bootstrap / app-of-apps). Runs sequentially
 * so events are ordered and the first invalid manifest stops the bootstrap
 * with its position in the error message.
 */
export async function bootstrapApplications(
  controller: ApplicationController,
  applications: readonly unknown[],
): Promise<string[]> {
  const names: string[] = [];
  for (const [index, input] of applications.entries()) {
    try {
      names.push(
        (await controller.createApplication(input, { upsert: true })).application.metadata.name,
      );
    } catch (error) {
      throw new Error(`application manifest #${index}: ${errorMessage(error)}`, { cause: error });
    }
  }
  return names;
}
