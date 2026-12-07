import type { Role, WhoAmI } from "@flare-cd/core";

export interface ApiToken {
  name: string;
  role: Role;
  token: string;
}

export interface AuthConfig {
  tokens: ApiToken[];
  /** Role granted to requests without a token; `null` requires authentication. */
  anonymousRole?: Role | null;
}

const rank: Record<Role, number> = { readonly: 0, operator: 1, admin: 2 };

export function hasRole(user: WhoAmI, required: Role): boolean {
  return rank[user.role] >= rank[required];
}

/**
 * Parses `name:role:token` entries separated by commas or newlines, e.g.
 * `ci:operator:abc,alice:admin:def`.
 */
export function parseTokenList(value: string | undefined): ApiToken[] {
  if (!value) return [];
  return value
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [name, role, ...rest] = entry.split(":");
      const token = rest.join(":");
      if (!name || !token || !(role === "readonly" || role === "operator" || role === "admin")) {
        throw new Error(
          `invalid token entry "${name ?? ""}:..." (expected name:role:token with role readonly|operator|admin)`,
        );
      }
      return { name, role, token };
    });
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** Constant-time comparison of two secrets (hashing first equalizes lengths). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= (x[i] as number) ^ (y[i] as number);
  return diff === 0;
}

export async function authenticate(
  config: AuthConfig,
  header: string | undefined,
): Promise<WhoAmI | null> {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!match)
    return config.anonymousRole ? { name: "anonymous", role: config.anonymousRole } : null;
  const presented = (match[1] as string).trim();
  for (const entry of config.tokens) {
    if (await safeEqual(entry.token, presented)) return { name: entry.name, role: entry.role };
  }
  return null;
}

/** Verifies GitHub's `X-Hub-Signature-256` header. */
export async function verifyGitHubSignature(
  secret: string,
  body: string,
  signature: string | undefined,
): Promise<boolean> {
  if (!signature?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const expected = `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  return safeEqual(expected, signature);
}
