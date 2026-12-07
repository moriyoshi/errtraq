import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Resolve a generated Terraform expression: only known module outputs and variables may appear. */
export function resolveTerraformValue(value, label, outputs) {
  if (typeof value === "string" && value.includes("${")) {
    if (!Object.hasOwn(outputs, value))
      throw new Error(`Unresolved binding ${label}: ${value}`);
    return outputs[value];
  }
  if (Array.isArray(value))
    return value.map((item) => resolveTerraformValue(item, label, outputs));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        resolveTerraformValue(item, label, outputs),
      ]),
    );
  return value;
}
/**
 * The Miniflare `assets` option of a Worker, from the generated `assets` input of the worker-app
 * module (what Terraform hands the provider): the upload directory with its `_headers` file, the
 * router's Worker-first routes (`!` rules go to the asset side, as Wrangler splits them) and the
 * not-found and HTML handling. `source` is `<build>/ui/workers`; `target` is a fresh directory.
 */
export function miniflareAssets(assets, source, target) {
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(source, target, { recursive: true });
  // The provider takes the rules as `config.headers`; Miniflare, like Wrangler, reads _headers.
  if (assets.headers) writeFileSync(join(target, "_headers"), assets.headers);
  const rules = assets.run_worker_first;
  return {
    directory: target,
    routerConfig: {
      has_user_worker: true,
      static_routing: {
        user_worker: rules.filter((rule) => !rule.startsWith("!")),
        asset_worker: rules
          .filter((rule) => rule.startsWith("!"))
          .map((rule) => rule.slice(1)),
      },
    },
    assetConfig: {
      html_handling: assets.html_handling,
      not_found_handling: assets.not_found_handling,
    },
  };
}
/**
 * One Miniflare worker per generated function: plain variables, the D1, R2 and queue bindings with
 * local names, and (for the API) the assets and the rendered shell `uiShell` (what the module's
 * ui-shell.tf puts in ERRTRAQ_UI_SHELL; the caller renders it with `renderUiShell`, which a test
 * keeps byte-identical to the module). Unknown Terraform expressions are rejected rather than
 * silently turned into something a real service could answer.
 */
export function miniflareWorkers(
  platform,
  outputs,
  scripts,
  uiSource,
  scratch,
  uiShell,
) {
  const names = { queues: new Set() };
  const workers = Object.entries(platform.functions).map(([id, fn]) => {
    const resolve = (value, label) =>
      resolveTerraformValue(value, label, outputs);
    const bindings = {};
    for (const [key, value] of Object.entries(fn.vars ?? {}))
      bindings[key] = resolve(value, key);
    // The stack's Access hostname is a name that does not resolve here; the emulated Access edge
    // answers on 127.0.0.1, so that is the covered host (any other host stands in for workers.dev).
    if (bindings.ERRTRAQ_PROXY_HOSTNAMES)
      bindings.ERRTRAQ_PROXY_HOSTNAMES = JSON.stringify(["127.0.0.1"]);
    if (fn.http.includes("api")) {
      if (platform.auth_config)
        bindings.ERRTRAQ_AUTH_CONFIG = JSON.stringify(
          resolve(platform.auth_config, "auth_config"),
        );
      if (platform.api_cors_origins)
        bindings.ERRTRAQ_API_CORS_ORIGINS = JSON.stringify(
          resolve(platform.api_cors_origins, "api_cors_origins"),
        );
    }
    if (fn.assets && uiShell !== undefined) bindings.ERRTRAQ_UI_SHELL = uiShell;
    const queueProducers = {};
    for (const [key, value] of Object.entries(fn.queues ?? {})) {
      queueProducers[key] = resolve(value, key);
      names.queues.add(queueProducers[key]);
    }
    return {
      name: id,
      modules: true,
      scriptPath: scripts[id],
      compatibilityDate: platform.compatibility_date,
      bindings,
      d1Databases: Object.fromEntries(
        Object.entries(fn.d1 ?? {}).map(([key, value]) => [
          key,
          resolve(value, key),
        ]),
      ),
      r2Buckets: Object.fromEntries(
        Object.entries(fn.r2 ?? {}).map(([key, value]) => [
          key,
          resolve(value, key),
        ]),
      ),
      queueProducers,
      ...(fn.assets
        ? { assets: miniflareAssets(fn.assets, uiSource, join(scratch, id)) }
        : {}),
    };
  });
  for (const consumer of Object.values(platform.queue_consumers ?? {})) {
    const worker = workers.find((item) => item.name === consumer.function_id);
    if (!worker) throw new Error(`No Worker ${consumer.function_id}`);
    worker.queueConsumers = {
      ...(worker.queueConsumers ?? {}),
      [resolveTerraformValue(consumer.queue_name, "queue_name", outputs)]: {
        maxBatchSize: 5,
        maxBatchTimeout: 0.1,
        maxRetries: 3,
        retryDelay: 1,
      },
    };
  }
  // The API Worker first: Miniflare's HTTP entry is the first Worker, and with assets it is the router.
  workers.sort(
    (a, b) =>
      Number(!a.assets) - Number(!b.assets) || a.name.localeCompare(b.name),
  );
  return workers;
}
