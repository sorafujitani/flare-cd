# flare-cd

Argo CD style GitOps controller for Cloudflare. Declare zones, DNS, WAF rules,
Zero Trust, Workers, storage and Pages in Git; flare-cd continuously compares
them with your Cloudflare account, shows the drift, and syncs, self-heals or
prunes according to each Application's policy.

```text
Git (YAML) ──▶ Source Controller ──▶ desired state ─┐
                                                    ▼
Cloudflare API ◀── Sync Engine ◀── Diff Engine ◀── Reconciler (per resource kind)
       │                                            │
       └──────── Live Inventory (cache) ────────────┘──▶ Status store ──▶ API / UI / CLI
```

It does not depend on Kubernetes. The same controller runs as a Node.js
process (VM, container, Kubernetes Deployment) or on Cloudflare Workers with a
Durable Object.

## Features

- **Applications**: `gitops.cloudflare/v1` Applications pointing at a repo path,
  revision and Cloudflare account (optionally restricted to zones).
- **Continuous reconciliation**: periodic (default 3 minutes), Git webhooks, manual refresh.
- **Sync policies**: manual, automated, `prune`, `selfHeal`, `allowEmpty`, retry
  with exponential backoff, selective sync, dry run.
- **Ownership**: every managed object has an ownership record; pruning only
  touches owned objects, conflicts between Applications are reported,
  `deletionPolicy: Orphan` keeps objects in Cloudflare.
- **Diffs**: normalized, field-level diff and unified YAML diff per resource;
  `ignoreDifferences` with JSON pointers.
- **Dependency ordering**: references (`namespaceRef`, `policyRef`, ...) and
  `syncWave` determine apply order; deletes run in reverse.
- **Rate limiting**: token bucket per API token, `Retry-After` aware retries,
  and a live inventory cache so a refresh costs one API call per scope.
- **API, UI, CLI**: REST API with bearer-token RBAC, an Argo CD like web UI and
  the `cfops` CLI; Prometheus metrics at `/metrics`.

Supported resource kinds: `ZoneSettings`, `DNSRecord`, `Ruleset`,
`KVNamespace`, `R2Bucket`, `D1Database`, `AccessPolicy`, `AccessApplication`,
`PagesProject`, `Worker` (script, bindings, compatibility settings and routes).
See [docs/resources.md](docs/resources.md).

## Quick start (demo, no Cloudflare account needed)

Requirements: Node.js 24.11+ (26 recommended), pnpm 12, git.

```bash
pnpm install
pnpm demo        # builds the UI and starts the server against an in-memory fake Cloudflare API
```

Open http://localhost:8080. The demo registers the Applications in
[examples/cf-config/apps](examples/cf-config/apps) and serves the example
repository from disk, so editing files under `examples/cf-config/configs` is
picked up on the next reconciliation (30 s in demo mode). To use another port,
run the server directly: `FLARECD_DEMO=1 PORT=3000 node apps/server/src/main.ts`
(after `pnpm demo` has built the UI once).

The CLI runs from source; `alias cfops="node $PWD/apps/cli/src/main.ts"` makes
the `cfops` examples below work as written:

```bash
export FLARECD_SERVER=http://localhost:8080
node apps/cli/src/main.ts app list -o wide
node apps/cli/src/main.ts app diff example-stg
node apps/cli/src/main.ts app sync example-stg --dry-run
```

> The demo grants `admin` to anonymous requests. Do not expose it to a network.

## Running against Cloudflare

```bash
pnpm install
pnpm exec vp run --filter @flare-cd/ui build
CLOUDFLARE_API_TOKEN=... \
FLARECD_TOKENS="ci:operator:$(openssl rand -hex 24),me:admin:$(openssl rand -hex 24)" \
FLARECD_APPS=path/to/cf-config/apps \
GITHUB_TOKEN=... \
node apps/server/src/main.ts
```

Roles: `readonly` can read Applications, diffs, history and events;
`operator` can also refresh, sync and send Git webhooks; `admin` can also
create, delete and change sync policies. Put the server behind TLS; tokens are
sent as bearer tokens.

Register Applications at startup (`FLARECD_APPS`) or through the API/CLI:

```bash
cfops app create -f apps/example-prod.yaml
cfops app get example-prod
cfops app sync example-prod --prune
cfops app set example-prod --self-heal=false   # e.g. during an incident
```

`pnpm exec vp run --filter @flare-cd/cli build` bundles the CLI into
`apps/cli/dist/main.mjs`, a single file that runs with plain Node.js.

Container image: `docker build -t flare-cd .` (see [Dockerfile](Dockerfile)).
Cloudflare Workers: see [apps/worker](apps/worker) (`wrangler deploy`).

### Configuration (server)

| Variable                             | Default                  | Description                                                                                         |
| ------------------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------- |
| `PORT` / `HOST`                      | `8080` / `0.0.0.0`       | Listen address                                                                                      |
| `FLARECD_DATA_DIR`                   | `./data`                 | SQLite database and Git cache                                                                       |
| `FLARECD_DB`                         | `$DATA_DIR/flare-cd.db`  | SQLite path (`:memory:` for ephemeral)                                                              |
| `FLARECD_APPS`                       | –                        | Comma separated Application files/directories upserted at startup                                   |
| `FLARECD_TOKENS`                     | –                        | `name:role:token` entries; roles `readonly`, `operator`, `admin`                                    |
| `FLARECD_ANONYMOUS_ROLE`             | `none`                   | Role for requests without a token                                                                   |
| `FLARECD_RECONCILE_INTERVAL`         | `3m`                     | Default refresh interval (per-Application `spec.refreshInterval` overrides)                         |
| `FLARECD_SELF_HEAL_BACKOFF`          | `5s`                     | Minimum delay between self-heal attempts                                                            |
| `FLARECD_TICK_INTERVAL`              | `10s`                    | How often the scheduler looks for Applications that are due                                         |
| `FLARECD_APP_CONCURRENCY`            | `4`                      | Applications reconciled in parallel                                                                 |
| `FLARECD_GITHUB_WEBHOOK_SECRET`      | –                        | Enables `POST /api/v1/webhooks/github`                                                              |
| `FLARECD_ARTIFACT_HOSTS`             | –                        | Allow-list for Worker `scriptSource.type: artifact` downloads                                       |
| `FLARECD_ALLOW_LOCAL_SOURCES`        | `false` (`true` in demo) | Allow `file://` and absolute-path `repoURL`s (directories on the controller host)                   |
| `FLARECD_SHARD`                      | –                        | `index/total` to split Applications across controller replicas                                      |
| `CLOUDFLARE_API_TOKEN`               | –                        | Default API token (`CLOUDFLARE_API_TOKEN_<ACCOUNT_ID>` or `destination.credentialsRef` override it) |
| `GITHUB_TOKEN` / `FLARECD_GIT_TOKEN` | –                        | Git access (GitHub API provider / git CLI basic auth)                                               |
| `FLARECD_GIT_CACHE`                  | `$DATA_DIR/git`          | Bare clones used by the git CLI provider                                                            |
| `FLARECD_UI_DIR`                     | `apps/ui/dist`           | Built web UI; the API is served alone when it is missing                                            |
| `FLARECD_LOG_LEVEL`                  | `info`                   | `debug`, `info`, `warn` or `error`                                                                  |
| `FLARECD_LOG_FORMAT`                 | `json`                   | `json` or `pretty` (`pretty` by default in demo mode)                                               |
| `FLARECD_DEMO`                       | –                        | `1` runs against the in-memory fake Cloudflare API                                                  |

Worker `secret_text` bindings read `valueFrom.env` from the controller's
environment (or `FLARECD_SECRET_<KEY>` for `valueFrom.secret`).

## Repository layout

```text
packages/
  core/        Application & manifest model, diff engine, planner, sync engine (runtime-agnostic)
  cloudflare/  API client, rate limiter, inventory, resource reconcilers, fake API for tests
  source/      Source controller and providers (git CLI, GitHub API, local directory, in-memory)
  store/       State store: memory, SQL (node:sqlite, Durable Objects SQLite)
  controller/  Application controller: scheduling, automated sync, self-heal, retry, metrics
  api/         REST API (Hono), RBAC, webhooks
  client/      Typed API client shared by the CLI and the UI
apps/
  server/      Node.js runtime (API + UI + loop)
  worker/      Cloudflare Workers + Durable Objects runtime
  cli/         cfops / flarecd CLI
  ui/          React web UI
examples/cf-config/  Example configuration repository
```

See [docs/architecture.md](docs/architecture.md) for the reconciliation model.

## Development

The toolchain is [Vite+](https://viteplus.dev/) (`vp`): Oxfmt, Oxlint
(type-aware), tsrs type checking, Vitest and tsdown. Always run it as
`pnpm exec vp` so the workspace's pinned version is used; see
[CONTRIBUTING.md](CONTRIBUTING.md) for details and for adding resource kinds.

```bash
pnpm install
pnpm exec vp check          # format, lint, type check
pnpm exec vp run -r test    # all package tests
pnpm exec vp run -r build   # UI, server/CLI bundles, Worker dry-run build
pnpm ready                  # all of the above
```

Workspace packages are consumed as TypeScript sources; Node.js runs them
directly (`node apps/server/src/main.ts`) and `vp pack` bundles the server and
CLI into single files.

## Contributing and security

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately as
described in [SECURITY.md](SECURITY.md). Changes are listed in
[CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
