import type { ApplicationView } from "@flare-cd/core";
import { useState } from "react";
import { apiClient, describeError, timeAgo, usePolling } from "../api.ts";
import { HealthBadge, SyncBadge } from "./Badges.tsx";

export function AppList() {
  const apps = usePolling(() => apiClient().listApplications(), []);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<string>();
  const [message, setMessage] = useState<string>();

  const act = async (name: string, action: "sync" | "refresh") => {
    setBusy(name);
    setMessage(undefined);
    try {
      if (action === "sync") await apiClient().sync(name);
      else await apiClient().refresh(name, { hard: true });
      apps.reload();
    } catch (error) {
      setMessage(describeError(error));
    } finally {
      setBusy(undefined);
    }
  };

  const items = (apps.data ?? []).filter((a) =>
    a.application.metadata.name.includes(filter.trim()),
  );
  const counts = (apps.data ?? []).reduce(
    (acc, a) => {
      acc[a.status?.sync.status ?? "Unknown"]++;
      return acc;
    },
    { Synced: 0, OutOfSync: 0, Unknown: 0 },
  );

  return (
    <section>
      <div className="toolbar">
        <h1>Applications</h1>
        <div className="summary" aria-label="Sync status summary">
          <span className="sync-Synced">{counts.Synced} Synced</span>
          <span className="sync-OutOfSync">{counts.OutOfSync} OutOfSync</span>
          <span className="sync-Unknown">{counts.Unknown} Unknown</span>
        </div>
        <input
          type="search"
          className="search"
          aria-label="Filter applications by name"
          placeholder="Filter applications"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      {apps.error && (
        <div className="error" role="alert">
          {apps.error}
        </div>
      )}
      {message && (
        <div className="error" role="alert">
          {message}
        </div>
      )}
      {apps.loading && !apps.data && <p className="muted">Loading…</p>}
      {apps.data && items.length === 0 && (
        <div className="empty">
          No Applications yet. Register one with{" "}
          <code>cfops app create -f apps/example-prod.yaml</code>.
        </div>
      )}
      <div className="grid">
        {items.map((view) => (
          <AppCard
            key={view.application.metadata.name}
            view={view}
            busy={busy === view.application.metadata.name}
            onAction={act}
          />
        ))}
      </div>
    </section>
  );
}

function AppCard({
  view,
  busy,
  onAction,
}: {
  view: ApplicationView;
  busy: boolean;
  onAction: (name: string, action: "sync" | "refresh") => void;
}) {
  const { application: app, status } = view;
  const name = app.metadata.name;
  const automated = app.spec.syncPolicy.automated;
  return (
    <article className={`card border-${status?.sync.status ?? "Unknown"}`}>
      <header>
        <a href={`#/apps/${encodeURIComponent(name)}`} className="card-title">
          {name}
        </a>
        <div className="badges">
          <SyncBadge status={status?.sync.status} />
          <HealthBadge status={status?.health.status} />
        </div>
      </header>
      <dl>
        <dt>Repository</dt>
        <dd title={app.spec.source.repoURL}>
          {app.spec.source.repoURL.replace(/^https?:\/\//, "")}
        </dd>
        <dt>Path</dt>
        <dd>
          {app.spec.source.path} @ {app.spec.source.targetRevision}
        </dd>
        <dt>Account</dt>
        <dd>{app.spec.destination.accountId}</dd>
        <dt>Policy</dt>
        <dd>
          {automated
            ? `Auto${automated.prune ? " · Prune" : ""}${automated.selfHeal ? " · Self Heal" : ""}`
            : "Manual"}
        </dd>
        <dt>Resources</dt>
        <dd>
          {status ? `${status.counts.synced}/${status.counts.total} synced` : "-"}
          {status && status.counts.requiresPruning > 0
            ? ` · ${status.counts.requiresPruning} to prune`
            : ""}
        </dd>
        <dt>Last sync</dt>
        <dd>{timeAgo(status?.lastSyncedAt)}</dd>
      </dl>
      <footer>
        <button
          type="button"
          disabled={busy}
          aria-label={`Sync ${name}`}
          onClick={() => onAction(name, "sync")}
        >
          Sync
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy}
          aria-label={`Hard refresh ${name}`}
          onClick={() => onAction(name, "refresh")}
        >
          Refresh
        </button>
      </footer>
    </article>
  );
}
