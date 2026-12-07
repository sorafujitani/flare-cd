# Architecture

flare-cd ports Argo CD's "Application + continuous reconciliation" model to
Cloudflare. Git is the source of truth for desired state, the Cloudflare API
for live state, and a small store keeps what neither can: Application
registrations, status, ownership and history.

## Components

| Component              | Package                                | Responsibility                                                                                                                                                                                                                  |
| ---------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source Controller      | `@flare-cd/source`                     | Resolves `targetRevision` to a commit, caches immutable snapshots, renders manifests under `source.path`. Providers: git CLI (any host), GitHub REST API (works on Workers), local directory (opt-in on the server), in-memory. |
| Application Controller | `@flare-cd/controller`                 | Work queue, periodic/webhook/manual triggers, per-Application locking, automated sync policy, retry/backoff, events, metrics, sharding.                                                                                         |
| Resource Reconcilers   | `@flare-cd/cloudflare`                 | One handler per kind: lookup, normalization, create/update/delete.                                                                                                                                                              |
| Live Inventory         | `@flare-cd/cloudflare`                 | TTL cache of list endpoints per scope (zone/account); writes invalidate their scope; hard refresh clears it.                                                                                                                    |
| Diff Engine            | `@flare-cd/core`                       | Field-level diff of normalized states, `ignoreDifferences`, unified YAML diff.                                                                                                                                                  |
| Sync Engine            | `@flare-cd/core`                       | Plans create/update/adopt/delete/orphan steps, orders them by wave and references, executes level by level with bounded concurrency.                                                                                            |
| Status Store           | `@flare-cd/store`                      | Applications, status, ownership records, history, events (memory, node:sqlite, Durable Objects SQLite).                                                                                                                         |
| API / UI / CLI         | `@flare-cd/api`, `apps/ui`, `apps/cli` | REST API with RBAC and webhooks, Argo-like UI, `cfops`.                                                                                                                                                                         |

`core`, `cloudflare`, `source`, `store`, `controller`, `api` and `client` only
use web-standard APIs (`fetch`, WebCrypto, streams). Node-specific code lives
under `src/node/` subpath exports. A lint rule enforces this, so the
same controller runs on Node.js (`apps/server`) and on Workers + Durable
Objects (`apps/worker`).

## Reconciliation loop

1. **Observe** – render manifests for the resolved revision; locate each
   desired object (by owned id first, then by natural identity) and every
   owned object no longer declared. Lists come from the inventory cache.
2. **Normalize** – each handler maps both the manifest and the API object to
   the same canonical JSON (sorted lists, defaults filled in, read-only and
   server-generated fields removed, secrets reduced to hashes).
3. **Diff** – canonical JSON is compared field by field; `ignoreDifferences`
   pointers are removed from both sides first.
4. **Act** – the sync policy decides whether to apply (see below). Steps run in
   dependency order; failures skip dependents but not unrelated resources.
5. **Status** – sync status (`Synced`/`OutOfSync`/`Unknown`), aggregated health,
   conditions (`InvalidSpecError`, `ComparisonError`, `OwnershipConflict`,
   `SyncError`), operation state, history and events are persisted.

### Normalization contract

Fields declared in a manifest are authoritative. Optional fields left out of a
manifest are unmanaged unless the handler declares a default (e.g. DNS `ttl: 1`,
`comment: null`, Ruleset rule `enabled: true`). This avoids perpetual drift
from server-side defaults while still catching changes to everything the user
declared.

### Resource status reasons

| Reason            | Meaning                                                 | Sync action                                                           |
| ----------------- | ------------------------------------------------------- | --------------------------------------------------------------------- |
| `Missing`         | Declared, absent in Cloudflare                          | create                                                                |
| `Modified`        | Owned, differs                                          | update                                                                |
| `Unmanaged`       | Exists with matching identity, not yet owned            | adopt (update if it differs)                                          |
| `RequiresPruning` | Owned, removed from Git                                 | delete, or orphan with `deletionPolicy: Orphan` / non-deletable kinds |
| `Conflict`        | Owned by another Application (or `AdoptExisting=false`) | skipped                                                               |
| `Error`           | Comparison failed                                       | skipped                                                               |

## Automated sync policy

- A new Git revision is synced automatically when `syncPolicy.automated` is set.
- Drift on an already-synced revision is corrected only with `selfHeal: true`
  (at most once per `FLARECD_SELF_HEAL_BACKOFF`).
- Pruning requires `prune: true` (or `--prune` on manual sync).
- If manifests fail to load, the comparison is `Unknown` and nothing is pruned.
- If Git renders zero resources, automated sync is refused unless `allowEmpty: true`.
- Failed automated syncs retry with exponential backoff (`syncPolicy.retry`,
  default 5 attempts, 5 s × 2ⁿ up to 3 m) and then wait for a new revision or a
  manual sync.

To pause automation during an incident, disable it on the Application
(`cfops app set <name> --auto=false` or the UI toggle).

## Ownership and pruning

Ownership records (`app`, `kind`, `name`, Cloudflare id, scope, deletion policy,
applied hash, handler attributes) are written after every successful apply.
Only objects with a record are pruned, so resources created by hand are never
deleted. Renaming a manifest keeps the object: the old record is released and
the new manifest adopts it. With `RespectOwnership=true` (default) an object
owned by another Application is reported as a conflict instead of being
overwritten.

Deleting an Application with `cascade=true` (`cfops app delete <name> --cascade`)
prunes every owned object first, honouring `deletionPolicy: Orphan`. If any
prune fails, the Application and its ownership records are kept and the API
answers `409 CascadeDeleteFailed`, so the delete can be retried. Without
`cascade`, the Cloudflare objects are left in place and only the
Application, its status and its ownership records are removed (history and
events are kept).

Worker script content cannot be read back cheaply. The controller stores the
content hash it deployed together with the etag Cloudflare returned; a
different live etag is reported as content drift.

## Sync options

`syncPolicy.syncOptions` accepts `Name=true|false`:

| Option                   | Default | Effect                                                      |
| ------------------------ | ------- | ----------------------------------------------------------- |
| `RespectOwnership`       | true    | Report objects owned by other Applications as conflicts     |
| `AdoptExisting`          | true    | Adopt existing unowned objects that match a manifest        |
| `ApplyOutOfSyncOnly`     | true    | When false, re-apply every resource on sync                 |
| `Validate` / `PruneLast` | true    | Reserved; validation always runs and prunes always run last |

## Scaling

- Applications are reconciled concurrently (`FLARECD_APP_CONCURRENCY`), each
  with bounded per-resource concurrency. The work queue deduplicates triggers:
  an Application is never reconciled twice at the same time, and a trigger
  that arrives during a run causes exactly one follow-up run. Manual syncs,
  refreshes and deletes of the same Application are serialized by a
  per-Application lock.
- Clients sharing an API token share one token bucket; 429 responses pause the
  bucket for `Retry-After`.
- `FLARECD_SHARD=i/n` partitions Applications by name hash across replicas
  (each replica needs its own database or a shared one for read-only API use).
- On Workers, one Durable Object hosts the control plane; its alarm drives the
  loop and a cron trigger re-arms it.

## Known limitations

- Two Applications that create the _same new_ object at the same moment can
  both create it (ownership is checked when comparing, not inside a global
  transaction). Sequential runs report a conflict.
- Zones themselves, Worker versions/deployments (gradual rollouts), Pages
  deployments and D1 migrations are intentionally left to CI.
- Authentication is bearer-token based; OIDC/SSO must be added in front of the API.
