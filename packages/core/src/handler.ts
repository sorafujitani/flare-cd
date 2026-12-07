import type * as z from "zod";
import type { Application } from "./application.ts";
import type { Json } from "./json.ts";
import type { Manifest } from "./manifest.ts";
import type { FieldChange, HealthStatus, OwnershipRecord, ResourceRef } from "./status.ts";

/** A Cloudflare object as observed through the API. */
export interface LiveObject<TLive = unknown> {
  externalId: string;
  /** Zone id or account id the object lives in. */
  scopeId: string;
  /** Human readable scope (zone name or `account`). */
  scopeName?: string;
  raw: TLive;
}

const placeholderPrefix = "$ref:";

export function refPlaceholder(kind: string, name: string): string {
  return `${placeholderPrefix}${kind}/${name}`;
}

export function isRefPlaceholder(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(placeholderPrefix);
}

export class UnresolvedReferenceError extends Error {
  override readonly name = "UnresolvedReferenceError";
}

/** Resolves references between resources of the same Application to Cloudflare ids. */
export interface RefResolver {
  /** External id, or undefined when the referenced resource does not exist yet. */
  resolve(kind: string, name: string): string | undefined;
  /** External id, or a stable placeholder used while computing the desired state. */
  placeholder(kind: string, name: string): string;
  /** External id; throws when unresolved (used while applying). */
  require(kind: string, name: string): string;
}

export class RefTable implements RefResolver {
  readonly #ids = new Map<string, string>();

  set(kind: string, name: string, externalId: string): void {
    this.#ids.set(`${kind}/${name}`, externalId);
  }

  delete(kind: string, name: string): void {
    this.#ids.delete(`${kind}/${name}`);
  }

  resolve(kind: string, name: string): string | undefined {
    return this.#ids.get(`${kind}/${name}`);
  }

  placeholder(kind: string, name: string): string {
    return this.resolve(kind, name) ?? refPlaceholder(kind, name);
  }

  require(kind: string, name: string): string {
    const id = this.resolve(kind, name);
    if (id === undefined) {
      throw new UnresolvedReferenceError(`${kind}/${name} has not been created yet`);
    }
    return id;
  }
}

export interface ResourceInput<TSpec, TCtx> {
  app: Application;
  manifest: Manifest;
  spec: TSpec;
  ctx: TCtx;
  refs: RefResolver;
  /** Present when this Application already owns the object. */
  record?: OwnershipRecord;
}

export interface ApplyResult<TLive> {
  live: LiveObject<TLive>;
  /** Merged into the ownership record (e.g. etags, sub-resource ids). */
  attributes?: Record<string, Json>;
}

/**
 * Teaches the engine how to reconcile one Cloudflare resource kind.
 *
 * Normalization contract: `desired()` and `observe()` must return values of the
 * same shape. Fields the user did not declare should be omitted from both (or
 * filled with an explicit default in `desired()`), so that server-side defaults
 * never show up as drift.
 */
export interface ResourceHandler<TSpec, TLive, TCtx> {
  readonly kind: string;
  readonly apiVersion: string;
  readonly description: string;
  readonly schema: z.ZodType<TSpec>;
  /** Fallback ordering: lower values are applied earlier and deleted later. */
  readonly order: number;
  /** When false, pruning only releases ownership (e.g. zone settings). */
  readonly deletable: boolean;

  /** Zones the resource targets, checked against `destination.zones`. */
  zonesOf?(spec: TSpec): string[];
  /** Other resources of the same Application that must exist first. */
  dependencies?(spec: TSpec): ResourceRef[];
  /** Human readable scope for the UI. */
  scopeOf?(spec: TSpec): string;

  /** Reads the owned object by id. Returns null when it no longer exists. */
  get(record: OwnershipRecord, ctx: TCtx): Promise<LiveObject<TLive> | null>;
  /** Finds an unowned object by natural identity (adoption candidate). */
  find(input: ResourceInput<TSpec, TCtx>): Promise<LiveObject<TLive> | null>;

  desired(input: ResourceInput<TSpec, TCtx>): Promise<Json> | Json;
  observe(live: LiveObject<TLive>, input: ResourceInput<TSpec, TCtx>): Promise<Json> | Json;
  health?(live: LiveObject<TLive>, input: ResourceInput<TSpec, TCtx>): HealthStatus;

  create(input: ResourceInput<TSpec, TCtx>): Promise<ApplyResult<TLive>>;
  update(
    live: LiveObject<TLive>,
    input: ResourceInput<TSpec, TCtx>,
    changes: readonly FieldChange[],
  ): Promise<ApplyResult<TLive>>;
  delete(record: OwnershipRecord, ctx: TCtx, live: LiveObject<TLive>): Promise<void>;
}

/** Type-erased handler as stored in the registry. */
export type AnyResourceHandler<TCtx> = ResourceHandler<unknown, unknown, TCtx>;

export function defineHandler<TSpec, TLive, TCtx>(
  handler: ResourceHandler<TSpec, TLive, TCtx>,
): ResourceHandler<TSpec, TLive, TCtx> {
  return handler;
}

export class HandlerRegistry<TCtx> {
  readonly #handlers = new Map<string, AnyResourceHandler<TCtx>>();

  constructor(handlers: Iterable<ResourceHandler<never, never, TCtx>> = []) {
    for (const handler of handlers) this.register(handler);
  }

  register<TSpec, TLive>(handler: ResourceHandler<TSpec, TLive, TCtx>): this {
    if (this.#handlers.has(handler.kind)) {
      throw new Error(`handler for kind ${handler.kind} is already registered`);
    }
    // SAFETY: the engine only passes specs produced by `handler.schema` and live
    // objects returned by the same handler back into it, so erasing TSpec/TLive
    // here cannot mix values between handlers.
    this.#handlers.set(handler.kind, handler as unknown as AnyResourceHandler<TCtx>);
    return this;
  }

  get(kind: string): AnyResourceHandler<TCtx> | undefined {
    return this.#handlers.get(kind);
  }

  kinds(): string[] {
    return [...this.#handlers.keys()].sort();
  }

  list(): AnyResourceHandler<TCtx>[] {
    return [...this.#handlers.values()];
  }
}
