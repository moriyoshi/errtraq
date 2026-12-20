import {
  deriveDeployment,
  type InfraValue,
  type ResolvedStack,
  resolveStack,
} from "@moriyoshi/errtraq-core";
import {
  configSchema,
  hostedCronJobs,
  IMAGE_DIGEST,
  type RequiredSecret,
  valuesInputs,
} from "./stack.js";
import { toYaml, type YamlValue } from "./yaml.js";

/** Where the release workflow publishes the chart, at the version of the packages. */
export const CHART_REFERENCE = "oci://ghcr.io/moriyoshi/charts/errtraq";
export interface KubernetesGenerateOptions {
  /** `sha256:...` of the pushed image; overrides the stack's `imageDigest`. */
  imageDigest?: string;
  /** `sha256:...` of the archive image; overrides the stack's `archiveImageDigest`. */
  archiveImageDigest?: string;
  /** The chart version the README tells the operator to install (the CLI passes its own). */
  chartVersion?: string;
  /**
   * The unrendered shell of the build the image was made from (`<build>/ui/site/index.html`),
   * rendered here into the API workload's ERRTRAQ_UI_SHELL. `errtraq infra generate` requires it
   * when the stack has `ui`; without it the API workload has no shell and refuses to start.
   */
  uiShellTemplate?: string;
}
export interface KubernetesGenerated {
  values: Record<string, YamlValue>;
  secrets: RequiredSecret[];
  files: Record<string, string>;
}
export const VALUES_FILE = "values.generated.yaml";
export const README_FILE = "README.md";

/** The values tree for a resolved Kubernetes stack: plain data, no secret value, no reference. */
export function kubernetesValues(
  input: ResolvedStack,
  options: KubernetesGenerateOptions = {},
): { values: Record<string, YamlValue>; secrets: RequiredSecret[] } {
  const stack = resolveStack(input);
  if (stack.platform.manifest.id !== "kubernetes")
    throw new Error("Not a Kubernetes stack");
  if (
    options.imageDigest !== undefined &&
    !IMAGE_DIGEST.test(options.imageDigest)
  )
    throw new Error("The image digest must look like sha256:<64 hex digits>");
  if (
    options.archiveImageDigest !== undefined &&
    !IMAGE_DIGEST.test(options.archiveImageDigest)
  )
    throw new Error(
      "The archive image digest must look like sha256:<64 hex digits>",
    );
  const config = configSchema.parse(stack.platform.config);
  const tree = valuesInputs(config, deriveDeployment(stack), {
    ...(options.uiShellTemplate === undefined
      ? {}
      : { uiShellTemplate: options.uiShellTemplate }),
    name: stack.name,
    variables: stack.variables,
    subjectIndex: stack.subjectIndex,
    archive: stack.archive,
    alerts: stack.alerts,
  }) as Record<string, InfraValue>;
  const image = tree.image as { repository: string; digest: string };
  tree.image = {
    repository: image.repository,
    digest: options.imageDigest ?? image.digest,
  };
  if (tree.archiveImage) {
    const archiveImage = tree.archiveImage as {
      repository: string;
      digest: string;
    };
    tree.archiveImage = {
      repository: archiveImage.repository,
      digest: options.archiveImageDigest ?? archiveImage.digest,
    };
  }
  const secrets = (
    (tree.secrets as { required: InfraValue[] })
      .required as unknown as RequiredSecret[]
  ).map((item) => ({ ...item }));
  return {
    values: JSON.parse(JSON.stringify(tree)) as Record<string, YamlValue>,
    secrets,
  };
}

const row = (cells: string[]) => `| ${cells.join(" | ")} |`;

/** The README section of a stack with the `issuer` role: custody, identity, exposure and egress. */
function issuerSection(
  stack: ResolvedStack,
  values: Record<string, YamlValue>,
  secrets: RequiredSecret[],
): string[] {
  const workloads = values.workloads as Record<string, { roles: string[] }>;
  const name = Object.keys(workloads).find((id) =>
    workloads[id]?.roles.includes("issuer"),
  );
  if (name === undefined) return [];
  const release = stack.name;
  const host = (values.exposure as { hosts?: { issuer?: string } } | undefined)
    ?.hosts?.issuer;
  const signer = stack.signer?.manifest.id;
  const own = secrets.filter((item) => item.workloads.join() === name);
  const config = stack.platform.config as {
    tokenIssuer?: { clients?: { auth?: { method?: string } }[] };
  };
  const awsIam = config.tokenIssuer?.clients?.some(
    (client) => client.auth?.method === "aws-iam",
  );
  const custody =
    signer === "signer-aws-kms"
      ? [
          `- The signer is an existing AWS KMS key (\`ECC_NIST_P256\`, signing). Grant \`kms:Sign\` and \`kms:GetPublicKey\` on that one key to the identity of the ServiceAccount \`${release}-${name}\` and to nothing else: an IAM role for service accounts (set \`issuer.serviceAccount.annotations."eks.amazonaws.com/role-arn"\`) or an EKS Pod Identity association. The pod needs no static key. Put the key's ARN in the Secret key \`ERRTRAQ_SIGNER_KEY_ID\` (listed above): it is no secret, but there only the issuer pod holds it.`,
          "- The API's `jwks` (the stack's `issuers` entry) is the key's public set: `errtraq keys public --signer aws-kms:<key ARN>`. The issuer exits at start-up when its key is not listed.",
        ]
      : signer === "signer-gcp-kms"
        ? [
            `- The signer is an existing Cloud KMS key version (\`EC_SIGN_P256_SHA256\`). Grant \`roles/cloudkms.signerVerifier\` on that one key to the identity of the ServiceAccount \`${release}-${name}\` through GKE Workload Identity (set \`issuer.serviceAccount.annotations."iam.gke.io/gcp-service-account"\`) and to nothing else. Put the key version's resource name in the Secret key \`ERRTRAQ_SIGNER_KEY_VERSION\` (listed above): it is no secret, but there only the issuer pod holds it.`,
            "- The API's `jwks` (the stack's `issuers` entry) is the key's public set: `errtraq keys public --signer gcp-kms:<key version name>`. The issuer exits at start-up when its key is not listed.",
          ]
        : [
            `- The signer is the ES256 private JWK in the Secret key${own.length === 1 ? ` \`${own[0]?.name}\`` : "s above"} (\`errtraq keys generate\`), delivered to the \`${name}\` pod only. This is the weakest custody: the issuing process can read the key. Prefer a cloud KMS key where the cluster has a workload identity.`,
            "- The API's `jwks` (the stack's `issuers` entry) is that key's public set: `errtraq keys public --key <private.jwk>`. The issuer exits at start-up when its key is not listed.",
          ];
  return [
    "## Token issuer",
    "",
    `- The \`${name}\` workload is the token issuer: its own Deployment, Service${host ? ` and host (\`${host}\`, never shared with the ingest or API host: it is the audience of client assertions)` : ""}. It receives \`ERRTRAQ_ISSUER_CONFIG\` and its signer, and no store, queue, blob or KV setting or Secret.`,
    ...custody,
    "- No pod mounts a ServiceAccount token. `issuer.serviceAccount.automountToken` opts the issuer in, for an identity setup that reads the default token; EKS and GKE inject what they need themselves.",
    `- With \`networkPolicy.egress.enabled\` the issuer gets DNS only, never \`networkPolicy.egress.to\`.${signer === "signer-aws-kms" || signer === "signer-gcp-kms" || awsIam ? ` It also needs ${[signer === "signer-aws-kms" ? "the KMS endpoint" : signer === "signer-gcp-kms" ? "the Cloud KMS endpoint and the metadata server" : "", awsIam ? "the STS endpoints named in `tokenIssuer.awsIam.stsRegions`" : ""].filter(Boolean).join(" and ")}: list the addresses in \`networkPolicy.issuerEgress.to\`. A NetworkPolicy cannot name a host, only addresses, so keep egress off for the issuer or allow the endpoints of your VPC.` : ""}`,
    ...issuerTlsLines(values, name),
    "",
  ];
}
/** The README lines of an issuer that terminates TLS in its pod (mTLS clients, design section 4.4.1). */
function issuerTlsLines(
  values: Record<string, YamlValue>,
  name: string,
): string[] {
  const tls = (
    values.issuer as
      | {
          tls?: { clientCa?: { enabled?: boolean }; expose?: string };
        }
      | undefined
  )?.tls;
  if (!tls) return [];
  const expose = tls.expose ?? "";
  return [
    "",
    "### mTLS: the issuer terminates TLS itself",
    "",
    `- The \`${name}\` pod serves HTTPS and verifies client certificates itself; nothing in front of it may terminate TLS, and a certificate header forwarded by a proxy is never trusted. Create a \`kubernetes.io/tls\` Secret (\`tls.crt\`, \`tls.key\`) for the issuer's host and set \`issuer.tls.secretName\`. It is mounted into the issuer pod only. The probe port stays plain HTTP.`,
    ...(tls.clientCa?.enabled
      ? [
          "- Put the CA the client certificates chain to in a ConfigMap (or a Secret) and name it in `issuer.tls.clientCa.configMapName` (or `.secretName`, with `.key`, default `ca.crt`). Only that CA is trusted, never the system roots.",
        ]
      : []),
    expose === "tls-route"
      ? "- Exposure: a Gateway API `TLSRoute` (`issuer.tls.parentRefs`, default `exposure.parentRefs`) on the issuer host. Its listener must be protocol `TLS` with mode `Passthrough`; an HTTPS listener would terminate TLS and drop the client certificate. `issuer.tls.tlsRouteApiVersion` follows the Gateway API version your cluster serves."
      : expose === "load-balancer"
        ? "- Exposure: a `LoadBalancer` Service on port 443 (`issuer.tls.service.annotations`, `issuer.tls.service.loadBalancerSourceRanges`); point the issuer host at it. It is left out of the Ingress, which would terminate TLS. List the load balancer's sources in `networkPolicy.ingressFrom`."
        : expose === "node-port"
          ? "- Exposure: a `NodePort` Service (`issuer.tls.service.nodePort`); point the issuer host at your nodes or a TCP load balancer. It is left out of the Ingress, which would terminate TLS."
          : "- Exposure: none generated. Expose the issuer Service (port 443) yourself with something that passes TLS through (a TCP load balancer or a Gateway `TLSRoute`).",
    "- Rotation: replace the Secret (and the CA); the issuer re-reads the files every minute and serves the new certificate to new connections. A Secret mounted as a volume is updated by the kubelet within about a minute. Roll the pods (`kubectl rollout restart`) to force it.",
  ];
}
/** The README section of a stack with the archive tier: image, identity, egress and what is not supported (K-D6). */
function archiveSection(
  stack: ResolvedStack,
  values: Record<string, YamlValue>,
): string[] {
  const workloads = values.workloads as Record<
    string,
    { roles: string[]; workloadIdentity?: boolean }
  >;
  const archive = Object.keys(workloads).find((id) =>
    workloads[id]?.roles.includes("archive"),
  );
  if (archive === undefined) return [];
  const release = stack.name;
  const api = Object.keys(workloads).find(
    (id) => workloads[id]?.workloadIdentity && id !== archive,
  );
  const image = values.archiveImage as { digest: string };
  const jobs = hostedCronJobs(stack).filter((job) => job.role === "archive");
  return [
    "## Archive (workload identity only, K-D6)",
    "",
    `- The \`${archive}\` workload runs the archive worker (it pulls the \`archive.project\` queue) and the CronJobs ${jobs.map((job) => `\`${job.name}\``).join(", ")}${api ? `; the \`${api}\` workload reads the archive for federated queries` : ""}. Both run from the archive image (\`archiveImage\`: the base image plus DuckDB and its baked extensions): build it with \`docker build -f Dockerfile.archive\` from the build directory, push it, and pass its digest as \`--archive-image-digest\`.${image.digest ? "" : " This output has **no archive image digest**: the chart refuses to render until `archiveImage.digest` is set."}`,
    `- **No static credential reaches the archive pod.** It has no access key, no HMAC key and no catalog client secret: the Secret keys above that it holds are its database user and the queue credential only. Its object store and catalog access is the cluster's workload identity, which you give it in the values (the stack file holds no account id):`,
    "",
    "```yaml",
    "workloadIdentity:",
    `  ${archive}:`,
    "    mode: irsa                 # irsa | pod-identity | web-identity",
    "    roleArn: arn:aws:iam::<account>:role/<archive role>",
    "    region: <aws region of the catalog and the bucket>",
    ...(api
      ? [
          `  ${api}:                      # read only role`,
          "    mode: irsa",
          "    roleArn: arn:aws:iam::<account>:role/<read role>",
          "    region: <aws region>",
        ]
      : []),
    "```",
    "",
    `  - \`irsa\` (EKS): the role goes on the ServiceAccount \`${release}-${archive}\` as \`eks.amazonaws.com/role-arn\`; the cluster's pod identity webhook injects the token. \`pod-identity\` (EKS): create the Pod Identity association for that ServiceAccount; the agent address \`169.254.170.23\` must be reachable. \`web-identity\` (any cluster whose service account issuer is an IAM OIDC identity provider, GKE and k3s included): the chart projects an audience-bound token (\`sts.amazonaws.com\`) into the pod only, and the engine exchanges it with STS.`,
    "  - The role needs, on the table bucket or the Lakekeeper warehouse bucket, what the archive role does: read, write and delete. The API's role is read only.",
    '- Supported: Amazon S3 Tables (SigV4 with the identity) and an Iceberg REST catalog without client authentication (Lakekeeper) over an AWS S3 bucket, both reached with the pod\'s AWS credentials. Refused at validation, naming K-D6: a catalog bearer token or OAuth2 client secret, `engine.s3` secrets, an S3 endpoint outside AWS, and GCS (the engine speaks the S3 API, which GCS accepts only with HMAC keys). The blob bucket is read through the same identity by the archive role, so it must be on AWS S3 too, and the blob selection must withhold its key pair from the archive role (`withholdKeysFrom: ["archive"]`).',
    "- With `networkPolicy.egress.enabled`, list the addresses of the object store, the catalog and the STS endpoint (or the Pod Identity agent and your VPC endpoints) in `networkPolicy.archiveEgress.to`: it applies to the workloads that have an identity only, on top of `networkPolicy.egress.to`. A NetworkPolicy matches addresses, never host names.",
    "- The default ServiceAccount token is not mounted in any archive pod; the only token is the audience-bound one of `web-identity`.",
    "- Use `mode: per-topic` on the NATS queue: the archive workload pulls its own queue and the consumer never sees its messages.",
    "",
  ];
}
/** The README section of a stack with the `release` role (R2b): origin, credentials, ingress limits. */
function releaseSection(values: Record<string, YamlValue>): string[] {
  const workloads = values.workloads as Record<string, { roles: string[] }>;
  const name = Object.keys(workloads).find((id) =>
    workloads[id]?.roles.includes("release"),
  );
  if (name === undefined) return [];
  const host = (values.exposure as { hosts?: { release?: string } } | undefined)
    ?.hosts?.release;
  return [
    "## Release uploads (sentry-cli)",
    "",
    `- The \`${name}\` workload serves the release surface (releases, source maps and debug files uploaded by \`sentry-cli\`) and \`/api/0/auth/\`, and nothing else, on an origin of its own${host ? ` (\`${host}\`)` : ""}: sentry-cli refuses a base URL with a path, so set \`SENTRY_URL\` to that origin. It authenticates with the same sign-in settings as the API (a Bearer token with \`release:write\` or \`event:write\`).`,
    "- The API workload answers a write to the release surface with a 403 naming that origin (reads keep working, so the UI still lists releases). It receives the origin as `ERRTRAQ_RELEASE_URL` when the stack gives `exposure.releaseHost` or `releaseUrl`.",
    "- **The object store credential is not split on Kubernetes.** The blob selection's key pair (or identity) goes to every workload that reads or writes blobs, the API included, and the store's own policy decides what it may do. The API's refusal above is what keeps bundle writes on this workload; do not rely on it as a credential boundary. Per-role database users are enforced (the release workload has a user of its own).",
    "- The upload request bodies are up to about 3.1 MiB: raise the ingress controller's body limit for the release host (for nginx, `exposure.hostAnnotations.release.\"nginx.ingress.kubernetes.io/proxy-body-size\": 4m`, an annotation of the release host's Ingress alone), and its timeouts if assembling a 32 MiB bundle runs long. The workload gets 1 GiB of memory and a 150 second shutdown drain by default (`settings.release`).",
    "",
  ];
}
/** What the README says about database users: per-role users where the stack names them. */
function databaseUserLines(values: Record<string, YamlValue>): string[] {
  const workloads = values.workloads as Record<
    string,
    { roles: string[]; env: Record<string, string> }
  >;
  const prefixes = {
    ERRTRAQ_POSTGRES_SECRET_: "PostgreSQL",
    ERRTRAQ_MYSQL_SECRET_: "MySQL",
  } as const;
  const own = Object.entries(workloads).filter(([, w]) =>
    Object.keys(w.env).some((name) =>
      Object.keys(prefixes).some((prefix) => name.startsWith(prefix)),
    ),
  );
  const engine = own.some(([, w]) =>
    Object.keys(w.env).some((name) => name.startsWith("ERRTRAQ_MYSQL_SECRET_")),
  )
    ? "MySQL"
    : "PostgreSQL";
  if (!own.length)
    return [
      "- All roles share the database user in the connection Secret. `roleUsers` on the `postgres` store gives a role a user of its own.",
    ];
  if (engine === "MySQL")
    return [
      `- The workloads ${own.map(([name]) => `\`${name}\``).join(", ")} each connect as a MySQL user of their own, limited to the tables and operations that role's code uses (docs: .agents-docs/LTM/PER_ROLE_DB_USERS.md); the other workloads share the user of the connection Secret, which owns the schema. Only the bootstrap Job holds both: it creates the users (the owner needs the global CREATE USER privilege and the grant option on the database, or create them yourself with no privileges) and re-grants after every migration. A role user's password is set at creation only; rotate it with \`ALTER USER\`, then the Secret.`,
    ];
  return [
    `- The workloads ${own.map(([name]) => `\`${name}\``).join(", ")} each connect as a PostgreSQL user of their own, limited to the tables and operations that role's code uses (docs: .agents-docs/LTM/PER_ROLE_DB_USERS.md); the other workloads share the user of the connection Secret, which owns the schema. Only the bootstrap Job holds both: it creates the users (the owner needs CREATEROLE, or create them yourself with LOGIN and no other attribute) and re-grants after every migration. A role user's password is set at creation only; rotate it with \`ALTER ROLE\`, then the Secret.`,
  ];
}
/** Where the bootstrap Job puts the DSN, and how to read it (the Job never logs the value). */
function dsnSection(values: Record<string, YamlValue>): string[] {
  const bootstrap = values.bootstrap as
    | { enabled?: boolean; env?: Record<string, string> }
    | undefined;
  if (!bootstrap?.enabled) return [];
  const org = bootstrap.env?.ERRTRAQ_BOOTSTRAP_ORG_SLUG ?? "default";
  const project = bootstrap.env?.ERRTRAQ_BOOTSTRAP_PROJECT_SLUG ?? "default";
  return [
    "## The DSN",
    "",
    `The bootstrap Job creates the organization \`${org}\`, the project \`${project}\` and its DSN key, and stores the DSN in the store's KV; its log line \`Bootstrap DSN stored\` names the location, never the value. Read the DSN through the API with a token that has \`event:read\` (\`errtraq token mint\`): \`GET /api/0/projects/${org}/${project}/keys/\`, field \`dsn.public\`.`,
    "",
  ];
}
/** The README section of a stack that trusts unsigned identity headers: the secret and the proxy peers. */
function unsignedProxySection(
  values: Record<string, YamlValue>,
  secrets: RequiredSecret[],
): string[] {
  if (
    !(values.networkPolicy as { trustedProxy?: boolean } | undefined)
      ?.trustedProxy
  )
    return [];
  const key = secrets.find((item) =>
    item.purpose.startsWith("proxyAuth.secret"),
  );
  return [
    "## Unsigned identity headers",
    "",
    `The stack trusts plain identity headers (\`proxyAuth\` kind \`unsigned\`). Anyone who can reach ${
      key ? key.workloads.map((name) => `\`${name}\``).join(", ") : "the API"
    } directly can forge them, so two things bind the release:`,
    "",
    `- The shared secret${key ? ` is the Secret key \`${key.name}\`` : ""} and reaches only the workloads that verify it. Configure the proxy to send it in the secret header on every request, and rotate it by updating the Secret and restarting the pods.`,
    "- `networkPolicy.trustedProxy` is set: the chart refuses to render unless `networkPolicy.enabled` is true and every `networkPolicy.ingressFrom` entry selects the proxy pods with a non-empty `podSelector` (alone, or with a `namespaceSelector`). A namespace alone, an `ipBlock` or an empty selector is refused, because the policy then admits more than the proxy. The entries apply to every HTTP workload of the release, so list the proxy for the API and whatever fronts ingest and the other roles.",
    '- Replace the `--set networkPolicy.ingressFrom[0].namespaceSelector...` flag of the install command with the proxy\'s selector, for example `networkPolicy.ingressFrom[0].podSelector.matchLabels."app\\.kubernetes\\.io/name"=oauth2-proxy`.',
    "",
  ];
}
function readme(
  stack: ResolvedStack,
  values: Record<string, YamlValue>,
  secrets: RequiredSecret[],
  options: KubernetesGenerateOptions,
): string {
  const image = values.image as { digest: string };
  const jobs = hostedCronJobs(stack);
  const release = stack.name;
  const secretName = `${stack.name}-secrets`;
  const chart = options.chartVersion ?? "<chart version>";
  return [
    `# ${stack.name}: Kubernetes release`,
    "",
    "Generated by `errtraq infra generate`. It holds no secret value, and neither does `values.generated.yaml`.",
    "",
    "## Install",
    "",
    "1. Build and push the image (`errtraq build`, then `docker buildx build --platform linux/amd64,linux/arm64 --push`), and pass its digest when generating, or set `image.digest` yourself.",
    image.digest
      ? `   Digest used for this output: \`${image.digest}\`.`
      : "   This output has **no image digest**: the chart refuses to render until `image.digest` is set.",
    "2. Create the Secret(s) in the namespace (see the table below).",
    "3. Install:",
    "",
    "```sh",
    `helm upgrade --install ${release} ${CHART_REFERENCE} --version ${chart} \\`,
    `  --namespace <namespace> -f values.generated.yaml \\`,
    '  --set networkPolicy.ingressFrom[0].namespaceSelector.matchLabels."kubernetes\\.io/metadata\\.name"=<ingress controller namespace> \\',
    "  --wait --timeout 10m",
    "```",
    "",
    "Upgrade with the same command (the bootstrap hook Job runs `pre-upgrade`, so migrations finish before the pods roll).",
    `Roll back with \`helm rollback ${release} <revision>\`. A migration that breaks the previous version must be released with \`strategy: Recreate\`.`,
    "",
    ...dsnSection(values),
    "## Secrets the operator must create",
    "",
    `By default each key is read from the Secret \`${secretName}\`; override per key with \`secrets.refs.<NAME>.secretName\` and \`.key\`. Only the listed workloads receive a key.`,
    "",
    secrets.length
      ? [
          row(["Key", "Purpose", "Workloads"]),
          row(["---", "---", "---"]),
          ...secrets.map((item) =>
            row([`\`${item.name}\``, item.purpose, item.workloads.join(", ")]),
          ),
        ].join("\n")
      : "None: the selected adapters need no secret.",
    "",
    "```sh",
    `kubectl create secret generic ${secretName} --namespace <namespace> \\`,
    ...secrets.map((item) => `  --from-literal=${item.name}=<value> \\`),
    "  --dry-run=client -o yaml | kubectl apply -f -",
    "```",
    "",
    "Pods do not see a changed Secret until they restart (`kubectl rollout restart deployment -l app.kubernetes.io/instance=" +
      release +
      "`).",
    "",
    "## Scheduled jobs",
    "",
    jobs.length
      ? jobs
          .map((job) => `- \`${job.name}\`: \`${job.schedule}\` (UTC)`)
          .join("\n")
      : "None.",
    "",
    ...issuerSection(stack, values, secrets),
    ...archiveSection(stack, values),
    ...releaseSection(values),
    ...unsignedProxySection(values, secrets),
    "## What the platform does and does not enforce",
    "",
    "- Authorization is by binding presence: a workload receives exactly the environment entries and Secret keys its roles need, and has the whole resource behind each. No per-resource policy is written.",
    "- Every workload has its own ServiceAccount with no token mounted and no RBAC.",
    ...databaseUserLines(values),
    "- The NetworkPolicy needs a CNI that enforces it. `networkPolicy.ingressFrom` is required while it is enabled.",
    "- Use a queue with one physical queue per topic (`per-topic` mode) when the notifier role is present: each workload pulls only the queues it owns.",
    "- Subcharts for Postgres, Valkey and NATS exist for quick starts only. They are off by default and are not for production.",
    "",
  ].join("\n");
}

/** Everything `errtraq infra generate` writes for a Kubernetes stack, keyed by relative path. */
export function generateKubernetes(
  input: ResolvedStack,
  options: KubernetesGenerateOptions = {},
): KubernetesGenerated {
  const stack = resolveStack(input);
  const { values, secrets } = kubernetesValues(stack, options);
  const header =
    "# Generated by errtraq infra generate. Contains no secret values; do not edit.\n";
  return {
    values,
    secrets,
    files: {
      [VALUES_FILE]: `${header}${toYaml(values)}`,
      [README_FILE]: readme(stack, values, secrets, options),
    },
  };
}
