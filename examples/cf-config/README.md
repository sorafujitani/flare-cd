# Example configuration repository

Layout used by the flare-cd demo (`pnpm demo` at the repository root):

- `apps/` – Application definitions registered with the controller
- `configs/<env>/<zone>/` – resources managed by each Application
- `workers/` – Worker bundles built by CI and referenced by `scriptSource.gitPath`
