// Preflight of the opt-in local-cluster lane (`pnpm test:k8s-emulated`): decide, without touching a
// cluster, whether the lane runs, is skipped (with the reason) or is misconfigured (an error).
//
// The cluster is configuration, never a constant and never the current kubectl context. A missing
// tool or an unreachable context SKIPs; only a bad strategy name is an error.

export const STRATEGIES = {
  "docker-shared": {
    summary:
      "the cluster shares Docker's image store with this host (Colima's k3s on the Docker runtime, Docker Desktop's Kubernetes)",
    tools: [],
  },
  kind: {
    summary:
      "kind load docker-image into the cluster named by the context kind-<name>",
    tools: ["kind"],
  },
  k3d: {
    summary:
      "k3d image import into the cluster named by the context k3d-<name>",
    tools: ["k3d"],
  },
  registry: {
    summary:
      "docker push to ERRTRAQ_K8S_REGISTRY, then install by the pushed digest (the cluster must be able to pull it)",
    tools: [],
  },
};

export const USAGE = `Usage: pnpm test:k8s-emulated [--context <kube context>] [--image-load <strategy>] [--registry <host/path>] [--no-build]

Installs the errtraq chart with the quick-start subcharts into a namespace of its own on a local
cluster and runs the real-SDK end-to-end test. Opt-in: it SKIPs, exit 0, when it is not configured
or a tool is missing.

  ERRTRAQ_K8S_CONTEXT      kube context to use (or --context). Required: the current kubectl context
                           is never used implicitly.
  ERRTRAQ_K8S_IMAGE_LOAD   how the locally built image reaches the cluster (or --image-load):
${Object.entries(STRATEGIES)
  .map(
    ([name, { summary }]) => `                             ${name}: ${summary}`,
  )
  .join("\n")}
  ERRTRAQ_K8S_REGISTRY     registry path for the registry strategy (or --registry)
  ERRTRAQ_K8S_KIND_CLUSTER kind cluster name when it is not the context minus "kind-"
  ERRTRAQ_K8S_K3D_CLUSTER  k3d cluster name when it is not the context minus "k3d-"
  --no-build               use the existing dist instead of running pnpm build first

Example (Colima's k3s):
  ERRTRAQ_K8S_CONTEXT=colima ERRTRAQ_K8S_IMAGE_LOAD=docker-shared pnpm test:k8s-emulated

The lane creates one namespace named errtraq-k8sd-<random>, creates nothing cluster-scoped, deletes
the namespace and removes the image tag it built when it ends, also on failure.
`;

function option(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--"))
    throw new Error(`${name} requires a value`);
  return value;
}

/**
 * @param {{ argv: string[], env: Record<string, string | undefined>, probe: {
 *   tool(name: string): boolean, context(name: string): boolean, nodes(name: string): string | null } }} input
 * `probe.nodes(context)` returns a problem string when the cluster cannot schedule new pods (no
 * Ready node, or every node tainted by DiskPressure, MemoryPressure or PIDPressure), else null.
 * `probe.tool` says whether an executable (kubectl, helm, docker, kind, k3d) works; `probe.context`
 * whether the named kube context answers. Both are injected so that this is testable offline.
 * @returns {{ status: "skip", reason: string } | { status: "ready", config: object }}
 * @throws on an unknown strategy or an option without a value
 */
export function preflight({ argv, env, probe }) {
  const context = option(argv, "--context") ?? env.ERRTRAQ_K8S_CONTEXT;
  const strategy = option(argv, "--image-load") ?? env.ERRTRAQ_K8S_IMAGE_LOAD;
  const registry = option(argv, "--registry") ?? env.ERRTRAQ_K8S_REGISTRY;
  if (strategy && !Object.hasOwn(STRATEGIES, strategy))
    throw new Error(
      `Unknown image load strategy "${strategy}": expected one of ${Object.keys(STRATEGIES).join(", ")}`,
    );
  if (!context)
    return {
      status: "skip",
      reason:
        "no cluster configured; set ERRTRAQ_K8S_CONTEXT (or --context) to a kube context you may create a namespace in, and ERRTRAQ_K8S_IMAGE_LOAD (docker-shared, kind, k3d or registry), for example ERRTRAQ_K8S_CONTEXT=colima ERRTRAQ_K8S_IMAGE_LOAD=docker-shared pnpm test:k8s-emulated",
    };
  if (!strategy)
    return {
      status: "skip",
      reason: `ERRTRAQ_K8S_IMAGE_LOAD (or --image-load) is not set; the lane does not guess how an image reaches the cluster ${context}: ${Object.keys(STRATEGIES).join(", ")}`,
    };
  for (const tool of [
    "kubectl",
    "helm",
    "docker",
    ...STRATEGIES[strategy].tools,
  ])
    if (!probe.tool(tool))
      return {
        status: "skip",
        reason: `${tool} is unavailable${STRATEGIES[strategy].tools.includes(tool) ? ` (needed by the ${strategy} image load strategy)` : ""}`,
      };
  if (strategy === "registry" && !registry)
    return {
      status: "skip",
      reason:
        "the registry strategy needs ERRTRAQ_K8S_REGISTRY (or --registry), a registry path such as registry.example.test/errtraq-lane",
    };
  if (!probe.context(context))
    return {
      status: "skip",
      reason: `the kube context "${context}" is unreachable (kubectl --context ${context} get namespaces failed)`,
    };
  const unschedulable = probe.nodes(context);
  if (unschedulable)
    return {
      status: "skip",
      reason: `the cluster behind "${context}" cannot schedule pods: ${unschedulable}`,
    };
  const cluster = (prefix, variable) =>
    env[variable] ??
    (context.startsWith(prefix) ? context.slice(prefix.length) : undefined);
  return {
    status: "ready",
    config: {
      context,
      strategy,
      registry:
        strategy === "registry" ? registry.replace(/\/+$/, "") : undefined,
      kindCluster: cluster("kind-", "ERRTRAQ_K8S_KIND_CLUSTER"),
      k3dCluster: cluster("k3d-", "ERRTRAQ_K8S_K3D_CLUSTER"),
    },
  };
}
