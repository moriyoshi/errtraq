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

export interface KubernetesGenerateOptions {
  /** `sha256:...` of the pushed image; overrides the stack's `imageDigest`. */
  imageDigest?: string;
  /** The chart version the README tells the operator to install. */
  chartVersion?: string;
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
  const config = configSchema.parse(stack.platform.config);
  const tree = valuesInputs(config, deriveDeployment(stack), {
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
    "",
  ];
}
/** What the README says about database users: per-role users where the stack names them. */
function databaseUserLines(values: Record<string, YamlValue>): string[] {
  const workloads = values.workloads as Record<
    string,
    { roles: string[]; env: Record<string, string> }
  >;
  const own = Object.entries(workloads).filter(([, w]) =>
    Object.keys(w.env).some((name) =>
      name.startsWith("ERRTRAQ_POSTGRES_SECRET_"),
    ),
  );
  if (!own.length)
    return [
      "- All roles share the database user in the connection Secret. `roleUsers` on the `postgres` store gives a role a user of its own.",
    ];
  return [
    `- The workloads ${own.map(([name]) => `\`${name}\``).join(", ")} each connect as a PostgreSQL user of their own, limited to the tables and operations that role's code uses (docs: PER_ROLE_DB_USERS.md); the other workloads share the user of the connection Secret, which owns the schema. Only the bootstrap Job holds both: it creates the users (the owner needs CREATEROLE, or create them yourself with LOGIN and no other attribute) and re-grants after every migration. A role user's password is set at creation only; rotate it with \`ALTER ROLE\`, then the Secret.`,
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
    `helm upgrade --install ${release} oci://<registry>/errtraq --version ${chart} \\`,
    `  --namespace <namespace> -f values.generated.yaml \\`,
    '  --set networkPolicy.ingressFrom[0].namespaceSelector.matchLabels."kubernetes\\.io/metadata\\.name"=<ingress controller namespace> \\',
    "  --wait --timeout 10m",
    "```",
    "",
    "Upgrade with the same command (the bootstrap hook Job runs `pre-upgrade`, so migrations finish before the pods roll).",
    `Roll back with \`helm rollback ${release} <revision>\`. A migration that breaks the previous version must be released with \`strategy: Recreate\`.`,
    "",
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
