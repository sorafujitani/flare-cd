# Security policy

flare-cd holds Cloudflare API tokens and can change DNS, WAF, Zero Trust and
Worker configuration, so security reports are taken seriously.

## Supported versions

flare-cd is pre-1.0. Security fixes are made on the `main` branch and included
in the next release; older releases are not patched.

## Reporting a vulnerability

**Please do not report security vulnerabilities through public issues, pull
requests or discussions.**

Report them privately through GitHub's
[private vulnerability reporting](https://github.com/sorafujitani/flare-cd/security/advisories/new)
(the "Report a vulnerability" button on the repository's **Security** tab).

Please include:

- the affected component (server, Worker runtime, API, CLI, UI, a resource kind, ...)
  and version or commit,
- steps to reproduce or a proof of concept,
- the impact you expect (for example token disclosure, privilege escalation
  between API roles, unintended changes to Cloudflare resources).

You can expect an acknowledgement within a week. We will keep you informed
while a fix is prepared, agree on a disclosure date with you, and credit you
in the advisory unless you prefer to stay anonymous.

## Scope notes

The following are expected behavior, not vulnerabilities:

- Demo mode (`FLARECD_DEMO=1`) grants the `admin` role to anonymous requests
  when no tokens are configured. Never expose a demo server to a network.
- `FLARECD_ANONYMOUS_ROLE` grants the configured role to unauthenticated
  requests by design.
- `FLARECD_ALLOW_LOCAL_SOURCES=true` lets admins point Applications at
  directories on the controller host.

Hardening guidance for deployments is in the
[README](README.md#running-against-cloudflare).
