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
${options.indexed ? 'import { createParquetSubjectIndex } from "@moriyoshi/errtraq-core/runtime";\n' : ""}import { runRole } from "@moriyoshi/errtraq-platform-kubernetes/handler";
const plan=${options.plan}; const modules={${modules}}; const kinds=${JSON.stringify(options.kinds)};
await runRole({stackName:${JSON.stringify(options.stackName)},plan,modules,kinds,roles:${JSON.stringify(options.roles)},http:${JSON.stringify(options.http)},timeoutMs:${options.timeoutMs},bootstrapPolicy:${JSON.stringify(options.bootstrapPolicy)}${options.indexed ? ",createSubjectIndex:createParquetSubjectIndex" : ""}});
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
