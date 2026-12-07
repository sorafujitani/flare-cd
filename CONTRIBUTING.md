# Contributing to flare-cd

Thanks for your interest in flare-cd! Bug reports, documentation fixes, new
resource kinds and other improvements are all welcome.

- Questions and ideas: open a [discussion or issue](https://github.com/sorafujitani/flare-cd/issues).
- Security problems: **do not open a public issue**; follow [SECURITY.md](SECURITY.md).
- Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Development setup

Requirements: Node.js 24.11+ (26 recommended), pnpm 12 and git.

```bash
git clone https://github.com/sorafujitani/flare-cd.git
cd flare-cd
pnpm install
pnpm demo   # UI + server against an in-memory fake Cloudflare API, http://localhost:8080
```

The demo needs no Cloudflare account. It registers the Applications in
[`examples/cf-config/apps`](examples/cf-config/apps) and serves the example
repository from disk.

### Toolchain: always use `pnpm exec vp`

The repository uses [Vite+](https://viteplus.dev/) (`vp`), which bundles Oxfmt
(formatter), Oxlint (type-aware linter), tsrs (type checker), Vitest and
tsdown. Run it through pnpm so the version pinned in `pnpm-workspace.yaml` is
used instead of a globally installed `vp` (or a stray `oxfmt`/`oxlint` in a
parent directory), which may format or lint differently from CI:

```bash
pnpm exec vp check                # format check, lint and type check
pnpm exec vp check --fix <paths>  # apply formatting and safe lint fixes
pnpm exec vp run -r test          # every package's tests
pnpm exec vp run -r build         # UI, server/CLI bundles, Worker dry-run build
pnpm ready                        # all of the above, as run in CI
```

Run a single package's tests with `pnpm exec vp test` inside that package
directory (for example `packages/core`).

Workspace packages export their TypeScript sources directly. Node.js runs them
without a build step (`node apps/server/src/main.ts`), so there is nothing to
compile while developing.

## Project layout and rules

See [README.md](README.md#repository-layout) for the package map and
[docs/architecture.md](docs/architecture.md) for the reconciliation model.

- `packages/{core,cloudflare,source,store,controller,api,client}` must stay
  runtime-agnostic (Node.js and Cloudflare Workers). Use web-standard APIs
  only; Node-specific code goes under `src/node/` and is exported from a
  `./node` subpath. A lint rule rejects `node:*` imports elsewhere.
- Code comments explain _why_, not _what_. Public functions and types get a
  short TSDoc comment.
- Type assertions (`as`) need a `// SAFETY:` comment explaining why they hold.
- Never log or return secrets (API tokens, webhook secrets, Worker secret
  values). Errors that may include them must be redacted.
- New runtime dependencies go into the `catalog:` in `pnpm-workspace.yaml`;
  keep them to a minimum.

## Tests

Tests live in each package's `tests/` directory and use `vite-plus/test`
(Vitest). Prefer tests that exercise behavior through public APIs:

- `@flare-cd/cloudflare/testing` provides `FakeCloudflare`, an in-memory
  implementation of the Cloudflare endpoints flare-cd uses. Pass
  `fake.fetch` as the client's `fetch`.
- `MemorySourceProvider` (`@flare-cd/source`) is an in-memory Git: call
  `commit()` to publish a new revision.
- `MemoryStore` (`@flare-cd/store`) keeps controller state in memory.

`packages/controller/tests/controller.test.ts` shows how to combine them to
test a full reconciliation loop with an injected clock.

## Adding a resource kind

A resource kind is a `ResourceHandler` (see
[`packages/core/src/handler.ts`](packages/core/src/handler.ts)) that teaches
the engine how to find, normalize, create, update and delete one Cloudflare
object type.

1. **Handler**: add `packages/cloudflare/src/resources/<kind>.ts`. Define a Zod
   schema for `spec`, then implement the handler with
   `defineCloudflareHandler` (see `zone-settings.ts` or `dns-record.ts` for
   small examples):
   - `find` locates an unowned object by its natural identity (name, hostname,
     ...), `get` reads an owned object by id.
   - `desired` and `observe` must return the _same canonical shape_. Omit
     fields the user did not declare, or give them an explicit default in
     `desired`, so server-side defaults never show up as drift. Reduce
     secrets to hashes.
   - Use `ctx.inventory` for list endpoints so a refresh costs one API call per
     scope, and declare `dependencies` for references to other resources.
2. **Register** the handler in `createCloudflareRegistry()` in
   `packages/cloudflare/src/index.ts`.
3. **Fake API**: support the endpoints in
   `packages/cloudflare/src/testing/fake-api.ts`, matching the real Cloudflare
   API responses (check the official API reference).
4. **Tests**: cover create, converge (no diff after apply), drift, adoption
   and delete in `packages/cloudflare/tests/`.
5. **Docs and examples**: document the spec in
   [docs/resources.md](docs/resources.md), add it to the supported kinds in
   the README and, if useful, to `examples/cf-config`.
   `pnpm exec vp run --filter @flare-cd/cli test` validates the examples.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep each pull request focused on one change and include tests.
3. Run `pnpm ready` locally; CI runs the same checks.
4. Add an entry under "Unreleased" in [CHANGELOG.md](CHANGELOG.md) for
   user-visible changes.
5. Describe what changed and why in the pull request template.

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).
