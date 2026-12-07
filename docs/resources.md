# Resource reference

Every resource manifest uses `apiVersion: cloudflare/v1`:

```yaml
apiVersion: cloudflare/v1
kind: <Kind>
metadata:
  name: <unique per kind within the Application>
  deletionPolicy: Delete | Orphan # optional, default Delete
  syncWave: 0 # optional, lower waves apply first
  labels: {}
spec: {}
```

Run `cfops validate <dir>` in CI to check manifests offline.

## Application

```yaml
apiVersion: gitops.cloudflare/v1
kind: Application
metadata:
  name: example-prod
spec:
  source:
    repoURL: https://github.com/org/cf-config # https or ssh; file:// and absolute paths need FLARECD_ALLOW_LOCAL_SOURCES=true (Node server only, on in demo mode)
    path: configs/prod/example.com
    targetRevision: main # branch, tag, SHA or HEAD
    directory: { recurse: true, exclude: ["drafts/**"] }
  destination:
    accountId: "..."
    zones: [example.com] # optional allow-list
    credentialsRef: CF_TOKEN_PROD # optional env var holding the API token
  syncPolicy:
    automated: { prune: true, selfHeal: true, allowEmpty: false }
    syncOptions: [RespectOwnership=true]
    retry: { limit: 5, backoff: { duration: 5s, factor: 2, maxDuration: 3m } }
  ignoreDifferences:
    - kind: DNSRecord
      jsonPointers: [/comment]
  refreshInterval: 1m
```

Files and directories starting with `.` or `_` are ignored.

## ZoneSettings

| Field      | Description                                                                   |
| ---------- | ----------------------------------------------------------------------------- |
| `zone`     | Zone name                                                                     |
| `settings` | Map of setting id → value (`ssl`, `always_use_https`, `min_tls_version`, ...) |

Settings always exist, so the first sync adopts them. Pruning releases
ownership and leaves the values unchanged. Each declared setting is read and
updated individually (`GET`/`PATCH /zones/{zone_id}/settings/{setting_id}`);
the deprecated bulk endpoints are not used.

## DNSRecord

| Field                         | Description                                                                                                |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `zone`                        | Zone name                                                                                                  |
| `type`                        | `A`, `AAAA`, `CNAME`, `TXT`, `MX`, `SRV`, `CAA`, ...                                                       |
| `name`                        | Relative name, `@` or FQDN (default `metadata.name`)                                                       |
| `content` / `data`            | Value, or structured data for SRV/CAA/... (exactly one)                                                    |
| `ttl`                         | `1` (automatic, default) or 30-86400 seconds (below 60 only on Enterprise); proxied records always use `1` |
| `proxied`                     | A/AAAA/CNAME only, default `false`                                                                         |
| `priority`, `comment`, `tags` | Optional (`tags` needs a paid plan)                                                                        |

Updates use `PATCH`, so record fields flare-cd does not model (such as
per-record `settings`) are kept.

## Ruleset

| Field                 | Description                                                                                     |
| --------------------- | ----------------------------------------------------------------------------------------------- |
| `zone`                | Zone name; omit for account-level rulesets                                                      |
| `kind`                | `zone`/`root` manage the phase entrypoint (default), `custom` a standalone ruleset              |
| `phase`               | e.g. `http_request_firewall_custom`, `http_request_dynamic_redirect`                            |
| `name`, `description` | Ruleset metadata                                                                                |
| `rules`               | Rules in API shape (`action`, `expression`, `description`, `enabled`, `action_parameters`, ...) |

## KVNamespace / R2Bucket / D1Database

| Kind          | Fields                                                                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KVNamespace` | `title` (default `metadata.name`)                                                                                                                                |
| `R2Bucket`    | `name`, `locationHint` (create only), `storageClass`, `jurisdiction` (`default`, `eu`, `us`, `fedramp`, `fedramp-high`; `name` and `jurisdiction` are immutable) |
| `D1Database`  | `name`, `primaryLocationHint` (create only). Schema migrations stay in CI.                                                                                       |

R2 honors a location hint only the first time a bucket name is created, so
the bucket's actual location is not compared with `locationHint`.

## AccessPolicy / AccessApplication

```yaml
kind: AccessPolicy
spec:
  decision: allow
  include: [{ email_domain: { domain: example.com } }]
  exclude: []
  require: []
  sessionDuration: 24h
---
kind: AccessApplication
spec:
  domain: admin.example.com
  type: self_hosted
  sessionDuration: 24h
  policies:
    - policyRef: employees # AccessPolicy in the same Application
    - policyId: "..." # or a policy managed elsewhere
```

## PagesProject

| Field              | Description                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `name`             | Default `metadata.name`                                                                                             |
| `productionBranch` | Production branch                                                                                                   |
| `buildConfig`      | `buildCommand`, `destinationDir`, `rootDir`                                                                         |
| `domains`          | Custom domains (health is `Progressing` until they are active, `Degraded` when `error`, `blocked` or `deactivated`) |

Deployments remain the responsibility of CI.

## Worker

```yaml
kind: Worker
spec:
  name: example-api # script name, default metadata.name
  scriptSource:
    type: gitPath # gitPath | artifact | inline | external
    path: ../../workers/api/dist # relative to the manifest file
    main: index.js # optional
  compatibilityDate: "2026-12-01"
  compatibilityFlags: []
  bindings:
    - { type: kv_namespace, name: CACHE, namespaceRef: cache } # or namespaceId
    - { type: r2_bucket, name: ASSETS, bucketRef: assets } # or bucketName
    - { type: d1, name: DB, databaseRef: main-db } # or databaseId
    - { type: plain_text, name: MODE, text: production }
    - { type: secret_text, name: API_KEY, valueFrom: { env: API_KEY } }
    - { type: json, name: CONFIG, json: { a: 1 } }
    - { type: service, name: AUTH, service: auth-worker }
    - { type: queue, name: JOBS, queueName: jobs }
    - { type: durable_object_namespace, name: ROOMS, className: Room }
    - { type: analytics_engine, name: AE, dataset: events }
  routes:
    - pattern: "api.example.com/*" # zone inferred from the hostname
    - pattern: "example.net/api/*"
      zone: example.net
```

- `gitPath` uploads every module in the directory: `.js`/`.mjs` (ES modules),
  `.cjs` (CommonJS), `.wasm`, `.txt`/`.html`/`.sql` (text), `.bin` (data) and
  `.map` (source maps). Other files, including `.json`, are skipped because the
  upload API has no JSON module type; bundle JSON into JavaScript instead.
- `artifact` downloads `url` (HTTPS, host must be in `FLARECD_ARTIFACT_HOSTS`)
  and verifies `sha256`.
- `external` manages only settings and routes. The script itself is deployed
  by CI (e.g. `wrangler deploy`).
- Content drift is detected through the script `etag` (a hash of the script
  content) reported by the scripts list. Secret values are write-only in the
  API, so they are compared by the hash flare-cd recorded at deploy time.
- References (`*Ref`) add dependencies, so the referenced resources are
  created first.
