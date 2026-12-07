import type { ResourceStatus } from "@flare-cd/core";
// Subpath import keeps zod and the engine out of the UI bundle.
import { diffLines, toYaml, type DiffLine } from "@flare-cd/core/text-diff";
import { useMemo, useState } from "react";

/** Desired vs live view of one resource, as unified or split YAML. */
export function DiffPanel({
  resource,
  onClose,
}: {
  resource: ResourceStatus;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const live = toYaml(resource.live ?? null);
  const desired = toYaml(resource.requiresPruning ? null : (resource.desired ?? null));
  const lines: DiffLine[] = useMemo(() => diffLines(live, desired), [live, desired]);

  return (
    <aside className="panel" aria-label={`${resource.kind}/${resource.name}`}>
      <header>
        <div>
          <div className="muted">{resource.kind}</div>
          <h2>{resource.name}</h2>
        </div>
        <button
          type="button"
          className="secondary"
          onClick={onClose}
          aria-label={`Close details of ${resource.kind}/${resource.name}`}
        >
          <span aria-hidden="true">✕</span>
        </button>
      </header>
      <dl className="meta">
        <dt>Status</dt>
        <dd>
          {resource.status}
          {resource.reason ? ` (${resource.reason})` : ""}
        </dd>
        <dt>Scope</dt>
        <dd>{resource.scope ?? "-"}</dd>
        <dt>Cloudflare id</dt>
        <dd>
          <code>{resource.externalId ?? "-"}</code>
        </dd>
        <dt>Source</dt>
        <dd>{resource.sourceFile ?? "-"}</dd>
        {resource.dependsOn && resource.dependsOn.length > 0 && (
          <>
            <dt>Depends on</dt>
            <dd>{resource.dependsOn.map((d) => `${d.kind}/${d.name}`).join(", ")}</dd>
          </>
        )}
        {resource.message && (
          <>
            <dt>Message</dt>
            <dd>{resource.message}</dd>
          </>
        )}
      </dl>
      {resource.diff && resource.diff.length > 0 && (
        <table className="changes">
          <thead>
            <tr>
              <th>Field</th>
              <th>Live</th>
              <th>Desired</th>
            </tr>
          </thead>
          <tbody>
            {resource.diff.map((change) => (
              <tr key={change.path}>
                <td>
                  <code>{change.path}</code>
                </td>
                <td className="del">
                  {change.from === undefined ? "∅" : JSON.stringify(change.from)}
                </td>
                <td className="add">{change.to === undefined ? "∅" : JSON.stringify(change.to)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="tabs small">
        <button
          type="button"
          className={mode === "unified" ? "active" : ""}
          onClick={() => setMode("unified")}
        >
          Unified
        </button>
        <button
          type="button"
          className={mode === "split" ? "active" : ""}
          onClick={() => setMode("split")}
        >
          Live | Desired
        </button>
      </div>
      {mode === "unified" ? (
        <pre className="diff">
          {lines.map((line, index) => (
            <div key={index} className={`line ${line.type}`}>
              <span className="gutter">
                {line.type === "add" ? "+" : line.type === "remove" ? "-" : " "}
              </span>
              {line.text}
            </div>
          ))}
        </pre>
      ) : (
        <div className="split">
          <pre className="diff">{live || "# not present in Cloudflare"}</pre>
          <pre className="diff">{desired || "# not declared in Git"}</pre>
        </div>
      )}
    </aside>
  );
}
