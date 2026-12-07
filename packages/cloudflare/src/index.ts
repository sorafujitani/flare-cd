import { HandlerRegistry } from "@flare-cd/core";
import type { CloudflareContext } from "./context.ts";
import { accessApplicationHandler, accessPolicyHandler } from "./resources/access.ts";
import { dnsRecordHandler } from "./resources/dns-record.ts";
import { pagesProjectHandler } from "./resources/pages-project.ts";
import { rulesetHandler } from "./resources/ruleset.ts";
import { d1DatabaseHandler, kvNamespaceHandler, r2BucketHandler } from "./resources/storage.ts";
import { workerHandler } from "./resources/worker.ts";
import { zoneSettingsHandler } from "./resources/zone-settings.ts";

export * from "./client.ts";
export * from "./context.ts";
export * from "./inventory.ts";
export * from "./rate-limit.ts";
export * from "./resources/access.ts";
export * from "./resources/common.ts";
export * from "./resources/dns-record.ts";
export * from "./resources/pages-project.ts";
export * from "./resources/ruleset.ts";
export * from "./resources/storage.ts";
export * from "./resources/worker.ts";
export * from "./resources/zone-settings.ts";

/** Registry with every built-in Cloudflare resource kind. */
export function createCloudflareRegistry(): HandlerRegistry<CloudflareContext> {
  return new HandlerRegistry<CloudflareContext>()
    .register(zoneSettingsHandler)
    .register(dnsRecordHandler)
    .register(rulesetHandler)
    .register(kvNamespaceHandler)
    .register(r2BucketHandler)
    .register(d1DatabaseHandler)
    .register(accessPolicyHandler)
    .register(accessApplicationHandler)
    .register(pagesProjectHandler)
    .register(workerHandler);
}
