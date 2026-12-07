# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `gitops.cloudflare/v1` Applications with continuous reconciliation
  (interval, Git webhooks, manual refresh), automated sync, `prune`,
  `selfHeal`, `allowEmpty`, retry with exponential backoff, selective sync and
  dry run.
- Ownership records, conflict detection between Applications and
  `deletionPolicy: Orphan`.
- Field-level and unified YAML diffs with `ignoreDifferences`.
- Resource kinds: `ZoneSettings`, `DNSRecord`, `Ruleset`, `KVNamespace`,
  `R2Bucket`, `D1Database`, `AccessPolicy`, `AccessApplication`,
  `PagesProject` and `Worker`.
- Source providers: git CLI, GitHub REST API, local directory and in-memory.
- State stores: memory, `node:sqlite` and Durable Objects SQLite.
- Node.js server (API, web UI, reconciliation loop), Cloudflare Workers +
  Durable Objects runtime, `cfops` CLI and container image.
- REST API with bearer-token roles (`readonly`, `operator`, `admin`), GitHub
  and generic Git webhooks, and Prometheus metrics.

[Unreleased]: https://github.com/sorafujitani/flare-cd/commits/main
