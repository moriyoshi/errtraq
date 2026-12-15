// Offline checks of the Helm chart (infra/helm/errtraq): `helm lint`, `helm template` over every
// ci fixture, assertions on the rendered objects, golden snapshots, negative fixtures that must
// fail to render, and chart mutations the assertions must catch.
//
//   node scripts/helm-check.mjs            run everything
//   node scripts/helm-check.mjs --update   rewrite the golden snapshots
//   node scripts/helm-check.mjs --no-mutations
//
// Prints `SKIP: ...` and exits 0 when `helm` is not on PATH. No cluster, registry or network is
// touched: `helm template` and `helm lint` are local.
// The opt-in local-cluster lane that installs this chart on a real cluster is `pnpm test:k8s-emulated` (scripts/k8s-emulated).
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertRoleUsers, ROLE_USER_ENGINES } from "./helm-role-users.mjs";
import { parseYaml, parseYamlDocuments } from "./helm-yaml.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const chart = resolve(root, "infra/helm/errtraq");
const ci = resolve(chart, "ci");
const golden = resolve(ci, "golden");
const scratch = resolve(root, ".agents-workspace/tmp");
const args = new Set(process.argv.slice(2));
const RELEASE = "errtraq-ci";
const NAMESPACE = "ci";

const probe = spawnSync("helm", ["version", "--short"], { encoding: "utf8" });
if (probe.error || probe.status !== 0) {
  console.log(
    "SKIP: helm is not on PATH; the chart checks need it (offline, no cluster).",
  );
  process.exit(0);
}
// The goldens are Helm 4 output; other majors render the same objects with different text (CI
// pins v4.2.2). Under another major the goldens are neither compared nor rewritten.
const GOLDEN_HELM_MAJOR = "4";
const helmVersion = probe.stdout.trim();
const goldenHelm = /^v(\d+)\./.exec(helmVersion)?.[1] === GOLDEN_HELM_MAJOR;
console.log(`helm ${helmVersion}`);

/** Fixtures: value files layered in order, with a kind that selects the assertions. */
const fixtures = [
  {
    name: "split",
    files: ["generated-split", "overlay-production"],
    production: true,
    roleUsers: "POSTGRES",
  },
  {
    name: "shared",
    files: ["generated-shared", "overlay-production"],
    production: true,
  },
  // Per-role database users on MySQL (stacks/kubernetes-mysql.ts): the same split release as
  // `split`, with ERRTRAQ_MYSQL_SECRET_<ROLE> in place of the PostgreSQL names (assertRoleUsers).
  {
    name: "mysql-roles",
    files: ["generated-mysql", "overlay-production"],
    production: true,
    roleUsers: "MYSQL",
  },
  { name: "quickstart", files: ["quickstart"], production: false },
  // The default bootstrap.hook with the subcharts: the Job must still be an ordinary resource.
  {
    name: "quickstart-bootstrap",
    files: ["quickstart", "quickstart-bootstrap"],
    production: false,
  },
  // The same quick start with an unauthenticated NATS server (nats.auth.enabled=false, development
  // only) and no NATS credential on any errtraq pod.
  {
    name: "quickstart-nats-noauth",
    files: ["quickstart", "quickstart-nats-noauth"],
    production: false,
  },
  // The token issuer as its own Deployment, Service and host; nothing cloud specific.
  {
    name: "issuer",
    files: ["generated-issuer", "overlay-production"],
    production: true,
  },
  // The issuer with cloud identity: annotations on its ServiceAccount only, an opted-in token
  // mount and egress of its own (KMS or STS), on top of the egress of the other workloads.
  {
    name: "issuer-cloud",
    files: ["generated-issuer", "overlay-production", "overlay-issuer-cloud"],
    production: true,
  },
  // An issuer that terminates TLS itself for mTLS clients (design section 4.4.1): the server
  // certificate and the client CA mounted into the issuer pod only, a LoadBalancer Service, and no
  // Ingress rule for it (an Ingress would terminate the TLS and drop the client certificate).
  {
    name: "issuer-mtls",
    files: ["generated-issuer", "overlay-production", "overlay-issuer-mtls"],
    production: true,
  },
  // The same behind the Gateway API: a TLSRoute (passthrough) and no HTTPRoute for the issuer.
  {
    name: "issuer-mtls-gateway",
    files: [
      "generated-issuer",
      "overlay-production",
      "overlay-issuer-mtls-gateway",
    ],
    production: true,
  },
  // Per-host Ingress annotations: mTLS-style settings on the API and issuer hosts must not reach
  // the ingest Ingress, and the release host keeps its body-size limit.
  {
    name: "ingress-host-annotations",
    files: [
      "generated-issuer",
      "overlay-production",
      "overlay-ingress-host-annotations",
    ],
    production: true,
  },
  // The release role (R2b): its own Deployment, Service and host, outside the API's origin.
  {
    name: "release",
    files: ["generated-release", "overlay-production"],
    production: true,
    roleUsers: "POSTGRES",
  },
  {
    name: "release-gateway",
    files: [
      "generated-release",
      "overlay-production",
      "overlay-release-gateway",
    ],
    production: true,
    roleUsers: "POSTGRES",
  },
  // The archive role (K-D6): its own Deployment and CronJobs on the archive image, a cloud identity
  // (IRSA here) on its ServiceAccount and the API's, no static credential anywhere for it.
  {
    name: "archive",
    files: ["generated-archive", "overlay-production", "overlay-archive-irsa"],
    production: true,
  },
  // The generic web identity form: an audience-bound projected token on the archive workload only
  // (and the API on an EKS Pod Identity association, which renders no token).
  {
    name: "archive-web-identity",
    files: [
      "generated-archive",
      "overlay-production",
      "overlay-archive-web-identity",
    ],
    production: true,
  },
  // Extra volumes, mounts and env: global lists on every pod, the api adds its own.
  {
    name: "extra-volumes",
    files: ["generated-split", "overlay-production", "overlay-extra-volumes"],
    production: true,
  },
  // Unsigned identity headers (proxyAuth kind unsigned): the NetworkPolicy admits the named proxy pods.
  {
    name: "unsigned-proxy",
    files: ["generated-split", "overlay-production", "overlay-unsigned-proxy"],
    production: true,
  },
  // The bootstrap Job as an ordinary release resource (bootstrap.hook=false), for the subcharts.
  {
    name: "bootstrap-job",
    files: ["generated-split", "overlay-production", "bootstrap-job"],
    production: true,
  },
];
/** Fixtures that must fail to render, each with a fragment of the expected message. */
const negatives = [
  {
    name: "production-inline",
    files: [
      "generated-split",
      "overlay-production",
      "negative/inline-production",
    ],
    expect: "value must be 'existingSecret'",
  },
  {
    name: "no-digest",
    files: ["generated-split", "overlay-production", "negative/no-digest"],
    expect: "digest",
  },
  {
    name: "latest-tag",
    files: ["quickstart", "negative/latest-tag"],
    expect: "/image/tag",
  },
  {
    name: "no-ingress-source",
    files: ["generated-split"],
    expect: "networkPolicy.ingressFrom is required",
  },
  {
    name: "archive-without-identity",
    files: [
      "generated-archive",
      "overlay-production",
      "negative/archive-api-identity-only",
    ],
    expect: "workloadIdentity.archive.mode is required",
  },
  {
    name: "archive-static-key",
    files: [
      "generated-archive",
      "overlay-production",
      "overlay-archive-irsa",
      "negative/archive-static-key",
    ],
    expect: "a static credential",
  },
  {
    name: "issuer-mtls-behind-ingress",
    files: [
      "generated-issuer",
      "overlay-production",
      "overlay-issuer-mtls",
      "negative/issuer-mtls-behind-ingress",
    ],
    expect: "an Ingress terminates TLS",
  },
  {
    name: "issuer-tls-without-secret",
    files: [
      "generated-issuer",
      "overlay-production",
      "overlay-issuer-mtls",
      "negative/issuer-tls-no-secret",
    ],
    expect: "issuer.tls.secretName is required",
  },
  {
    name: "issuer-tls-route-without-gateway",
    files: [
      "generated-issuer",
      "overlay-production",
      "overlay-issuer-mtls",
      "negative/issuer-tls-route-on-ingress",
    ],
    expect: "an Ingress terminates TLS",
  },
  {
    name: "issuer-tls-two-client-cas",
    files: [
      "generated-issuer",
      "overlay-production",
      "overlay-issuer-mtls",
      "negative/issuer-tls-two-cas",
    ],
    expect: "secretName or configMapName, not both",
  },
  {
    name: "release-host-shared",
    files: [
      "generated-release",
      "overlay-production",
      "negative/release-host-shared",
    ],
    expect: "exposure.hosts.release must differ",
  },
  {
    name: "release-without-host",
    files: [
      "generated-release",
      "overlay-production",
      "negative/release-no-host",
    ],
    expect: "exposure.hosts.release is required",
  },
  {
    name: "nats-auth-without-secret",
    files: ["quickstart", "negative/nats-auth-without-secret"],
    expect: "nats.auth.existingSecret is required",
  },
  {
    name: "nats-noauth-with-secret",
    files: ["quickstart", "negative/nats-noauth-with-secret"],
    expect: "takes no nats.auth.existingSecret",
  },
  {
    name: "nats-noauth-outside-development",
    files: ["quickstart", "negative/nats-noauth-staging"],
    expect: "needs global.environment=development",
  },
  {
    name: "nats-auth-not-a-bool",
    files: ["quickstart", "negative/nats-auth-not-bool"],
    expect: "nats.auth.enabled must be true or false",
  },
  {
    name: "extra-env-chart-name",
    files: [
      "generated-split",
      "overlay-production",
      "negative/extra-env-reserved",
    ],
    expect: "/extraEnv/0/name",
  },
  {
    name: "extra-env-duplicate",
    files: [
      "generated-split",
      "overlay-production",
      "negative/extra-env-duplicate",
    ],
    expect: "cannot be overridden",
  },
  {
    name: "extra-volume-chart-name",
    files: [
      "generated-split",
      "overlay-production",
      "negative/extra-volume-reserved",
    ],
    expect: "/extraVolumes/0/name",
  },
  {
    name: "extra-volume-duplicate",
    files: [
      "generated-split",
      "overlay-production",
      "negative/extra-volume-duplicate",
    ],
    expect: "is used twice",
  },
  {
    name: "extra-volume-hostpath",
    files: [
      "generated-split",
      "overlay-production",
      "negative/extra-volume-hostpath",
    ],
    expect: "/extraVolumes/0",
  },
  {
    name: "extra-mount-chart-path",
    files: [
      "generated-split",
      "overlay-production",
      "negative/extra-mount-reserved-path",
    ],
    expect: "is used by the chart",
  },
  {
    name: "unsigned-proxy-namespace-only",
    files: [
      "generated-split",
      "overlay-production",
      "negative/unsigned-proxy-namespace-only",
    ],
    expect: "podSelector",
  },
  {
    name: "unsigned-proxy-ip-block",
    files: [
      "generated-split",
      "overlay-production",
      "negative/unsigned-proxy-ip-block",
    ],
    expect: "/networkPolicy/ingressFrom/0': 'not' failed",
  },
  {
    name: "unsigned-proxy-empty-selector",
    files: [
      "generated-split",
      "overlay-production",
      "negative/unsigned-proxy-empty-selector",
    ],
    expect: "podSelector",
  },
  {
    name: "unsigned-proxy-policy-off",
    files: [
      "generated-split",
      "overlay-production",
      "negative/unsigned-proxy-policy-off",
    ],
    expect: "networkPolicy",
  },
  {
    name: "empty-config-reference",
    files: ["generated-split", "overlay-production", "negative/empty-env"],
    expect: "is empty",
  },
];

function helm(argv, cwd = chart) {
  const result = spawnSync("helm", argv, { cwd, encoding: "utf8" });
  return { ok: result.status === 0, out: result.stdout, err: result.stderr };
}
const valueArgs = (files, dir = ci) =>
  files.flatMap((file) => ["-f", resolve(dir, `${file}.values.yaml`)]);
const render = (files, dir = chart) =>
  helm(
    ["template", RELEASE, dir, "--namespace", NAMESPACE, ...valueArgs(files)],
    dir,
  );

/** Assertions over the rendered objects of one fixture; returns the list of failures. */
export function assertRendered(text, valuesFiles, { production, roleUsers }) {
  const failures = [];
  const fail = (message) => failures.push(message);
  const objects = parseYamlDocuments(text).filter(Boolean);
  const values = [
    parseYaml(readFileSync(resolve(chart, "values.yaml"), "utf8")),
    ...valuesFiles.map((file) =>
      parseYaml(readFileSync(resolve(ci, `${file}.values.yaml`), "utf8")),
    ),
  ].reduce(merge, {});
  const byKind = (kind) => objects.filter((item) => item.kind === kind);
  const issuerNames = Object.entries(values.workloads ?? {})
    .filter(([, w]) => (w.roles ?? []).includes("issuer"))
    .map(([name]) => name);
  const isIssuerWorkload = (name) => issuerNames.includes(name);
  const tokenOptIn = values.issuer?.serviceAccount?.automountToken === true;
  const podOf = (item) =>
    item.kind === "CronJob"
      ? item.spec.jobTemplate.spec.template
      : item.spec.template;
  const pods = [
    ...byKind("Deployment"),
    ...byKind("CronJob"),
    ...byKind("Job"),
  ];
  if (!pods.length) fail("no workload rendered");
  const requiredNames = new Set(
    (values.secrets?.required ?? []).map((item) => item.name),
  );
  const secretNames = new Set();
  for (const item of pods) {
    const label = `${item.kind}/${item.metadata.name}`;
    const template = podOf(item);
    const spec = template.spec;
    const extraEnvNames = new Set(
      [
        ...(values.extraEnv ?? []),
        ...((item.kind === "Job"
          ? values.bootstrap
          : values.workloads?.[
              template.metadata.labels["app.kubernetes.io/component"]
            ]
        )?.extraEnv ?? []),
      ].map((entry) => entry.name),
    );
    // No pod has a token, except the issuer's when the operator opted in (a KMS signer's credential chain).
    const podComponent =
      template.metadata.labels["app.kubernetes.io/component"];
    const issuerPod = isIssuerWorkload(podComponent);
    if (spec.automountServiceAccountToken !== (issuerPod && tokenOptIn))
      fail(
        `${label}: automountServiceAccountToken must be ${issuerPod && tokenOptIn} (token opt-in is ${tokenOptIn}, issuer pod ${issuerPod})`,
      );
    if (spec.securityContext?.runAsNonRoot !== true)
      fail(`${label}: runAsNonRoot must be true`);
    if (spec.securityContext?.seccompProfile?.type !== "RuntimeDefault")
      fail(`${label}: seccompProfile must be RuntimeDefault`);
    if (spec.hostNetwork || spec.hostPID || spec.hostIPC)
      fail(`${label}: host namespaces are not allowed`);
    for (const container of spec.containers) {
      const where = `${label}/${container.name}`;
      const sc = container.securityContext ?? {};
      if (sc.readOnlyRootFilesystem !== true)
        fail(`${where}: readOnlyRootFilesystem must be true`);
      if (sc.allowPrivilegeEscalation !== false)
        fail(`${where}: allowPrivilegeEscalation must be false`);
      if (!(sc.capabilities?.drop ?? []).includes("ALL"))
        fail(`${where}: capabilities must drop ALL`);
      if (sc.privileged) fail(`${where}: privileged`);
      if (!/@sha256:[a-f0-9]{64}$/.test(container.image)) {
        if (production)
          fail(
            `${where}: production image must be a digest, got ${container.image}`,
          );
      }
      if (/:latest$/.test(container.image)) fail(`${where}: image uses latest`);
      if (
        !container.resources?.requests?.memory ||
        !container.resources?.requests?.cpu
      )
        fail(`${where}: resource requests are required`);
      if (container.resources?.limits?.cpu)
        fail(`${where}: no CPU limit by default (throttling)`);
      for (const entry of container.env ?? []) {
        // The operator's own extraEnv (their Secret, not a stack secret) is checked by assertExtras.
        if (extraEnvNames.has(entry.name)) continue;
        if (entry.valueFrom?.secretKeyRef) {
          secretNames.add(entry.name);
          if (production && !requiredNames.has(entry.name))
            fail(`${where}: ${entry.name} is not in secrets.required`);
        } else if (
          /(PASSWORD|TOKEN|SECRET_KEY|CREDENTIALS|_URL)$/.test(entry.name) &&
          !/^ERRTRAQ_(PUBLIC|BOOTSTRAP)/.test(entry.name) &&
          entry.value?.length &&
          /:\/\/\S+:\S+@|-----BEGIN/.test(entry.value)
        )
          fail(`${where}: ${entry.name} carries a secret literal`);
      }
    }
    // The pod's secretKeyRef set must equal what the values say that workload holds.
    const component = template.metadata.labels["app.kubernetes.io/component"];
    const holder =
      values.workloads?.[component] ??
      (values.bootstrap?.workload === component ? values.bootstrap : undefined);
    if (holder) {
      const got = spec.containers
        .flatMap((c) => c.env ?? [])
        .filter((e) => e.valueFrom?.secretKeyRef && !extraEnvNames.has(e.name))
        .map((e) => e.name)
        .sort();
      const want = [...(holder.secrets ?? [])].sort();
      if (JSON.stringify(got) !== JSON.stringify(want))
        fail(
          `${label}: secretKeyRef set ${got.join(",")} differs from values ${want.join(",")}`,
        );
    }
  }
  failures.push(...assertRoleUsers({ pods, podOf, values }));
  // A fixture that names its store engine must render that engine's per-role credentials and no
  // other engine's (the checks above are vacuous on a release without role users).
  if (roleUsers) {
    for (const engine of ROLE_USER_ENGINES) {
      const dedicated = new RegExp(`^ERRTRAQ_${engine}_SECRET_[A-Z]+$`);
      const rendered = pods.some((item) =>
        podOf(item).spec.containers.some((c) =>
          (c.env ?? []).some((e) => dedicated.test(e.name)),
        ),
      );
      if (rendered !== (engine === roleUsers))
        fail(
          `${engine} role credentials are ${rendered ? "rendered" : "missing"} in a ${roleUsers} release`,
        );
    }
  }
  failures.push(...assertNatsAuth({ objects, values, byKind, pods, podOf }));
  const sharedAnnotations = values.serviceAccount?.annotations ?? {};
  const issuerAnnotations = values.issuer?.serviceAccount?.annotations ?? {};
  for (const account of byKind("ServiceAccount")) {
    const issuerAccount = issuerNames.some(
      (name) => account.metadata.name === `${RELEASE}-${name}`,
    );
    if (account.automountServiceAccountToken !== (issuerAccount && tokenOptIn))
      fail(
        `ServiceAccount/${account.metadata.name}: the token may be mounted only on the issuer's account, and only on opt-in`,
      );
    // Cloud identity annotations belong to the issuer's account alone.
    const annotations = account.metadata.annotations ?? {};
    for (const [key, value] of Object.entries(issuerAnnotations))
      if (
        (annotations[key] === value) !==
        (issuerAccount || key in sharedAnnotations)
      )
        fail(
          `ServiceAccount/${account.metadata.name}: issuer annotation ${key} ${issuerAccount ? "is missing" : "must not be here"}`,
        );
  }
  for (const kind of [
    "Role",
    "RoleBinding",
    "ClusterRole",
    "ClusterRoleBinding",
  ])
    if (byKind(kind).length)
      fail(`${kind} must not be rendered: the application needs no API access`);
  if (production && byKind("Secret").length)
    fail("a production render must contain no Secret object");
  // Autoscaling, disruption budgets and services follow the values.
  for (const [name, w] of Object.entries(values.workloads ?? {})) {
    const full = `${RELEASE}-${name}`;
    const has = (kind) =>
      byKind(kind).some((item) => item.metadata.name === full);
    if (!!w.autoscaling?.enabled !== has("HorizontalPodAutoscaler"))
      fail(`${name}: HPA presence differs from autoscaling.enabled`);
    if (!!w.pdb?.enabled !== has("PodDisruptionBudget"))
      fail(`${name}: PDB presence differs from pdb.enabled`);
    if (!!w.port !== has("Service"))
      fail(`${name}: Service presence differs from port`);
    const deployment = byKind("Deployment").find(
      (item) => item.metadata.name === full,
    );
    // A cron-only workload is only the template of the CronJobs: no pod stays up, so no Deployment
    // (one would crash-loop on the heartbeat probe: nothing writes it).
    const cronOnly = w.roles?.length === 1 && w.roles[0] === "cron";
    if (cronOnly !== (deployment === undefined))
      fail(
        `${name}: ${cronOnly ? "a cron-only workload must not have a Deployment" : "the workload has no Deployment"}`,
      );
    if (
      deployment &&
      w.autoscaling?.enabled &&
      deployment.spec.replicas !== undefined
    )
      fail(`${name}: replicas must be unset under an HPA`);
    if (
      deployment &&
      !w.autoscaling?.enabled &&
      deployment.spec.replicas !== w.replicas
    )
      fail(`${name}: replicas differ from values`);
    const container = deployment?.spec.template.spec.containers[0];
    if (deployment && w.port && !container?.readinessProbe)
      fail(`${name}: HTTP workload has no readiness probe`);
    if (deployment && !w.port && !container?.livenessProbe?.exec)
      fail(`${name}: worker has no heartbeat liveness probe`);
    if (
      container &&
      w.port &&
      JSON.stringify(container.readinessProbe ?? null).includes(
        String(w.port),
      ) &&
      !container.readinessProbe.httpGet.port
    )
      fail(`${name}: readiness must probe the health port`);
  }
  for (const [name, job] of Object.entries(values.cronJobs ?? {})) {
    const cron = byKind("CronJob").find(
      (item) => item.metadata.name === `${RELEASE}-cron-${name}`,
    );
    if (!cron) {
      fail(`CronJob for ${name} is missing`);
      continue;
    }
    if (cron.spec.schedule !== job.schedule)
      fail(
        `${name}: schedule ${cron.spec.schedule} differs from values ${job.schedule}`,
      );
    if (cron.spec.concurrencyPolicy !== "Forbid")
      fail(`${name}: concurrencyPolicy must be Forbid`);
    const command =
      cron.spec.jobTemplate.spec.template.spec.containers[0].command;
    if (command.at(-2) !== "--job" || command.at(-1) !== name)
      fail(`${name}: command must end with --job ${name}`);
  }
  if (byKind("CronJob").length !== Object.keys(values.cronJobs ?? {}).length)
    fail("CronJob count differs from values.cronJobs");
  if (values.bootstrap?.enabled) {
    const job = byKind("Job")[0];
    const hooks = job?.metadata.annotations?.["helm.sh/hook"] ?? "";
    // A pre-install hook runs before the quick-start subcharts exist, so they rule it out on
    // install (`helm template` renders an install).
    const subcharts = ["postgresql", "valkey", "nats"].some(
      (name) => values[name]?.enabled,
    );
    if (values.bootstrap.hook === false || subcharts) {
      if (hooks)
        fail(
          "bootstrap Job must not be a hook when bootstrap.hook is false or a quick-start subchart is enabled",
        );
      if (!job?.spec.ttlSecondsAfterFinished)
        fail(
          "a non-hook bootstrap Job must set ttlSecondsAfterFinished (it holds the administrator credential)",
        );
      if (!/-r\d+$/.test(job?.metadata.name ?? ""))
        fail("a non-hook bootstrap Job must be named per release revision");
    } else {
      if (!/pre-install/.test(hooks) || !/pre-upgrade/.test(hooks))
        fail("bootstrap Job must be a pre-install,pre-upgrade hook");
      if (
        !/hook-succeeded/.test(
          job?.metadata.annotations?.["helm.sh/hook-delete-policy"] ?? "",
        )
      )
        fail(
          "bootstrap Job must be deleted when it succeeds (it holds the administrator credential)",
        );
    }
    if (
      job &&
      !job.spec.template.spec.containers[0].command.includes("--bootstrap")
    )
      fail("bootstrap Job must run the --bootstrap entry mode");
    // No other pod may receive a secret that only the bootstrap Job holds.
    const exclusive = (values.bootstrap.secrets ?? []).filter(
      (secret) =>
        !Object.values(values.workloads ?? {}).some((w) =>
          (w.secrets ?? []).includes(secret),
        ),
    );
    for (const item of byKind("Deployment"))
      for (const entry of item.spec.template.spec.containers.flatMap(
        (c) => c.env ?? [],
      ))
        if (exclusive.includes(entry.name))
          fail(
            `${item.metadata.name}: receives ${entry.name}, which is the bootstrap Job's alone`,
          );
  }
  if (values.networkPolicy?.enabled) {
    if (
      !byKind("NetworkPolicy").some(
        (item) =>
          item.spec.policyTypes?.includes("Ingress") &&
          !item.spec.ingress &&
          !item.spec.podSelector.matchLabels["app.kubernetes.io/component"],
      )
    )
      fail("a default-deny ingress NetworkPolicy is missing");
  }
  const exposed = values.exposure?.kind;
  if (exposed === "ingress" && !byKind("Ingress").length)
    fail("Ingress is missing");
  if (exposed === "gateway-api" && !byKind("HTTPRoute").length)
    fail("HTTPRoute is missing");
  if (exposed === "ingress" && byKind("HTTPRoute").length)
    fail("HTTPRoute rendered for an Ingress stack");
  for (const ingress of byKind("Ingress"))
    for (const rule of ingress.spec.rules)
      for (const path of rule.http.paths)
        if (/health|ready/.test(path.path)) fail(`Ingress routes ${path.path}`);
  // One Ingress per host, with the global annotations plus its own surface's (hostAnnotations).
  if (exposed === "ingress") {
    const hosts = values.exposure.hosts ?? {};
    const global = values.exposure.annotations ?? {};
    const perHost = values.exposure.hostAnnotations ?? {};
    for (const ingress of byKind("Ingress")) {
      if (ingress.spec.rules.length !== 1)
        fail(
          `${ingress.metadata.name}: an Ingress must carry exactly one host`,
        );
      const host = ingress.spec.rules[0].host;
      const surfaces = Object.keys(hosts).filter((key) => hosts[key] === host);
      const expected = { ...global };
      for (const surface of surfaces) Object.assign(expected, perHost[surface]);
      const actual = ingress.metadata.annotations ?? {};
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        const sort = (o) => JSON.stringify(Object.entries(o).sort());
        if (sort(actual) !== sort(expected))
          fail(
            `${ingress.metadata.name} (${host}): annotations ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
          );
      }
      if (
        host === hosts.ingest &&
        host !== hosts.api &&
        Object.keys(actual).some((key) => /auth-tls/.test(key))
      )
        fail(
          `${ingress.metadata.name}: the ingest Ingress carries an auth-tls annotation`,
        );
      for (const entry of ingress.spec.tls ?? [])
        if (entry.hosts.length !== 1 || entry.hosts[0] !== host)
          fail(`${ingress.metadata.name}: tls hosts are not just ${host}`);
    }
  }
  failures.push(...assertIssuer({ objects, values, issuerNames, byKind }));
  failures.push(...assertRelease({ objects, values, byKind, podOf }));
  failures.push(...assertArchive({ objects, values, byKind, pods, podOf }));
  failures.push(...assertExtras({ values, pods, podOf }));
  return failures;
}
/**
 * extraVolumes / extraVolumeMounts / extraEnv: every pod gets the global list followed by its own
 * workload's (a CronJob takes its hosting workload's, the bootstrap Job the bootstrap block's), the
 * volumes reach the pod spec, the mounts and env reach every container, and a Secret or ConfigMap
 * volume is mounted read-only. Pods of a workload without its own lists carry the global ones only.
 */
export function assertExtras({ values, pods, podOf }) {
  const failures = [];
  const keys = ["extraVolumes", "extraVolumeMounts", "extraEnv"];
  const used =
    keys.some((key) => (values[key] ?? []).length) ||
    Object.values(values.workloads ?? {}).some((w) =>
      keys.some((key) => (w[key] ?? []).length),
    ) ||
    keys.some((key) => (values.bootstrap?.[key] ?? []).length);
  if (!used) return failures;
  for (const item of pods) {
    const label = `${item.kind}/${item.metadata.name}`;
    const template = podOf(item);
    const own =
      item.kind === "Job"
        ? values.bootstrap
        : values.workloads[
            template.metadata.labels["app.kubernetes.io/component"]
          ];
    const want = Object.fromEntries(
      keys.map((key) => [key, [...(values[key] ?? []), ...(own?.[key] ?? [])]]),
    );
    const volumes = template.spec.volumes ?? [];
    for (const volume of want.extraVolumes)
      if (!volumes.some((have) => have.name === volume.name))
        failures.push(`${label}: extra volume ${volume.name} is missing`);
    const secretLike = new Set(
      want.extraVolumes
        .filter((volume) => volume.secret || volume.configMap)
        .map((volume) => volume.name),
    );
    for (const container of template.spec.containers) {
      const where = `${label}/${container.name}`;
      for (const mount of want.extraVolumeMounts) {
        const have = (container.volumeMounts ?? []).find(
          (item) => item.name === mount.name,
        );
        if (!have || have.mountPath !== mount.mountPath)
          failures.push(`${where}: extra mount ${mount.name} is missing`);
        else if (secretLike.has(mount.name) && have.readOnly !== true)
          failures.push(`${where}: extra mount ${mount.name} must be readOnly`);
      }
      for (const entry of want.extraEnv)
        if (!(container.env ?? []).some((have) => have.name === entry.name))
          failures.push(`${where}: extra env ${entry.name} is missing`);
      const chartNames = (container.env ?? [])
        .map((have) => have.name)
        .filter((name) => name.startsWith("ERRTRAQ_"));
      if (new Set(chartNames).size !== chartNames.length)
        failures.push(`${where}: an ERRTRAQ_ env name is set twice`);
      const names = (container.env ?? []).map((have) => have.name);
      if (new Set(names).size !== names.length)
        failures.push(`${where}: an env name is set twice`);
    }
    // Nothing beyond the declared lists leaks into the pod: a role without its own lists has the global ones.
    const declared = new Set(want.extraVolumes.map((volume) => volume.name));
    const leaked = volumes
      .map((have) => have.name)
      .filter(
        (name) =>
          ["internal-ca", "client-cert"].includes(name) && !declared.has(name),
      );
    if (leaked.length)
      failures.push(`${label}: extra volume ${leaked.join(", ")} leaked`);
  }
  return failures;
}
const STATIC_CREDENTIAL =
  /(^|_)(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|HMAC)(_|$)|^AWS_(ACCESS|SECRET|SESSION)/;
/**
 * The archive role and the cloud identity (K-D6). A stack without an archive renders nothing of it:
 * no archive image, no identity annotation, no projected token. With one: the archive Deployment and
 * every CronJob that runs the archive jobs use the archive image, carry no static credential under
 * any name (environment, Secret key or Secret name), run in a ServiceAccount of their own with the
 * identity's annotation, and (generic mode only) mount an audience-bound token that no other pod has.
 */
export function assertArchive({ objects, values, byKind, pods, podOf }) {
  const failures = [];
  const fail = (message) => failures.push(message);
  const workloads = values.workloads ?? {};
  const identified = Object.entries(workloads).filter(
    ([, w]) => w.workloadIdentity,
  );
  const archiveNames = Object.entries(workloads)
    .filter(([, w]) => (w.roles ?? []).includes("archive"))
    .map(([name]) => name);
  const identity = (name) => values.workloadIdentity?.[name];
  const tokenVolume = (spec) =>
    (spec.volumes ?? []).filter((volume) =>
      (volume.projected?.sources ?? []).some((src) => src.serviceAccountToken),
    );
  const componentOf = (item) =>
    podOf(item).metadata.labels["app.kubernetes.io/component"];
  if (!identified.length) {
    if (values.archiveImage?.repository)
      fail("an archive image is set but no workload runs from it");
    for (const item of objects) {
      const text = JSON.stringify(item);
      if (/errtraq-aws-token|-archive-egress/.test(text))
        fail(
          `${item.kind}/${item.metadata?.name}: cloud identity rendered for a stack without one`,
        );
    }
    return failures;
  }
  const archiveImage = (values.archiveImage?.digest ?? "").length
    ? `${values.archiveImage.repository}@${values.archiveImage.digest}`
    : undefined;
  const baseImage = `${values.image?.repository}@${values.image?.digest}`;
  for (const item of pods) {
    const label = `${item.kind}/${item.metadata.name}`;
    const component = componentOf(item);
    const spec = podOf(item).spec;
    const w = workloads[component];
    const id = identity(component);
    const container = spec.containers[0];
    const wantArchiveImage = !!w?.workloadIdentity;
    if (w && archiveImage) {
      const want = wantArchiveImage ? archiveImage : baseImage;
      if (container.image !== want)
        fail(
          `${label}: image ${container.image} must be ${want} (only the archive and API workloads run the DuckDB image)`,
        );
    }
    // The audience-bound token: only on a workload in web-identity mode, and on all its pods.
    const tokens = tokenVolume(spec);
    const wantsToken = !!w?.workloadIdentity && id?.mode === "web-identity";
    const issuerToken = spec.automountServiceAccountToken === true;
    if (!!tokens.length !== wantsToken)
      fail(
        `${label}: the projected token volume ${wantsToken ? "is missing" : "must not be here"}`,
      );
    if (wantsToken) {
      const source = tokens[0].projected.sources.find(
        (src) => src.serviceAccountToken,
      ).serviceAccountToken;
      if (source.audience !== (id.audience ?? "sts.amazonaws.com"))
        fail(`${label}: the token audience is ${source.audience}`);
      const mount = container.volumeMounts.find(
        (m) => m.name === tokens[0].name,
      );
      if (
        !mount?.readOnly ||
        mount.mountPath !== "/var/run/secrets/errtraq/aws"
      )
        fail(`${label}: the token must be mounted read-only at the AWS path`);
      const env = Object.fromEntries(
        container.env.map((e) => [e.name, e.value]),
      );
      if (
        env.AWS_WEB_IDENTITY_TOKEN_FILE !==
          "/var/run/secrets/errtraq/aws/token" ||
        env.AWS_ROLE_ARN !== id.roleArn
      )
        fail(`${label}: AWS_ROLE_ARN or AWS_WEB_IDENTITY_TOKEN_FILE is wrong`);
    }
    if (issuerToken && w?.workloadIdentity)
      fail(`${label}: the default ServiceAccount token must not be mounted`);
    if (w?.workloadIdentity) {
      const region = container.env.find((e) => e.name === "AWS_REGION")?.value;
      if (region !== id?.region)
        fail(
          `${label}: AWS_REGION ${region} differs from the identity's region`,
        );
    }
    // No static credential for the archive role, under any name; none for an identity workload's
    // cloud access either (the API keeps its blob key pair, which is not an archive credential).
    if ((w?.roles ?? []).includes("archive")) {
      for (const entry of container.env) {
        if (STATIC_CREDENTIAL.test(entry.name))
          fail(
            `${label}: ${entry.name} is a static credential in the archive pod`,
          );
        const ref = entry.valueFrom?.secretKeyRef;
        if (
          ref &&
          (STATIC_CREDENTIAL.test(ref.key) || STATIC_CREDENTIAL.test(ref.name))
        )
          fail(
            `${label}: ${entry.name} reads the Secret key ${ref.key}, a static credential`,
          );
        if (
          typeof entry.value === "string" &&
          STATIC_CREDENTIAL.test(entry.value)
        )
          fail(
            `${label}: ${entry.name} names a static credential (${entry.value})`,
          );
      }
      if (spec.volumes?.some((v) => v.secret))
        fail(`${label}: the archive pod mounts a Secret volume`);
    }
  }
  // The identity annotations sit on the ServiceAccounts of identity workloads only.
  for (const account of byKind("ServiceAccount")) {
    const name = Object.keys(workloads).find(
      (id) => account.metadata.name === `${RELEASE}-${id}`,
    );
    const id = name ? identity(name) : undefined;
    const annotations = account.metadata.annotations ?? {};
    const identityAccount = !!(name && workloads[name].workloadIdentity);
    if (
      identityAccount &&
      id?.mode === "irsa" &&
      annotations["eks.amazonaws.com/role-arn"] !== id.roleArn
    )
      fail(
        `ServiceAccount/${account.metadata.name}: the IRSA role annotation is missing`,
      );
    if (
      identityAccount &&
      id?.gcpServiceAccount &&
      annotations["iam.gke.io/gcp-service-account"] !== id.gcpServiceAccount
    )
      fail(
        `ServiceAccount/${account.metadata.name}: the GKE service account annotation is missing`,
      );
    if (!identityAccount || id?.mode !== "irsa")
      if (annotations["eks.amazonaws.com/role-arn"])
        fail(
          `ServiceAccount/${account.metadata.name}: an IRSA role must not be here`,
        );
    if (!identityAccount && annotations["iam.gke.io/gcp-service-account"])
      fail(
        `ServiceAccount/${account.metadata.name}: a GKE service account must not be here`,
      );
  }
  // The archive jobs run in the archive workload, never in cron (its image has no engine).
  for (const [job, spec] of Object.entries(values.cronJobs ?? {})) {
    const roles = workloads[spec.workload]?.roles ?? [];
    const archiveJob = [
      "archive-planner",
      "retention",
      "erasure-worker",
      "project-delete",
    ].includes(job);
    if (archiveNames.length && archiveJob !== roles.includes("archive"))
      fail(
        `CronJob ${job} runs in ${spec.workload}, which ${archiveJob ? "is not" : "is"} the archive workload`,
      );
  }
  // Egress of the identity workloads: one policy, selecting exactly them.
  const egress = values.networkPolicy?.archiveEgress?.to ?? [];
  const policy = byKind("NetworkPolicy").find(
    (item) => item.metadata.name === `${RELEASE}-archive-egress`,
  );
  if (
    !!policy !==
    (values.networkPolicy?.egress?.enabled === true && egress.length > 0)
  )
    fail(
      "the archive egress NetworkPolicy differs from networkPolicy.archiveEgress",
    );
  if (policy) {
    const selected =
      policy.spec.podSelector.matchExpressions?.[0]?.values ?? [];
    if (
      JSON.stringify([...selected].sort()) !==
      JSON.stringify(identified.map(([n]) => n).sort())
    )
      fail(
        "the archive egress policy must select exactly the workloads with a cloud identity",
      );
  }
  return failures;
}
/**
 * The quick-start NATS server and the credential it implies (nats.auth.enabled). Authenticated
 * (the default): the server is started with --auth from a Secret reference. Opted out
 * (`enabled: false`, development only): no --auth, no credential env, no Secret reference on the
 * server, and no errtraq pod and no Secret object carries a NATS credential. The server takes its
 * settings from flags (there is no config file), so "no authorization block" is "no --auth flag".
 */
export function assertNatsAuth({ values, byKind, pods, podOf }) {
  const failures = [];
  const fail = (message) => failures.push(message);
  const server = byKind("StatefulSet").find(
    (item) => item.metadata.labels?.["app.kubernetes.io/name"] === "nats",
  );
  if (!values.nats?.enabled) {
    if (server) fail("the NATS server is rendered while nats.enabled is off");
    return failures;
  }
  if (!server) return ["nats.enabled is on and no NATS StatefulSet rendered"];
  const containers = server.spec.template.spec.containers;
  const command = containers.flatMap((c) => c.command ?? []).join(" ");
  const env = containers.flatMap((c) => c.env ?? []);
  const secretRefs = JSON.stringify(containers).includes("secretKeyRef");
  if (values.nats.auth?.enabled === false) {
    if (/--auth|--user|--pass|authorization|--config/.test(command))
      fail(`the unauthenticated NATS server has an auth flag: ${command}`);
    if (env.length || secretRefs)
      fail("the unauthenticated NATS server has env or a Secret reference");
    // The errtraq side: no pod holds a NATS credential, whatever the source.
    for (const item of pods)
      for (const container of podOf(item).spec.containers)
        for (const entry of container.env ?? [])
          if (/NATS.*(CREDENTIALS|TOKEN|PASSWORD|USER)/i.test(entry.name))
            fail(
              `${item.kind}/${item.metadata.name}: ${entry.name} on a NATS server without authentication`,
            );
    for (const secret of byKind("Secret"))
      for (const key of Object.keys({
        ...secret.data,
        ...secret.stringData,
      }))
        if (/NATS/i.test(key))
          fail(`Secret/${secret.metadata.name} carries ${key}`);
  } else {
    if (!/--auth "\$NATS_TOKEN"/.test(command))
      fail("the NATS server does not start with --auth from its token");
    if (!env.some((e) => e.name === "NATS_TOKEN" && e.valueFrom?.secretKeyRef))
      fail("the NATS token does not come from a Secret reference");
  }
  return failures;
}

/**
 * The release role, only when the stack has it: its own Deployment and Service, a host of its own
 * routed to it alone (no path prefix of another host), no UI, no queue or KV setting on its pod, and
 * the API told where it is. Without the role nothing release shaped may be rendered.
 */
function assertRelease({ objects, values, byKind, podOf }) {
  const failures = [];
  const fail = (message) => failures.push(message);
  const names = Object.entries(values.workloads ?? {})
    .filter(([, w]) => (w.roles ?? []).includes("release"))
    .map(([name]) => name);
  const envNames = (deployment) =>
    podOf(deployment).spec.containers.flatMap((c) =>
      (c.env ?? []).map((e) => e.name),
    );
  if (!names.length) {
    for (const item of objects)
      if (/release/.test(item.metadata?.name ?? ""))
        fail(
          `${item.kind}/${item.metadata.name}: a release object without the release role`,
        );
    for (const item of byKind("Deployment"))
      if (envNames(item).includes("ERRTRAQ_RELEASE_URL"))
        fail(
          `${item.metadata.name}: carries ERRTRAQ_RELEASE_URL without the role`,
        );
    return failures;
  }
  const services = names.map((name) => `${RELEASE}-${name}`);
  for (const name of names) {
    const w = values.workloads[name];
    const full = `${RELEASE}-${name}`;
    const deployment = byKind("Deployment").find(
      (item) => item.metadata.name === full,
    );
    if (!deployment) fail(`${name}: the release workload has no Deployment`);
    if (!byKind("Service").some((s) => s.metadata.name === full))
      fail(`${name}: the release workload has no Service`);
    if (w.roles.length !== 1)
      fail(
        `${name}: the release role shares a workload with ${w.roles.join(",")}`,
      );
    if (deployment) {
      const probe = deployment.spec.template.spec.containers[0]?.readinessProbe;
      if (!probe) fail(`${name}: the release pod has no readiness probe`);
      const own = envNames(deployment);
      for (const other of [
        "ERRTRAQ_UI_DIR",
        "ERRTRAQ_PUBLIC_INGEST_URL",
        "ERRTRAQ_RELEASE_URL",
      ])
        if (own.includes(other))
          fail(`${name}: the release pod receives ${other}`);
    }
    if (!byKind("ServiceAccount").some((a) => a.metadata.name === full))
      fail(`${name}: the release workload has no ServiceAccount of its own`);
  }
  // The API is told the origin (the stack derived it from the host) and no other pod is.
  const host = values.exposure?.hosts?.release;
  for (const deployment of byKind("Deployment")) {
    const holds = envNames(deployment).includes("ERRTRAQ_RELEASE_URL");
    const api =
      podOf(deployment).metadata.labels["app.kubernetes.io/component"] ===
      "api";
    if (api && host && !holds)
      fail(
        `${deployment.metadata.name}: the API is not told the release origin`,
      );
    if (!api && holds)
      fail(
        `${deployment.metadata.name}: carries ERRTRAQ_RELEASE_URL, which is the API's alone`,
      );
  }
  if (values.exposure?.kind) {
    if (!host) fail("exposure has no release host");
    const routes = [
      ...byKind("Ingress").flatMap((ingress) =>
        ingress.spec.rules.flatMap((rule) =>
          rule.http.paths.map((path) => ({
            host: rule.host,
            path: path.path,
            service: path.backend.service.name,
          })),
        ),
      ),
      ...byKind("HTTPRoute").flatMap((route) =>
        route.spec.rules.flatMap((rule) =>
          rule.backendRefs.flatMap((ref) =>
            route.spec.hostnames.map((h) => ({
              host: h,
              path: "/",
              service: ref.name,
            })),
          ),
        ),
      ),
    ];
    for (const route of routes) {
      const toRelease = services.includes(route.service);
      if (toRelease && (route.host !== host || route.path !== "/"))
        fail(
          `the release service is routed on ${route.host}${route.path}, not the root of its own host`,
        );
      if (!toRelease && route.host === host)
        fail(`${route.service} is routed on the release host`);
    }
    if (host && !routes.some((route) => route.host === host))
      fail("the release host is not routed");
  }
  return failures;
}

/**
 * The token issuer, only when the stack has the role: its own Deployment and Service, its own host,
 * its signing Secret and settings in that pod alone, nothing of the backing services, egress of its
 * own. Without the role nothing issuer shaped may be rendered.
 */
function assertIssuer({ objects, values, issuerNames, byKind }) {
  const failures = [];
  const fail = (message) => failures.push(message);
  const config = "ERRTRAQ_ISSUER_CONFIG";
  const envOf = (deployment) =>
    deployment.spec.template.spec.containers.flatMap((c) => c.env ?? []);
  if (!issuerNames.length) {
    // The chart must not conjure an issuer, and no pod may carry its settings.
    for (const item of objects)
      if (/issuer/.test(item.metadata?.name ?? ""))
        fail(
          `${item.kind}/${item.metadata.name}: an issuer object without the issuer role`,
        );
    for (const item of byKind("Deployment"))
      if (envOf(item).some((entry) => entry.name === config))
        fail(
          `${item.metadata.name}: carries ${config} without the issuer role`,
        );
    return failures;
  }
  const issuerServices = issuerNames.map((name) => `${RELEASE}-${name}`);
  const deployments = byKind("Deployment");
  for (const name of issuerNames) {
    const w = values.workloads[name];
    const deployment = deployments.find(
      (item) => item.metadata.name === `${RELEASE}-${name}`,
    );
    if (!deployment) {
      fail(`${name}: the issuer has no Deployment`);
      continue;
    }
    if (
      !byKind("Service").some((s) => s.metadata.name === `${RELEASE}-${name}`)
    )
      fail(`${name}: the issuer has no Service`);
    if (w.roles.length !== 1)
      fail(`${name}: the issuer shares a workload with ${w.roles.join(",")}`);
    const env = envOf(deployment);
    if (!env.some((entry) => entry.name === config && entry.value))
      fail(`${name}: the issuer pod has no ${config}`);
    // Only the signer's own keys: nothing of the store, queue, blob or KV.
    const backing =
      /POSTGRES|MYSQL|REDIS|NATS|QUEUE|BLOB|S3|DATABASE|KV|_DSN|BOOTSTRAP/i;
    for (const entry of env)
      if (backing.test(entry.name))
        fail(`${name}: the issuer pod receives ${entry.name}`);
    for (const entry of env.filter((e) => e.valueFrom?.secretKeyRef))
      for (const other of deployments)
        if (
          other !== deployment &&
          envOf(other).some((e) => e.name === entry.name)
        )
          fail(
            `${other.metadata.name}: receives ${entry.name}, which is the issuer's alone`,
          );
  }
  for (const other of deployments)
    if (
      !issuerServices.includes(other.metadata.name) &&
      envOf(other).some((entry) => entry.name === config)
    )
      fail(
        `${other.metadata.name}: receives ${config}, which is the issuer's alone`,
      );
  // Exposure: the issuer's host routes only to the issuer, and nothing else routes to it elsewhere.
  const issuerHost = values.exposure?.hosts?.issuer;
  if (values.exposure?.kind) {
    if (!issuerHost) fail("exposure has no issuer host");
    if (
      issuerHost &&
      [values.exposure.hosts.api, values.exposure.hosts.ingest].includes(
        issuerHost,
      )
    )
      fail("the issuer host is shared with another role");
    const routes = [
      ...byKind("Ingress").flatMap((ingress) =>
        ingress.spec.rules.flatMap((rule) =>
          rule.http.paths.map((path) => ({
            host: rule.host,
            service: path.backend.service.name,
          })),
        ),
      ),
      ...byKind("HTTPRoute").flatMap((route) =>
        route.spec.rules.flatMap((rule) =>
          rule.backendRefs.flatMap((ref) =>
            route.spec.hostnames.map((host) => ({ host, service: ref.name })),
          ),
        ),
      ),
    ];
    for (const route of routes) {
      const toIssuer = issuerServices.includes(route.service);
      if (toIssuer && route.host !== issuerHost)
        fail(`the issuer service is routed on ${route.host}, not its own host`);
      if (!toIssuer && route.host === issuerHost)
        fail(`${route.service} is routed on the issuer's host`);
    }
    // An issuer that terminates TLS is never behind an Ingress or an HTTPRoute (see assertIssuerTls).
    if (
      issuerHost &&
      !values.issuer?.tls?.enabled &&
      !routes.some((route) => route.host === issuerHost)
    )
      fail("the issuer's host is not routed");
  }
  failures.push(...assertIssuerTls({ objects, values, issuerNames, byKind }));
  // Egress: the backing services of networkPolicy.egress.to never reach the issuer.
  if (values.networkPolicy?.enabled && values.networkPolicy.egress?.enabled) {
    const egress = byKind("NetworkPolicy").filter(
      (item) => item.spec.policyTypes?.includes("Egress") && item.spec.egress,
    );
    const selects = (policy, name) => {
      const expressions = policy.spec.podSelector.matchExpressions ?? [];
      const byComponent = expressions.find(
        (e) => e.key === "app.kubernetes.io/component",
      );
      if (!byComponent) return true;
      return byComponent.operator === "In"
        ? byComponent.values.includes(name)
        : !byComponent.values.includes(name);
    };
    for (const name of issuerNames)
      for (const policy of egress) {
        const rules = policy.spec.egress ?? [];
        const dnsOnly = rules.every((rule) =>
          (rule.to ?? []).every(
            (peer) => peer.podSelector?.matchLabels?.["k8s-app"] === "kube-dns",
          ),
        );
        const issuerOwn = policy.metadata.name.endsWith("-issuer-egress");
        if (selects(policy, name) && !dnsOnly && !issuerOwn)
          fail(
            `${policy.metadata.name}: the backing services' egress reaches the issuer pod`,
          );
      }
    const own = egress.find((item) =>
      item.metadata.name.endsWith("-issuer-egress"),
    );
    const wanted = (values.networkPolicy.issuerEgress?.to ?? []).length > 0;
    if (wanted !== (own !== undefined))
      fail(
        "the issuer's own egress policy must exist exactly when issuerEgress.to is set",
      );
    if (own && !issuerNames.every((name) => selects(own, name)))
      fail("the issuer's egress policy does not select the issuer");
  }
  return failures;
}
/**
 * An issuer that terminates TLS itself (issuer.tls, for mTLS clients): the server certificate and
 * key and the client CA are mounted into the issuer pod and no other, the Service passes the TLS
 * port through (probes stay on the plain health port), and the exposure never terminates TLS: no
 * Ingress or HTTPRoute rule for the issuer, a TLSRoute or the Service itself (LoadBalancer, NodePort).
 * Without it nothing of this may render.
 */
export function assertIssuerTls({ objects, values, issuerNames, byKind }) {
  const failures = [];
  const fail = (message) => failures.push(message);
  const tls = values.issuer?.tls ?? {};
  const on = tls.enabled === true && issuerNames.length > 0;
  const volumeNames = ["errtraq-issuer-tls", "errtraq-issuer-client-ca"];
  const pods = [
    ...byKind("Deployment"),
    ...byKind("CronJob"),
    ...byKind("Job"),
  ];
  const specOf = (item) =>
    (item.kind === "CronJob"
      ? item.spec.jobTemplate.spec.template
      : item.spec.template
    ).spec;
  const isIssuerPod = (item) =>
    issuerNames.some((name) => item.metadata.name === `${RELEASE}-${name}`);
  for (const item of pods) {
    const spec = specOf(item);
    const label = `${item.kind}/${item.metadata.name}`;
    const mounts = spec.containers.flatMap((c) => c.volumeMounts ?? []);
    const env = spec.containers.flatMap((c) => c.env ?? []);
    const mine = on && isIssuerPod(item) && item.kind === "Deployment";
    for (const name of volumeNames)
      if (!mine && (spec.volumes ?? []).some((v) => v.name === name))
        fail(`${label}: mounts ${name}, which is the issuer pod's alone`);
    for (const name of volumeNames)
      if (!mine && mounts.some((m) => m.name === name))
        fail(`${label}: mounts ${name}, which is the issuer pod's alone`);
    if (!mine && env.some((e) => e.name === "ERRTRAQ_ISSUER_TLS"))
      fail(`${label}: carries ERRTRAQ_ISSUER_TLS, which is the issuer's alone`);
    if (!mine && spec.securityContext?.fsGroup !== undefined)
      fail(`${label}: fsGroup is set outside the issuer's TLS pod`);
    // The Secret and ConfigMap of the TLS material are named nowhere else.
    const named = [
      tls.secretName,
      tls.clientCa?.secretName,
      tls.clientCa?.configMapName,
    ].filter(Boolean);
    if (!mine)
      for (const volume of spec.volumes ?? [])
        for (const ref of [volume.secret?.secretName, volume.configMap?.name])
          if (ref && named.includes(ref))
            fail(`${label}: mounts ${ref}, the issuer's TLS material`);
  }
  if (!on) {
    for (const item of objects)
      if (item.kind === "TLSRoute")
        fail(`TLSRoute/${item.metadata.name} without issuer.tls`);
    for (const item of byKind("Service"))
      if (item.spec.ports.some((p) => p.name === "https"))
        fail(`Service/${item.metadata.name}: an https port without issuer.tls`);
    return failures;
  }
  const issuerServices = issuerNames.map((name) => `${RELEASE}-${name}`);
  for (const name of issuerNames) {
    const full = `${RELEASE}-${name}`;
    const deployment = byKind("Deployment").find(
      (d) => d.metadata.name === full,
    );
    const service = byKind("Service").find((s) => s.metadata.name === full);
    if (!deployment || !service) continue;
    const spec = deployment.spec.template.spec;
    const container = spec.containers[0];
    const volume = (n) => (spec.volumes ?? []).find((v) => v.name === n);
    const mount = (n) =>
      (container.volumeMounts ?? []).find((m) => m.name === n);
    if (volume("errtraq-issuer-tls")?.secret?.secretName !== tls.secretName)
      fail(`${name}: the server certificate Secret is not mounted`);
    if (!mount("errtraq-issuer-tls")?.readOnly)
      fail(`${name}: the server certificate must be mounted read-only`);
    if (tls.clientCa?.enabled) {
      const ca = volume("errtraq-issuer-client-ca");
      if (
        (ca?.secret?.secretName ?? ca?.configMap?.name) !==
        (tls.clientCa.secretName || tls.clientCa.configMapName)
      )
        fail(`${name}: the client CA is not mounted`);
      if (!mount("errtraq-issuer-client-ca")?.readOnly)
        fail(`${name}: the client CA must be mounted read-only`);
    } else if (volume("errtraq-issuer-client-ca"))
      fail(`${name}: a client CA is mounted without issuer.tls.clientCa`);
    for (const v of spec.volumes ?? [])
      if (
        volumeNames.includes(v.name) &&
        (v.secret ?? v.configMap).defaultMode !== 288
      )
        fail(`${name}: ${v.name} must be mode 0440`);
    if (spec.securityContext?.fsGroup !== values.securityContext?.runAsUser)
      fail(`${name}: the issuer pod needs an fsGroup to read the key`);
    const env = (container.env ?? []).find(
      (e) => e.name === "ERRTRAQ_ISSUER_TLS",
    );
    if (!env?.value) fail(`${name}: ERRTRAQ_ISSUER_TLS is missing`);
    else {
      const files = JSON.parse(env.value);
      for (const file of [
        files.certFile,
        files.keyFile,
        files.clientCaFile,
      ].filter(Boolean))
        if (
          !(container.volumeMounts ?? []).some((m) =>
            file.startsWith(`${m.mountPath}/`),
          )
        )
          fail(`${name}: ${file} is not under a mount`);
      if (!!files.clientCaFile !== !!tls.clientCa?.enabled)
        fail(`${name}: the client CA file and issuer.tls.clientCa disagree`);
    }
    // Probes stay on the plain health port, never on the TLS port.
    for (const probe of ["startupProbe", "livenessProbe", "readinessProbe"]) {
      const get = container[probe]?.httpGet;
      if (get?.port !== "health" || get.scheme === "HTTPS")
        fail(`${name}: ${probe} must probe the plain health port`);
    }
    if (
      service.spec.ports.length !== 1 ||
      service.spec.ports[0].name !== "https"
    )
      fail(`${name}: the Service must expose the TLS port only`);
    if (service.spec.ports[0].port !== tls.servicePort)
      fail(`${name}: the Service port is not issuer.tls.servicePort`);
    const type =
      { "load-balancer": "LoadBalancer", "node-port": "NodePort" }[
        tls.expose
      ] ?? "ClusterIP";
    if (service.spec.type !== type)
      fail(`${name}: the Service type must be ${type}`);
  }
  // No terminating route to the issuer; a TLSRoute exactly for expose tls-route.
  const issuerHost = values.exposure?.hosts?.issuer;
  for (const ingress of byKind("Ingress")) {
    for (const rule of ingress.spec.rules)
      if (rule.host === issuerHost)
        fail("an Ingress rule routes the mTLS issuer (it would terminate TLS)");
    for (const entry of ingress.spec.tls ?? [])
      if ((entry.hosts ?? []).includes(issuerHost))
        fail("the Ingress terminates TLS for the mTLS issuer's host");
  }
  for (const route of byKind("HTTPRoute"))
    if (
      (route.spec.hostnames ?? []).includes(issuerHost) ||
      route.spec.rules.some((rule) =>
        rule.backendRefs.some((ref) => issuerServices.includes(ref.name)),
      )
    )
      fail(`HTTPRoute/${route.metadata.name} routes the mTLS issuer`);
  const tlsRoutes = byKind("TLSRoute");
  if (tls.expose === "tls-route") {
    if (tlsRoutes.length !== 1)
      fail("expose tls-route needs exactly one TLSRoute");
    for (const route of tlsRoutes) {
      if (JSON.stringify(route.spec.hostnames) !== JSON.stringify([issuerHost]))
        fail("the TLSRoute must be on the issuer's host");
      const refs = route.spec.rules.flatMap((rule) => rule.backendRefs);
      if (
        refs.length !== 1 ||
        !issuerServices.includes(refs[0].name) ||
        refs[0].port !== tls.servicePort
      )
        fail("the TLSRoute must route to the issuer Service only");
      if (!(route.spec.parentRefs ?? []).length)
        fail("the TLSRoute has no parent listener");
    }
  } else if (tlsRoutes.length) fail("a TLSRoute without expose tls-route");
  return failures;
}
function merge(a, b) {
  if (Array.isArray(b) || b === null || typeof b !== "object") return b;
  const out = { ...a };
  for (const [key, value] of Object.entries(b))
    out[key] =
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      a?.[key] &&
      typeof a[key] === "object" &&
      !Array.isArray(a[key])
        ? merge(a[key], value)
        : value;
  return out;
}

let failed = 0;
const report = (ok, label, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed += 1;
};

const lint = helm(["lint", chart, ...valueArgs(fixtures[0].files)]);
report(lint.ok, "helm lint", lint.ok ? "" : lint.out + lint.err);

mkdirSync(golden, { recursive: true });
for (const fixture of fixtures) {
  const rendered = render(fixture.files);
  if (!rendered.ok) {
    report(false, `template ${fixture.name}`, rendered.err);
    continue;
  }
  const problems = assertRendered(rendered.out, fixture.files, fixture);
  report(
    problems.length === 0,
    `assertions ${fixture.name}`,
    problems.join("; "),
  );
  const file = resolve(golden, `${fixture.name}.yaml`);
  if (!goldenHelm)
    console.log(
      `skip golden ${fixture.name}: helm ${helmVersion}, the goldens are Helm ${GOLDEN_HELM_MAJOR} output`,
    );
  else if (args.has("--update") || !existsSync(file))
    writeFileSync(file, rendered.out);
  else
    report(
      readFileSync(file, "utf8") === rendered.out,
      `golden ${fixture.name}`,
      "rendered manifests differ from ci/golden (run with --update after reviewing)",
    );
}
for (const negative of negatives) {
  const rendered = render(negative.files);
  const message = rendered.err + rendered.out;
  report(
    !rendered.ok && message.includes(negative.expect),
    `rejects ${negative.name}`,
    rendered.ok
      ? "rendered, but must fail"
      : message.includes(negative.expect)
        ? ""
        : `unexpected error: ${message.slice(0, 300)}`,
  );
}

if (!args.has("--no-mutations")) {
  const mutations = JSON.parse(
    readFileSync(resolve(here, "helm-mutations.json"), "utf8"),
  );
  mkdirSync(scratch, { recursive: true });
  const temp = mkdtempSync(resolve(scratch, "helm-mutations-"));
  try {
    for (const mutation of mutations) {
      const copy = resolve(temp, mutation.name);
      cpSync(chart, copy, { recursive: true });
      const file = resolve(copy, mutation.file);
      const before = readFileSync(file, "utf8");
      if (!before.includes(mutation.find)) {
        report(
          false,
          `mutation ${mutation.name}`,
          "the text to mutate is gone; update scripts/helm-mutations.json",
        );
        continue;
      }
      writeFileSync(file, before.replace(mutation.find, mutation.replace));
      const fixture = fixtures.find(
        (item) => item.name === (mutation.fixture ?? "split"),
      );
      const rendered = render(fixture.files, copy);
      const problems = rendered.ok
        ? assertRendered(rendered.out, fixture.files, fixture)
        : [`render failed: ${rendered.err.slice(0, 120)}`];
      report(
        problems.length > 0,
        `mutation ${mutation.name} is caught`,
        problems.length ? "" : "no assertion failed",
      );
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
console.log(failed ? `${failed} check(s) failed` : "helm checks passed");
process.exit(failed ? 1 : 0);
