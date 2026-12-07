import type {
  AppStatus,
  ApplicationView,
  DiffView,
  HistoryEntry,
  ResourceStatus,
} from "@flare-cd/core";

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (text: string) =>
  useColor ? `\u001b[${code}m${text}\u001b[0m` : text;
export const color = {
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  cyan: paint(36),
  dim: paint(2),
  bold: paint(1),
};

export function table(headers: string[], rows: string[][]): string {
  // Strip ANSI codes when measuring.
  const ansi = new RegExp(`${String.fromCharCode(27)}\\[\\d+m`, "g");
  const visible = (s: string) => s.replace(ansi, "").length;
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => visible(r[i] ?? ""))));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c + " ".repeat((widths[i] ?? 0) - visible(c)))
      .join("  ")
      .trimEnd();
  return [line(headers.map((h) => color.bold(h))), ...rows.map(line)].join("\n");
}

function syncColor(status: string | undefined): string {
  if (status === "Synced") return color.green(status);
  if (status === "OutOfSync") return color.yellow(status);
  return color.dim(status ?? "Unknown");
}

function healthColor(status: string | undefined): string {
  if (status === "Healthy") return color.green(status);
  if (status === "Degraded" || status === "Missing") return color.red(status);
  if (status === "Progressing") return color.cyan(status);
  return color.dim(status ?? "Unknown");
}

function ago(iso: string | undefined): string {
  if (!iso) return "-";
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

export function formatAppList(apps: ApplicationView[], wide: boolean): string {
  const headers = ["NAME", "SYNC", "HEALTH", "REVISION", "RESOURCES", "LAST SYNC"];
  if (wide) headers.push("REPO", "PATH", "POLICY");
  return table(
    headers,
    apps.map(({ application, status }) => {
      const row = [
        application.metadata.name,
        syncColor(status?.sync.status),
        healthColor(status?.health.status),
        (status?.sync.revision ?? "-").slice(0, 12),
        status ? `${status.counts.synced}/${status.counts.total}` : "-",
        ago(status?.lastSyncedAt),
      ];
      if (wide) {
        const automated = application.spec.syncPolicy.automated;
        row.push(
          application.spec.source.repoURL,
          application.spec.source.path,
          automated
            ? `auto${automated.prune ? "+prune" : ""}${automated.selfHeal ? "+selfHeal" : ""}`
            : "manual",
        );
      }
      return row;
    }),
  );
}

function resourceRow(r: ResourceStatus): string[] {
  const reason = r.reason
    ? r.reason === "Error" || r.reason === "Conflict"
      ? color.red(r.reason)
      : r.reason
    : "";
  return [
    r.kind,
    r.name,
    r.scope ?? "-",
    syncColor(r.status),
    healthColor(r.health.status),
    reason,
    r.message ?? "",
  ];
}

export function formatApp(view: ApplicationView): string {
  const { application: app, status } = view;
  const automated = app.spec.syncPolicy.automated;
  const lines = [
    `${color.bold("Name:")}          ${app.metadata.name}`,
    `${color.bold("Source:")}        ${app.spec.source.repoURL} (${app.spec.source.path} @ ${app.spec.source.targetRevision})`,
    `${color.bold("Destination:")}   account ${app.spec.destination.accountId}${app.spec.destination.zones ? ` zones ${app.spec.destination.zones.join(", ")}` : ""}`,
    `${color.bold("Sync Policy:")}   ${automated ? `automated (prune=${automated.prune}, selfHeal=${automated.selfHeal})` : "manual"}`,
    `${color.bold("Sync Status:")}   ${syncColor(status?.sync.status)} to ${status?.sync.revision ?? "-"}`,
    `${color.bold("Health:")}        ${healthColor(status?.health.status)}`,
    `${color.bold("Last Sync:")}     ${status?.lastSyncedRevision ?? "-"} (${ago(status?.lastSyncedAt)})`,
  ];
  if (status?.operationState) {
    const op = status.operationState;
    lines.push(
      `${color.bold("Operation:")}     ${op.phase}${op.message ? ` - ${op.message}` : ""}`,
    );
  }
  if (status?.autoSyncMessage)
    lines.push(`${color.bold("Auto Sync:")}     ${status.autoSyncMessage}`);
  for (const condition of status?.conditions ?? []) {
    lines.push(color.red(`${condition.type}: ${condition.message}`));
  }
  lines.push(
    "",
    table(
      ["KIND", "NAME", "SCOPE", "STATUS", "HEALTH", "REASON", "MESSAGE"],
      (status?.resources ?? []).map(resourceRow),
    ),
  );
  return lines.join("\n");
}

export function formatDiff(diff: DiffView): string {
  const changed = diff.resources.filter((r) => r.status !== "Synced");
  if (changed.length === 0)
    return color.green(`${diff.app} is in sync with ${diff.revision ?? "Git"}`);
  return changed
    .map((r) => {
      const header = color.bold(`===== ${r.kind}/${r.name} (${r.reason ?? r.status}) =====`);
      const body = r.unified
        .split("\n")
        .map((line) =>
          line.startsWith("+") ? color.green(line) : line.startsWith("-") ? color.red(line) : line,
        )
        .join("\n");
      return `${header}\n${body}`;
    })
    .join("\n");
}

export function formatHistory(entries: HistoryEntry[]): string {
  return table(
    ["ID", "STARTED", "PHASE", "REVISION", "INITIATED BY", "PRUNE", "MESSAGE"],
    entries.map((e) => [
      e.id.slice(0, 8),
      e.startedAt,
      e.phase === "Succeeded" ? color.green(e.phase) : color.red(e.phase),
      (e.revision ?? "-").slice(0, 12),
      e.initiatedBy.automated ? "automated" : (e.initiatedBy.username ?? "-"),
      String(e.prune),
      e.message ?? "",
    ]),
  );
}

export function statusSummary(status: AppStatus | undefined): string {
  return `${syncColor(status?.sync.status)} / ${healthColor(status?.health.status)}`;
}
