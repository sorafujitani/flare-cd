import {
  defineHandler,
  RESOURCE_API_VERSION,
  type FieldChange,
  type LiveObject,
  type ResourceHandler,
  type ResourceInput,
} from "@flare-cd/core";
import { isNotFound } from "../client.ts";
import { ImmutableFieldError, type CloudflareContext } from "../context.ts";

export type CfHandler<TSpec, TLive> = ResourceHandler<TSpec, TLive, CloudflareContext>;
export type CfInput<TSpec> = ResourceInput<TSpec, CloudflareContext>;

export function defineCloudflareHandler<TSpec, TLive>(
  handler: Omit<CfHandler<TSpec, TLive>, "apiVersion">,
): CfHandler<TSpec, TLive> {
  return defineHandler<TSpec, TLive, CloudflareContext>({
    apiVersion: RESOURCE_API_VERSION,
    ...handler,
  });
}

/** Top-level fields touched by a set of changes (`/rules/0/action` → `rules`). */
export function changedFields(changes: readonly FieldChange[]): Set<string> {
  return new Set(changes.map((c) => c.path.split("/")[1] ?? "").filter(Boolean));
}

export function assertMutable(
  kind: string,
  changes: readonly FieldChange[],
  immutable: readonly string[],
): void {
  const fields = [...changedFields(changes)].filter((f) => immutable.includes(f));
  if (fields.length > 0) throw new ImmutableFieldError(kind, fields);
}

/** Deletes ignoring "already gone" responses. */
export async function deleteIgnoringNotFound(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

export function accountLive<T>(ctx: CloudflareContext, externalId: string, raw: T): LiveObject<T> {
  return { externalId, scopeId: ctx.accountId, scopeName: "account", raw };
}
