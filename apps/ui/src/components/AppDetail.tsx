import type { ApplicationView, ResourceStatus } from "@flare-cd/core";
import { Fragment, useMemo, useState } from "react";
import { apiClient, describeError, timeAgo, usePolling } from "../api.ts";
import { HealthBadge, PhaseBadge, SyncBadge } from "./Badges.tsx";
import { DiffPanel } from "./DiffPanel.tsx";

type Tab = "resources" | "history" | "events";

export function AppDetail({ name }: { name: string }) {
  const view = usePolling(() => apiClient().getApplication(name), [name]);
  const [tab, setTab] = useState<Tab>("resources");
  const [selected, setSelected] = useState<string>();
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string }>();
  const [busy, setBusy] = useState(false);
  const [showSync, setShowSync] = useState(false);

  const run = async (label: string, action: () => Promise<string>) => {
    setBusy(true);
    setMessage(undefined);
    try {
      setMessage({ kind: "ok", text: `${label}: ${await action()}` });
      view.reload();
    } catch (error) {
      setMessage({ kind: "error", text: describeError(error) });
    } finally {
      setBusy(false);
    }
  };

  if (view.error && !view.data)
    return (
      <div className="error" role="alert">
        {view.error}
      </div>
    );
  if (!view.data) return <p className="muted">Loading…</p>;
  const { application: app, status } = view.data;
  const resource = status?.resources.find((r) => `${r.kind}/${r.name}` === selected);

  return (
    <section className="detail">
      <div className="toolbar">
        <a href="#/" className="back">
          <span aria-hidden="true">←</span> Applications
        </a>
        <h1>{app.metadata.name}</h1>
        <SyncBadge status={status?.sync.status} />
        <HealthBadge status={status?.health.status} />
        <div className="spacer" />
        <button
          type="button"
          disabled={busy}
          aria-expanded={showSync}
          onClick={() => setShowSync((v) => !v)}
        >
          Sync
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() =>
            void run(
              "Refresh",
              async () => (await apiClient().refresh(name)).status?.sync.status ?? "done",
            )
          }
        >
          Refresh
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() =>
            void run(
              "Hard refresh",
              async () =>
                (await apiClient().refresh(name, { hard: true })).status?.sync.status ?? "done",
            )
          }
        >
          Hard refresh
        </button>
      </div>

      {showSync && (
        <SyncDialog
          view={view.data}
          busy={busy}
          onCancel={() => setShowSync(false)}
          onSync={(options) =>
            void run(options.dryRun ? "Dry run" : "Sync", async () => {
              setShowSync(false);
              const op = await apiClient().sync(name, options);
              return `${op.phase} – ${op.message ?? ""}`;
            })
          }
        />
      )}
      {message && (
        <div
          className={message.kind === "ok" ? "notice" : "error"}
          role={message.kind === "ok" ? "status" : "alert"}
        >
          {message.text}
        </div>
      )}

      <Summary
        view={view.data}
        onPolicyChange={(automated) =>
          void run("Sync policy", async () => {
            const updated = await apiClient().patchSyncPolicy(name, { automated });
            return updated.application.spec.syncPolicy.automated ? "automated" : "manual";
          })
        }
        busy={busy}
      />

      <div className="tabs" role="tablist" aria-label="Application details">
        {(["resources", "history", "events"] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={tab === t ? "active" : ""}
            onClick={() => setTab(t)}
          >
            {t[0]?.toUpperCase()}
            {t.slice(1)}
          </button>
        ))}
      </div>

      <div className={resource ? "with-panel" : ""}>
        <div>
          {tab === "resources" && (
            <ResourceTree
              appName={name}
              resources={status?.resources ?? []}
              selected={selected}
              onSelect={setSelected}
            />
          )}
          {tab === "history" && <History name={name} />}
          {tab === "events" && <Events name={name} />}
        </div>
        {resource && tab === "resources" && (
          <DiffPanel resource={resource} onClose={() => setSelected(undefined)} />
        )}
      </div>
    </section>
  );
}

function Summary({
  view,
  onPolicyChange,
  busy,
}: {
  view: ApplicationView;
  onPolicyChange: (automated: { prune: boolean; selfHeal: boolean } | null) => void;
  busy: boolean;
}) {
  const { application: app, status } = view;
  const automated = app.spec.syncPolicy.automated;
  const op = status?.operationState;
  return (
    <div className="summary-grid">
      <div className="box">
        <h3>Source</h3>
        <p>{app.spec.source.repoURL}</p>
        <p className="muted">
          {app.spec.source.path} @ {app.spec.source.targetRevision}
        </p>
        <p className="muted">
          Revision <code>{status?.sync.revision?.slice(0, 12) ?? "-"}</code> · compared{" "}
          {timeAgo(status?.sync.comparedAt)}
        </p>
      </div>
      <div className="box">
        <h3>Destination</h3>
        <p>Account {app.spec.destination.accountId}</p>
        <p className="muted">
          {app.spec.destination.zones
            ? `Zones: ${app.spec.destination.zones.join(", ")}`
            : "All zones"}
        </p>
      </div>
      <div className="box">
        <h3>Sync policy</h3>
        <label className="toggle">
          <input
            type="checkbox"
            disabled={busy}
            checked={Boolean(automated)}
            onChange={(e) =>
              onPolicyChange(e.target.checked ? { prune: false, selfHeal: false } : null)
            }
          />
          Automated
        </label>
        <label className="toggle">
          <input
            type="checkbox"
            disabled={busy || !automated}
            checked={automated?.prune ?? false}
            onChange={(e) =>
              onPolicyChange({ prune: e.target.checked, selfHeal: automated?.selfHeal ?? false })
            }
          />
          Prune
        </label>
        <label className="toggle">
          <input
            type="checkbox"
            disabled={busy || !automated}
            checked={automated?.selfHeal ?? false}
            onChange={(e) =>
              onPolicyChange({ prune: automated?.prune ?? false, selfHeal: e.target.checked })
            }
          />
          Self heal
        </label>
        {status?.autoSyncMessage && <p className="muted">{status.autoSyncMessage}</p>}
      </div>
      <div className="box">
        <h3>Last operation</h3>
        {op ? (
          <>
            <p>
              <PhaseBadge phase={op.phase} /> {timeAgo(op.finishedAt ?? op.startedAt)} by{" "}
              {op.initiatedBy.automated ? "automated sync" : (op.initiatedBy.username ?? "unknown")}
            </p>
            <p className="muted">{op.message}</p>
          </>
        ) : (
          <p className="muted">No sync yet</p>
        )}
      </div>
      {(status?.conditions ?? []).map((c) => (
        <div key={c.type} className="condition">
          <strong>{c.type}</strong>
          <pre>{c.message}</pre>
        </div>
      ))}
    </div>
  );
}

function SyncDialog({
  view,
  busy,
  onCancel,
  onSync,
}: {
  view: ApplicationView;
  busy: boolean;
  onCancel: () => void;
  onSync: (options: {
    prune: boolean;
    dryRun: boolean;
    resources?: { kind: string; name: string }[];
  }) => void;
}) {
  const outOfSync = (view.status?.resources ?? []).filter((r) => r.status !== "Synced");
  const [prune, setPrune] = useState(view.application.spec.syncPolicy.automated?.prune ?? false);
  const [dryRun, setDryRun] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const toggle = (key: string) =>
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  return (
    <div className="dialog" role="dialog" aria-labelledby="sync-dialog-title">
      <h3 id="sync-dialog-title">Synchronize {view.application.metadata.name}</h3>
      <label className="toggle">
        <input type="checkbox" checked={prune} onChange={(e) => setPrune(e.target.checked)} /> Prune
        resources removed from Git
      </label>
      <label className="toggle">
        <input type="checkbox" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} /> Dry
        run
      </label>
      {outOfSync.length > 0 && (
        <fieldset>
          <legend>Only these resources (optional)</legend>
          {outOfSync.map((r) => {
            const key = `${r.kind}/${r.name}`;
            return (
              <label key={key} className="toggle">
                <input type="checkbox" checked={picked.has(key)} onChange={() => toggle(key)} />{" "}
                {key} <span className="muted">({r.reason})</span>
              </label>
            );
          })}
        </fieldset>
      )}
      <div className="actions">
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            onSync({
              prune,
              dryRun,
              resources:
                picked.size > 0
                  ? [...picked].map((key) => ({
                      kind: key.split("/")[0] ?? "",
                      name: key.split("/").slice(1).join("/"),
                    }))
                  : undefined,
            })
          }
        >
          {dryRun ? "Preview" : "Synchronize"}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Application → kind → resource tree, Argo CD style. */
function ResourceTree({
  appName,
  resources,
  selected,
  onSelect,
}: {
  appName: string;
  resources: ResourceStatus[];
  selected?: string;
  onSelect: (key: string) => void;
}) {
  const groups = useMemo(() => {
    const map = new Map<string, ResourceStatus[]>();
    for (const r of resources) map.set(r.kind, [...(map.get(r.kind) ?? []), r]);
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [resources]);
  if (resources.length === 0) return <p className="muted">No resources.</p>;
  return (
    <div className="tree">
      <div className="node root">
        <span className="kind">Application</span> {appName}
      </div>
      {groups.map(([kind, items]) => (
        <div key={kind} className="branch">
          <div className="node group">
            <span className="kind">{kind}</span> {items.length}
          </div>
          <ul>
            {items.map((r) => {
              const key = `${r.kind}/${r.name}`;
              return (
                <li key={key}>
                  <button
                    type="button"
                    className={`node leaf ${selected === key ? "selected" : ""} status-${r.status}`}
                    aria-pressed={selected === key}
                    onClick={() => onSelect(key)}
                  >
                    <span className="name">{r.name}</span>
                    <span className="scope">{r.scope}</span>
                    <SyncBadge status={r.status} />
                    <HealthBadge status={r.health.status} />
                    {r.reason && (
                      <span className={`reason reason-${r.reason}`}>
                        {r.requiresPruning && r.willOrphan ? "Orphan on prune" : r.reason}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function History({ name }: { name: string }) {
  const history = usePolling(() => apiClient().history(name, 50), [name], 10_000);
  const [open, setOpen] = useState<string>();
  if (history.error)
    return (
      <div className="error" role="alert">
        {history.error}
      </div>
    );
  if (!history.data) return <p className="muted">Loading…</p>;
  if (history.data.length === 0) return <p className="muted">No sync operations yet.</p>;
  return (
    <table className="list">
      <thead>
        <tr>
          <th>Started</th>
          <th>Phase</th>
          <th>Revision</th>
          <th>Initiated by</th>
          <th>Message</th>
        </tr>
      </thead>
      <tbody>
        {history.data.map((entry) => (
          <Fragment key={entry.id}>
            <tr>
              <td title={entry.startedAt}>
                <button
                  type="button"
                  className="link"
                  aria-expanded={open === entry.id}
                  aria-label={`Show resources of the operation started ${timeAgo(entry.startedAt)}`}
                  onClick={() => setOpen(open === entry.id ? undefined : entry.id)}
                >
                  {timeAgo(entry.startedAt)}
                </button>
              </td>
              <td>
                <PhaseBadge phase={entry.phase} />
              </td>
              <td>
                <code>{entry.revision?.slice(0, 12) ?? "-"}</code>
              </td>
              <td>
                {entry.initiatedBy.automated ? "automated" : (entry.initiatedBy.username ?? "-")}
              </td>
              <td>{entry.message}</td>
            </tr>
            {open === entry.id && (
              <tr>
                <td colSpan={5}>
                  <ul className="results">
                    {entry.resources.map((r) => (
                      <li key={`${r.kind}/${r.name}`} className={`result-${r.status}`}>
                        {r.action} {r.kind}/{r.name}: {r.status}
                        {r.message ? ` – ${r.message}` : ""}
                      </li>
                    ))}
                  </ul>
                </td>
              </tr>
            )}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}

function Events({ name }: { name: string }) {
  const events = usePolling(() => apiClient().events(name, 200), [name]);
  if (events.error)
    return (
      <div className="error" role="alert">
        {events.error}
      </div>
    );
  if (!events.data) return <p className="muted">Loading…</p>;
  return (
    <table className="list">
      <thead>
        <tr>
          <th>Time</th>
          <th>Type</th>
          <th>Reason</th>
          <th>Object</th>
          <th>Message</th>
        </tr>
      </thead>
      <tbody>
        {events.data.map((e) => (
          <tr key={e.id} className={e.type === "Warning" ? "warning" : ""}>
            <td title={e.at}>{timeAgo(e.at)}</td>
            <td>{e.type}</td>
            <td>{e.reason}</td>
            <td>{e.kind ? `${e.kind}/${e.name}` : "-"}</td>
            <td>{e.message}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
