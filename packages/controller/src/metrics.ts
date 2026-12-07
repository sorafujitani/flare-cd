import type { AppStatus, OperationPhase } from "@flare-cd/core";

function labels(values: Record<string, string>): string {
  const body = Object.entries(values)
    .map(
      ([key, value]) =>
        `${key}="${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`,
    )
    .join(",");
  return body ? `{${body}}` : "";
}

/**
 * Minimal in-process Prometheus metrics (text exposition format 0.0.4).
 * Counters reset when the process restarts.
 */
export class Metrics {
  readonly #reconciles = new Map<string, number>();
  readonly #syncs = new Map<string, number>();
  readonly #apps = new Map<string, { sync: string; health: string; outOfSync: number }>();
  #reconcileSeconds = 0;
  #reconcileCount = 0;

  /** Records one comparison of `app` and how long it took. */
  reconciled(app: string, result: "ok" | "error", durationMs: number): void {
    const key = labels({ app, result });
    this.#reconciles.set(key, (this.#reconciles.get(key) ?? 0) + 1);
    this.#reconcileSeconds += durationMs / 1000;
    this.#reconcileCount++;
  }

  /** Records a finished sync operation. */
  synced(app: string, phase: OperationPhase, automated: boolean): void {
    const key = labels({ app, phase, automated: String(automated) });
    this.#syncs.set(key, (this.#syncs.get(key) ?? 0) + 1);
  }

  /** Updates the per-Application gauges. */
  setAppStatus(app: string, status: AppStatus): void {
    this.#apps.set(app, {
      sync: status.sync.status,
      health: status.health.status,
      outOfSync: status.counts.outOfSync,
    });
  }

  /** Drops the gauges of a deleted Application so it no longer appears as a series. */
  forget(app: string): void {
    this.#apps.delete(app);
  }

  /** Renders every metric; `extra` carries values owned by other components. */
  render(extra: { cloudflareRequests: number; queueDepth: number }): string {
    const lines = [
      "# HELP flarecd_app_info Application sync and health status.",
      "# TYPE flarecd_app_info gauge",
      ...[...this.#apps].map(
        ([app, s]) =>
          `flarecd_app_info${labels({ app, sync_status: s.sync, health_status: s.health })} 1`,
      ),
      "# HELP flarecd_app_out_of_sync_resources Resources currently OutOfSync.",
      "# TYPE flarecd_app_out_of_sync_resources gauge",
      ...[...this.#apps].map(
        ([app, s]) => `flarecd_app_out_of_sync_resources${labels({ app })} ${s.outOfSync}`,
      ),
      "# HELP flarecd_reconcile_total Reconciliations by result.",
      "# TYPE flarecd_reconcile_total counter",
      ...[...this.#reconciles].map(([key, value]) => `flarecd_reconcile_total${key} ${value}`),
      "# HELP flarecd_reconcile_duration_seconds Time spent comparing Applications.",
      "# TYPE flarecd_reconcile_duration_seconds summary",
      `flarecd_reconcile_duration_seconds_sum ${this.#reconcileSeconds.toFixed(3)}`,
      `flarecd_reconcile_duration_seconds_count ${this.#reconcileCount}`,
      "# HELP flarecd_sync_total Sync operations by phase.",
      "# TYPE flarecd_sync_total counter",
      ...[...this.#syncs].map(([key, value]) => `flarecd_sync_total${key} ${value}`),
      "# HELP flarecd_cloudflare_requests_total Cloudflare API requests sent (including retries).",
      "# TYPE flarecd_cloudflare_requests_total counter",
      `flarecd_cloudflare_requests_total ${extra.cloudflareRequests}`,
      "# HELP flarecd_queue_depth Applications waiting for or under reconciliation.",
      "# TYPE flarecd_queue_depth gauge",
      `flarecd_queue_depth ${extra.queueDepth}`,
    ];
    return `${lines.join("\n")}\n`;
  }
}
