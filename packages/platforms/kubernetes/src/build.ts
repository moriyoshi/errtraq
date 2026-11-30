import { UI_IMAGE_DIRECTORY } from "./stack.js";

/** Node base image of the container; the same lineage as the Cloud Run image. */
export const KUBERNETES_NODE_IMAGE = "node:26.13.1-bookworm-slim";
export const KUBERNETES_ESBUILD_TARGET = "node26";

export interface KubernetesEntryOptions {
  stackName: string;
  /** `sourceValue(plan)`: the deployed plan as JavaScript source. */
  plan: string;
  /** Runtime module specifiers of the plan's selections, imported statically. */
  specs: readonly string[];
  /** Port kind to the construction path of its selection. */
  kinds: Readonly<Record<string, string>>;
  roles: readonly string[];
  http: readonly string[];
  timeoutMs: number;
  bootstrapPolicy: { retentionDays?: number; maxRetentionDays?: number };
  /** True for a function whose roles build the Parquet subject index. */
  indexed: boolean;
  /** True for a workload of the archive image: the DuckDB engine is imported statically (K-D6). */
  archiveEngine?: boolean;
}
/**
 * The generated entry of one workload. One bundle per function serves, runs one cron job
 * (`--job <name>`) or bootstraps (`--bootstrap`), by its arguments; see `runRole`.
 */
export function kubernetesEntrySource(options: KubernetesEntryOptions): string {
  const imports = options.specs
    .map((spec, i) => `import * as m${i} from ${JSON.stringify(spec)};`)
    .join("\n");
  const modules = options.specs
    .map((spec, i) => `${JSON.stringify(spec)}:m${i}`)
    .join(",");
  return `${imports}
${options.archiveEngine ? 'import * as duckdbEngine from "@moriyoshi/errtraq-archive-iceberg/duckdb";\n' : ""}${options.indexed ? 'import { createParquetSubjectIndex } from "@moriyoshi/errtraq-core/runtime";\n' : ""}import { runRole } from "@moriyoshi/errtraq-platform-kubernetes/handler";
const plan=${options.plan}; const modules={${modules}}; const kinds=${JSON.stringify(options.kinds)};
await runRole({stackName:${JSON.stringify(options.stackName)},plan,modules,kinds,roles:${JSON.stringify(options.roles)},http:${JSON.stringify(options.http)},timeoutMs:${options.timeoutMs},bootstrapPolicy:${JSON.stringify(options.bootstrapPolicy)}${options.indexed ? ",createSubjectIndex:createParquetSubjectIndex" : ""}${options.archiveEngine ? ",archiveEngine:duckdbEngine.create" : ""}});
`;
}
/**
 * The image: every function's bundle under `/app/<function id>/index.mjs`, the UI at `/app/ui`,
 * no entrypoint (each workload sets its command), non-root, no VOLUME and no HEALTHCHECK
 * (Kubernetes probes replace it), compatible with a read-only root filesystem. The bundles are pure
 * JavaScript, so `docker buildx build --platform linux/amd64,linux/arm64` needs no other change.
 */
export function kubernetesDockerfile(options: {
  functionIds: readonly string[];
  /** The built web UI directory inside the build context, when the stack serves one. */
  ui?: string;
}): string {
  return [
    `FROM ${KUBERNETES_NODE_IMAGE}`,
    "WORKDIR /app",
    "ENV NODE_ENV=production",
    ...options.functionIds.map(
      (id) => `COPY --chown=node:node ${id}/index.mjs /app/${id}/index.mjs`,
    ),
    ...(options.ui
      ? [
          "# The web UI; only the API workload serves it (its ERRTRAQ_UI_DIR points here).",
          `COPY --chown=node:node ${options.ui} ${UI_IMAGE_DIRECTORY}`,
        ]
      : []),
    "USER node",
    "# Traffic on 8080, probes on 8081; the chart sets ERRTRAQ_PORT and ERRTRAQ_HEALTH_PORT.",
    "EXPOSE 8080 8081",
    "# No entrypoint of its own: each workload sets its command to node /app/<function id>/index.mjs.",
    `CMD ["node", "-e", "console.error('Set the container command to: node /app/<function id>/index.mjs'); process.exit(64)"]`,
    "",
  ].join("\n");
}

/**
 * The archive image (K-D6): the base image plus the DuckDB native binding (external to every
 * bundle) and the extensions baked under the extension directory, so the pod never installs
 * anything and needs no egress for it (`extensionMode: "preinstalled"`, autoinstall and autoload
 * off). Only the bundles of the workloads that run the engine are copied (the `archive` role and
 * the API of a stack with an archive); every other role keeps the small image. The extensions are
 * installed through DuckDB itself, so they match the binding's version and platform, and are then
 * loaded once under the runtime settings so a mismatch fails the build, not the first batch.
 */
export function kubernetesArchiveDockerfile(options: {
  functionIds: readonly string[];
  ui?: string;
  duckdbNodeApiVersion: string;
  extensionDirectory: string;
  /** File name of the generated extension script in the build context. */
  extensionScript: string;
}): string {
  return [
    `FROM ${KUBERNETES_NODE_IMAGE}`,
    "WORKDIR /app",
    "ENV NODE_ENV=production",
    "# DuckDB native binding (glibc Linux build) for the archive engine; external to every bundle.",
    `RUN npm install --prefix /app --omit=dev --no-audit --no-fund --no-package-lock @duckdb/node-api@${options.duckdbNodeApiVersion}`,
    "# Bake the extensions the engine LOADs; the engine never INSTALLs in this image.",
    `COPY ${options.extensionScript} /app/${options.extensionScript}`,
    `RUN mkdir -p ${options.extensionDirectory} && node ${options.extensionScript} install && node ${options.extensionScript} load && rm ${options.extensionScript}`,
    ...options.functionIds.map(
      (id) => `COPY --chown=node:node ${id}/index.mjs /app/${id}/index.mjs`,
    ),
    ...(options.ui
      ? [
          "# The web UI; only the API workload serves it (its ERRTRAQ_UI_DIR points here).",
          `COPY --chown=node:node ${options.ui} ${UI_IMAGE_DIRECTORY}`,
        ]
      : []),
    "USER node",
    "# Traffic on 8080, probes on 8081; the chart sets ERRTRAQ_PORT and ERRTRAQ_HEALTH_PORT.",
    "EXPOSE 8080 8081",
    "# No entrypoint of its own: each workload sets its command to node /app/<function id>/index.mjs.",
    `CMD ["node", "-e", "console.error('Set the container command to: node /app/<function id>/index.mjs'); process.exit(64)"]`,
    "",
  ].join("\n");
}
