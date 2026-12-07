import type { HealthStatusCode, SyncStatusCode } from "@flare-cd/core";

const syncIcons: Record<SyncStatusCode, string> = { Synced: "✓", OutOfSync: "↻", Unknown: "?" };
const healthIcons: Record<HealthStatusCode, string> = {
  Healthy: "♥",
  Progressing: "◔",
  Degraded: "✕",
  Suspended: "‖",
  Missing: "!",
  Unknown: "?",
};

export function SyncBadge({ status }: { status?: SyncStatusCode }) {
  const value = status ?? "Unknown";
  return (
    <span className={`badge sync-${value}`} title={`Sync: ${value}`}>
      <span aria-hidden="true">{syncIcons[value]}</span> {value}
    </span>
  );
}

export function HealthBadge({ status }: { status?: HealthStatusCode }) {
  const value = status ?? "Unknown";
  return (
    <span className={`badge health-${value}`} title={`Health: ${value}`}>
      <span aria-hidden="true">{healthIcons[value]}</span> {value}
    </span>
  );
}

export function PhaseBadge({ phase }: { phase?: string }) {
  if (!phase) return null;
  return <span className={`badge phase-${phase}`}>{phase}</span>;
}
