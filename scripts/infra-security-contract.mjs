import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Terraform does not expose lifecycle meta-arguments in resource outputs. The production guard
 * must refuse destruction and depend on the metadata item (so a `-target` destroy of the item
 * includes it), and the one metadata item must ignore later item changes.
 */
export function dynamoMetadataProtection(directory) {
  const text = readFileSync(resolve(directory, "main.tf"), "utf8");
  const block = (type, name) =>
    text.match(
      new RegExp(`resource "${type}" "${name}" \\{([\\s\\S]*?)\\n\\}`),
    )?.[1];
  const guard = block("terraform_data", "production_guard");
  const item = block("aws_dynamodb_table_item", "store_metadata");
  return (
    !!guard &&
    !!item &&
    /count\s*=\s*var\.purpose == "store" && var\.protection == "production" \? 1 : 0/.test(
      guard,
    ) &&
    /depends_on\s*=\s*\[aws_dynamodb_table_item\.store_metadata\]/.test(
      guard,
    ) &&
    /lifecycle\s*\{[^}]*prevent_destroy\s*=\s*true/.test(guard) &&
    /lifecycle\s*\{[^}]*ignore_changes\s*=\s*\[item\]/.test(item)
  );
}

/**
 * Cloudflare stateful modules (D1, R2, R2 Data Catalog) hold one resource per protection mode,
 * because `prevent_destroy` must be a literal: every `production` resource must carry
 * `prevent_destroy = true` and no `disposable` one may. Returns the violations in `main.tf`.
 */
export function cloudflareProtection(directory) {
  const text = readFileSync(resolve(directory, "main.tf"), "utf8");
  const violations = [];
  let production = 0;
  for (const match of text.matchAll(
    /resource "(cloudflare_\w+)" "(production|disposable)" \{([\s\S]*?)\n\}/g,
  )) {
    const protectedResource =
      /lifecycle\s*\{[^}]*prevent_destroy\s*=\s*true/.test(match[3]);
    if (match[2] === "production") {
      production += 1;
      if (!protectedResource)
        violations.push(`${match[1]}.production lacks prevent_destroy = true`);
    } else if (protectedResource)
      violations.push(`${match[1]}.disposable must permit teardown`);
  }
  if (!production) violations.push("no production resource found");
  return violations;
}

/**
 * Source-level rules for the Google modules (GCP_PLAN 5.2): no primitive or administrative roles, no
 * wildcard permissions in custom roles, no `allUsers` member, and `invoker_iam_disabled` only from the public flag.
 * Returns the violations found in the `.tf` files of one module directory (empty when clean).
 */
export function googleRoleContract(directory) {
  const violations = [];
  for (const file of readdirSync(directory).filter((f) => f.endsWith(".tf"))) {
    const text = readFileSync(resolve(directory, file), "utf8");
    for (const match of text.matchAll(/"(roles\/[A-Za-z0-9_.]+)"/g)) {
      const role = match[1];
      if (
        /^roles\/(owner|editor|viewer)$/.test(role) ||
        /\.(admin|owner|editor)$/.test(role) ||
        /^roles\/(iam\.serviceAccountUser|iam\.serviceAccountAdmin|resourcemanager\.)/.test(
          role,
        ) ||
        // Pub/Sub, Secret Manager and Cloud SQL have narrower roles for every use here.
        /^roles\/(pubsub\.editor|cloudsql\.editor|storage\.objectAdmin|datastore\.owner)$/.test(
          role,
        )
      )
        violations.push(`${file}: broad role ${role}`);
    }
    for (const match of text.matchAll(/permissions\s*=\s*(\[[^\]]*\]|[^\n]*)/g))
      if (/\*/.test(match[1]) && !/each\.value|var\./.test(match[1]))
        violations.push(`${file}: wildcard permission ${match[1]}`);
    if (/allAuthenticatedUsers/.test(text))
      violations.push(`${file}: allAuthenticatedUsers member`);
    if (/"allUsers"/.test(text))
      violations.push(
        `${file}: allUsers member (public services use invoker_iam_disabled)`,
      );
    for (const match of text.matchAll(/invoker_iam_disabled\s*=\s*([^\n]*)/g))
      if (match[1].trim() !== "each.value.public")
        violations.push(
          `${file}: invoker_iam_disabled not tied to the public flag (${match[1].trim()})`,
        );
    // Cloud KMS grants are on one crypto key (the token issuer's signing key) and nothing wider: no key ring,
    // project or location binding, whose members could use every key in it.
    for (const match of text.matchAll(/resource "(google_kms_\w+_iam_\w+)"/g))
      if (match[1] !== "google_kms_crypto_key_iam_member")
        violations.push(
          `${file}: KMS grant on ${match[1]} (use a crypto key binding)`,
        );
    for (const match of text.matchAll(
      /resource "google_kms_crypto_key_iam_member"[\s\S]*?\n\}/g,
    ))
      if (
        !/crypto_key_id\s*=\s*each\.value\.resource\b/.test(match[0]) ||
        !/local\.key_bindings/.test(match[0]) ||
        !/member\s*=\s*"serviceAccount:\$\{google_service_account\.function\[each\.value\.function\]\.email\}"/.test(
          match[0],
        )
      )
        violations.push(
          `${file}: KMS key grant not limited to the binding's key and its own function's service account`,
        );
    // IAP is enabled only on the service the iap variable selects (the API), and the accessor
    // role goes only to the members of that variable.
    for (const match of text.matchAll(/iap_enabled\s*=\s*([^\n]*)/g))
      if (
        !/^contains\(keys\(local\.iap_services\), each\.key\) \? true : null$/.test(
          match[1].trim(),
        )
      )
        violations.push(
          `${file}: iap_enabled not tied to the iap service selection (${match[1].trim()})`,
        );
    for (const match of text.matchAll(
      /resource "google_iap_web_cloud_run_service_iam_member"[\s\S]*?\n\}/g,
    ))
      if (
        !/role\s*=\s*"roles\/iap\.httpsResourceAccessor"/.test(match[0]) ||
        !/var\.iap\.members/.test(match[0])
      )
        violations.push(
          `${file}: IAP accessor grant not limited to var.iap.members`,
        );
  }
  return violations;
}

/**
 * Source-level rules for the web UI static site: the bucket blocks public access, only the
 * distribution may read it (origin access control, a bucket policy tied to its ARN), the API
 * origin does not use origin access control (it would replace the Bearer token), nothing is served
 * over plain HTTP, and there are no distribution-wide custom error responses (they would rewrite
 * the API's 403 and 404 JSON into index.html). Returns the violations in `main.tf` (empty when clean).
 */
export function staticSiteContract(directory) {
  const text = readFileSync(resolve(directory, "main.tf"), "utf8");
  const violations = [];
  const block = text.match(
    /resource "aws_s3_bucket_public_access_block" "site" \{([\s\S]*?)\n\}/,
  )?.[1];
  for (const setting of [
    "block_public_acls",
    "block_public_policy",
    "ignore_public_acls",
    "restrict_public_buckets",
  ])
    if (!block || !new RegExp(`${setting}\\s*=\\s*true`).test(block))
      violations.push(`bucket does not set ${setting} = true`);
  if (/custom_error_response/.test(text))
    violations.push("custom_error_response rewrites the API's error JSON");
  const controls = [
    ...text.matchAll(
      /resource "aws_cloudfront_origin_access_control" "[^"]+" \{([\s\S]*?)\n\}/g,
    ),
  ];
  if (controls.length !== 1)
    violations.push("exactly one origin access control is expected");
  for (const control of controls)
    if (!/signing_behavior\s*=\s*"always"/.test(control[1] ?? ""))
      violations.push("origin access control must always sign");
  const api = text.match(
    /origin \{\s*origin_id\s*=\s*"api"([\s\S]*?)\n {2}\}/,
  )?.[1];
  if (!api) violations.push("API origin not found");
  else if (/origin_access_control_id/.test(api))
    violations.push("API origin must not use origin access control");
  if (/viewer_protocol_policy\s*=\s*"allow-all"/.test(text))
    violations.push("viewer_protocol_policy allow-all");
  if (
    /acm_certificate_arn/.test(text) &&
    !/minimum_protocol_version\s*=\s*var\.certificate_arn == null \? null : "TLSv1\.2/.test(
      text,
    )
  )
    violations.push(
      "a custom certificate needs minimum_protocol_version TLSv1.2 or newer",
    );
  const policy = text.match(
    /resource "aws_s3_bucket_policy" "site" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!policy) violations.push("bucket policy not found");
  else {
    const allows = policy.match(/Effect\s*=\s*"Allow"/g)?.length ?? 0;
    const scoped =
      policy.match(
        /Principal\s*=\s*\{ Service = "cloudfront\.amazonaws\.com" \}[\s\S]*?"AWS:SourceArn"\s*=\s*aws_cloudfront_distribution\.site\.arn/g,
      )?.length ?? 0;
    if (allows === 0 || allows !== scoped)
      violations.push(
        "every Allow must name the CloudFront principal and this distribution",
      );
    for (const action of policy.matchAll(
      /Action\s*=\s*(?:"([^"]+)"|\[([^\]]*)\])/g,
    ))
      if (
        /\*/.test(action[1] ?? action[2] ?? "") &&
        !/Deny/.test(
          policy
            .slice(0, action.index ?? 0)
            .split("Effect")
            .pop() ?? "",
        )
      )
        violations.push(`wildcard action ${action[1] ?? action[2]}`);
  }
  return violations;
}

/**
 * Source-level rules for the per-role cache users (KV slice 6) shared by the ElastiCache and
 * MemoryDB modules: each capability maps to its own commands (`read` is GET alone, `delete` is DEL
 * alone, `write` never DEL), no command category and no administrative command appears, the role
 * access string starts from `-@all`, is limited to the key prefix and is built from the role's own
 * capabilities only, the role user authenticates by IAM, and each role connect policy allows only
 * the connect action on the cluster and that role's user (never the shared user or a wildcard).
 * Returns the violations in `main.tf`.
 */
function roleUsersContract(text, resource, action) {
  const violations = [];
  const commands =
    text.match(/role_commands = \{([\s\S]*?)\n {2}\}/)?.[1] ?? "";
  const list = (name) =>
    commands
      .match(new RegExp(`\\b${name}\\s*=\\s*\\[([^\\]]*)\\]`))?.[1]
      ?.split(",")
      .map((item) => item.trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
  const same = (actual, expected) =>
    actual?.length === expected.length &&
    expected.every((item) => actual.includes(item));
  if (!same(list("read"), ["+get"]))
    violations.push("a read role user may run GET alone");
  if (!same(list("delete"), ["+del"]))
    violations.push("a delete role user may run DEL alone");
  const write = list("write");
  if (
    !write ||
    write.some(
      (item) =>
        !["+get", "+set", "+eval", "+incrby", "+pexpire"].includes(item),
    )
  )
    violations.push(
      "a write role user may run only GET, SET, EVAL, INCRBY and PEXPIRE",
    );
  if (/\+@|\+flushall|\+config|\+acl|\+keys|\+scan/i.test(commands))
    violations.push(
      "role commands must not include a category or admin command",
    );
  const access =
    text.match(/role_access_strings = \{([\s\S]*?)\n {2}\}/)?.[1] ?? "";
  // MemoryDB stores access strings with `resetchannels` after the key pattern (80f75de); the token
  // only takes access away (it clears every pub/sub channel pattern), so it may appear there.
  if (
    !/"on \$\{local\.key_pattern\} (?:resetchannels )?-@all \$\{join\(" ", distinct\(flatten\(\[for capability in capabilities : local\.role_commands\[capability\]\]\)\)\)\} \$\{local\.role_housekeeping\}"/.test(
      access,
    )
  )
    violations.push(
      "a role access string must be -@all, the key prefix and the role's own capabilities' commands",
    );
  const housekeeping =
    text.match(/role_housekeeping\s*=\s*"([^"]*)"/)?.[1] ?? "";
  if (
    !housekeeping ||
    housekeeping
      .split(" ")
      .some(
        (item) =>
          ![
            "+ping",
            "+hello",
            "+cluster|slots",
            "+cluster|shards",
            "+client|setinfo",
          ].includes(item),
      )
  )
    violations.push("role housekeeping must be connection commands only");
  const role = text.match(
    new RegExp(`resource "${resource}" "role" \\{([\\s\\S]*?)\\n\\}`),
  )?.[1];
  if (!role) violations.push("role user resource not found");
  else {
    if (!/authentication_mode\s*\{\s*type\s*=\s*"iam"/.test(role))
      violations.push("a role user must authenticate by IAM");
    if (
      !/access_string\s*=\s*local\.role_access_strings\[each\.key\]/.test(role)
    )
      violations.push("a role user's ACL must be its own access string");
  }
  const policy =
    text.match(/role_connect_policies = \{([\s\S]*?)\n {2}\}\n\}/)?.[1] ?? "";
  if (
    !new RegExp(`Action\\s*=\\s*\\["${action}"\\]`).test(policy) ||
    /\*/.test(policy) ||
    /local\.user_name/.test(policy) ||
    !/:user[:/]\$\{user\}"\]/.test(policy)
  )
    violations.push(
      `a role policy must allow only ${action} on the cluster and that role's user`,
    );
  return violations;
}

/**
 * Source-level rules for the ElastiCache KV cache (KV slice 2): the cache accepts connections only
 * from referenced security groups (no CIDR, no inline `ingress` block, port 6379 alone), the IAM
 * user is switched on with `-@all` and never gets a command category (`+@`), the required default
 * user is switched off, the user authenticates by IAM, and the connect policy allows only
 * `elasticache:Connect`. Returns the violations in `main.tf` and `outputs.tf` (empty when clean).
 */
export function elasticacheContract(directory) {
  const text = readFileSync(resolve(directory, "main.tf"), "utf8");
  const violations = [];
  if (/\bingress\s*\{/.test(text) || /\bcidr_ipv[46]\b/.test(text))
    violations.push("ingress must be a referenced-security-group rule only");
  const rules = [
    ...text.matchAll(
      /resource "aws_vpc_security_group_ingress_rule" "[^"]+" \{([\s\S]*?)\n\}/g,
    ),
  ];
  if (rules.length !== 1)
    violations.push("exactly one ingress rule is expected");
  for (const rule of rules) {
    if (!/referenced_security_group_id\s*=\s*each\.value/.test(rule[1] ?? ""))
      violations.push("ingress must reference a function security group");
    if (
      !/from_port\s*=\s*6379/.test(rule[1] ?? "") ||
      !/to_port\s*=\s*6379/.test(rule[1] ?? "")
    )
      violations.push("ingress must be port 6379 alone");
  }
  const iam = text.match(
    /resource "aws_elasticache_user" "iam" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!iam) violations.push("IAM user not found");
  else if (!/authentication_mode\s*\{\s*type\s*=\s*"iam"/.test(iam))
    violations.push("the user must authenticate by IAM");
  const fallback = text.match(
    /resource "aws_elasticache_user" "default" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!fallback || !/access_string\s*=\s*"off /.test(fallback))
    violations.push("the default user must be switched off");
  const access =
    text.match(/^\s*access_string\s*=\s*"(on \$\{[^"]*)"/m)?.[1] ?? "";
  if (
    !/-@all/.test(access) ||
    /\+@/.test(access) ||
    /\+flushall|\+config|\+acl/i.test(access)
  )
    violations.push(
      `access string must start from -@all and add commands one by one (${access})`,
    );
  const policy =
    text.match(/connect_policy = jsonencode\(([\s\S]*?)\n {2}\}\)/)?.[1] ?? "";
  if (
    !/Action\s*=\s*\["elasticache:Connect"\]/.test(policy) ||
    /\*/.test(policy)
  )
    violations.push(
      "the connect policy must allow only elasticache:Connect on exact ARNs",
    );
  violations.push(
    ...roleUsersContract(text, "aws_elasticache_user", "elasticache:Connect"),
  );
  return violations;
}

/**
 * Source-level rules for the MemoryDB KV cluster (KV slice 7): the cluster accepts connections only
 * from referenced security groups (no CIDR, no inline `ingress` block, port 6379 alone), TLS is on,
 * the IAM user is switched on with `-@all` and never gets a command category (`+@`), the user
 * authenticates by IAM, the cluster uses the ACL that lists that user (never `open-access`), and the
 * connect policy allows only `memorydb:Connect`. Returns the violations in `main.tf` (empty when
 * clean).
 */
export function memorydbContract(directory) {
  const text = readFileSync(resolve(directory, "main.tf"), "utf8");
  const violations = [];
  if (/\bingress\s*\{/.test(text) || /\bcidr_ipv[46]\b/.test(text))
    violations.push("ingress must be a referenced-security-group rule only");
  const rules = [
    ...text.matchAll(
      /resource "aws_vpc_security_group_ingress_rule" "[^"]+" \{([\s\S]*?)\n\}/g,
    ),
  ];
  if (rules.length !== 1)
    violations.push("exactly one ingress rule is expected");
  for (const rule of rules) {
    if (!/referenced_security_group_id\s*=\s*each\.value/.test(rule[1] ?? ""))
      violations.push("ingress must reference a function security group");
    if (
      !/from_port\s*=\s*6379/.test(rule[1] ?? "") ||
      !/to_port\s*=\s*6379/.test(rule[1] ?? "")
    )
      violations.push("ingress must be port 6379 alone");
  }
  const iam = text.match(
    /resource "aws_memorydb_user" "iam" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!iam) violations.push("IAM user not found");
  else if (!/authentication_mode\s*\{\s*type\s*=\s*"iam"/.test(iam))
    violations.push("the user must authenticate by IAM");
  const acl = text.match(
    /resource "aws_memorydb_acl" "this" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (
    !acl ||
    !/user_names\s*=\s*concat\(\[aws_memorydb_user\.iam\.user_name\],\s*\[for role, user in aws_memorydb_user\.role : user\.user_name\]\)/.test(
      acl,
    ) ||
    /open-access/.test(acl)
  )
    violations.push(
      "the ACL must list exactly the IAM user (never open-access)",
    );
  const cluster = text.match(
    /resource "aws_memorydb_cluster" "this" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!/^\s*engine\s*=\s*"valkey"\s*$/m.test(cluster ?? ""))
    violations.push("the cluster must use Valkey");
  const subnetGroup = text.match(
    /resource "aws_memorydb_subnet_group" "this" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!/^\s*subnet_ids\s*=\s*local\.subnet_ids\s*$/m.test(subnetGroup ?? ""))
    violations.push("the subnet group must use the selected network's subnets");
  if (!cluster || !/acl_name\s*=\s*aws_memorydb_acl\.this\.name/.test(cluster))
    violations.push("the cluster must use the module's ACL");
  if (!cluster || !/tls_enabled\s*=\s*true/.test(cluster))
    violations.push("TLS must be enabled");
  const access =
    text.match(/^\s*access_string\s*=\s*"(on \$\{[^"]*)"/m)?.[1] ?? "";
  if (
    !/-@all/.test(access) ||
    /\+@/.test(access) ||
    /\+flushall|\+config|\+acl/i.test(access)
  )
    violations.push(
      `access string must start from -@all and add commands one by one (${access})`,
    );
  const policy =
    text.match(/connect_policy = jsonencode\(([\s\S]*?)\n {2}\}\)/)?.[1] ?? "";
  if (!/Action\s*=\s*\["memorydb:Connect"\]/.test(policy) || /\*/.test(policy))
    violations.push(
      "the connect policy must allow only memorydb:Connect on exact ARNs",
    );
  violations.push(
    ...roleUsersContract(text, "aws_memorydb_user", "memorydb:Connect"),
  );
  return violations;
}

/**
 * Source-level rules for the stack-created VPC (KV slice 3): the function security group has no
 * ingress; the only ingress rule is HTTPS to the interface endpoints from that group; the internet
 * (`0.0.0.0/0`) appears only in the three resources that exist solely with `nat = true`; `nat`
 * defaults to false; there is at most one NAT gateway; and no subnet assigns public addresses.
 * Returns the violations in `main.tf` and `variables.tf` (empty when clean).
 */
export function privateNetworkContract(directory) {
  const text = readFileSync(resolve(directory, "main.tf"), "utf8");
  const variables = readFileSync(resolve(directory, "variables.tf"), "utf8");
  const violations = [];
  if (/\bingress\s*\{/.test(text))
    violations.push("no inline ingress block is allowed");
  const ingress = [
    ...text.matchAll(
      /resource "aws_vpc_security_group_ingress_rule" "([^"]+)" \{([\s\S]*?)\n\}/g,
    ),
  ];
  if (
    ingress.length !== 1 ||
    ingress[0]?.[1] !== "endpoints_https" ||
    !/referenced_security_group_id\s*=\s*aws_security_group\.function\.id/.test(
      ingress[0]?.[2] ?? "",
    ) ||
    !/from_port\s*=\s*443/.test(ingress[0]?.[2] ?? "") ||
    !/to_port\s*=\s*443/.test(ingress[0]?.[2] ?? "")
  )
    violations.push(
      "the only ingress is HTTPS to the endpoints from the function security group",
    );
  const open = [
    ...text.matchAll(/resource "([^"]+)" "([^"]+)" \{([\s\S]*?)\n\}/g),
  ]
    .filter((match) => (match[3] ?? "").includes("0.0.0.0/0"))
    .map((match) => ({
      name: `${match[1]}.${match[2]}`,
      body: match[3] ?? "",
    }));
  const allowed = new Set([
    "aws_route.private_nat",
    "aws_route.public_internet",
    "aws_vpc_security_group_egress_rule.function_internet",
  ]);
  for (const item of open)
    if (
      !allowed.has(item.name) ||
      !/count\s*=\s*var\.nat \? 1 : 0/.test(item.body)
    )
      violations.push(`${item.name} reaches the internet without nat`);
  const nat = text.match(
    /resource "aws_nat_gateway" "this" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!nat || !/count\s*=\s*var\.nat \? 1 : 0/.test(nat))
    violations.push("exactly one NAT gateway, and only with nat = true");
  if (!/variable "nat" \{[\s\S]*?default\s*=\s*false/.test(variables))
    violations.push("nat must default to false");
  if (/map_public_ip_on_launch\s*=\s*true/.test(text))
    violations.push("no subnet may assign public addresses");
  return violations;
}

/**
 * Source-level rules for the stack-created GCP network (KV slice 5): the network is custom mode, the
 * module creates no firewall rule (the implied rules deny all ingress, and an opened rule would
 * widen it), the Cloud Router and Cloud NAT exist only with `nat = true` and cover the one subnetwork
 * (never every subnetwork of the network), `nat` defaults to false, and Private Google Access is on.
 * Returns the violations in `main.tf` and `variables.tf` (empty when clean).
 */
export function googlePrivateNetworkContract(directory) {
  const text = readFileSync(resolve(directory, "main.tf"), "utf8");
  const variables = readFileSync(resolve(directory, "variables.tf"), "utf8");
  const violations = [];
  if (/resource "google_compute_(?:\w*firewall\w*)" /.test(text))
    violations.push("the module must create no firewall rule");
  if (/0\.0\.0\.0\/0/.test(text))
    violations.push("no range may open the network to the internet");
  if (!/auto_create_subnetworks\s*=\s*false/.test(text))
    violations.push("the network must be custom mode");
  if (!/private_ip_google_access\s*=\s*true/.test(text))
    violations.push("Private Google Access must be on");
  for (const kind of ["google_compute_router", "google_compute_router_nat"]) {
    const body = text.match(
      new RegExp(`resource "${kind}" "this" \\{([\\s\\S]*?)\\n\\}`),
    )?.[1];
    if (!body || !/count\s*=\s*var\.nat \? 1 : 0/.test(body))
      violations.push(`${kind} must exist only with nat = true`);
  }
  if (
    !/source_subnetwork_ip_ranges_to_nat\s*=\s*"LIST_OF_SUBNETWORKS"/.test(text)
  )
    violations.push("the NAT must cover only the listed subnetwork");
  if (!/variable "nat" \{[\s\S]*?default\s*=\s*false/.test(variables))
    violations.push("nat must default to false");
  return violations;
}

/**
 * Source-level rules for the Memorystore KV instance (KV slice 4): IAM authentication and
 * server-authenticated TLS are on, the instance has exactly one endpoint, a private one created in
 * the operator's network (no user-created PSC connection, so no endpoint outside it), the grant is
 * the one connection role on one instance by condition, and the module binds no member itself
 * (`cloud-run-app` binds only the service accounts of the functions that hold the KV).
 * Returns the violations in `main.tf` (empty when clean).
 */
export function memorystoreContract(directory) {
  const text = readFileSync(resolve(directory, "main.tf"), "utf8");
  const violations = [];
  const instance = text.match(
    /resource "google_memorystore_instance" "this" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!instance) return ["instance not found"];
  if (!/authorization_mode\s*=\s*"IAM_AUTH"/.test(instance))
    violations.push("the instance must use IAM authentication");
  if (!/transit_encryption_mode\s*=\s*"SERVER_AUTHENTICATION"/.test(instance))
    violations.push("the instance must encrypt the transport");
  if (/desired_psc_auto_connections|psc_auto_connections\s*\{/.test(text))
    violations.push("only the auto-created private endpoint may exist");
  if (
    (instance.match(/desired_auto_created_endpoints\s*\{/g) ?? []).length !== 1
  )
    violations.push("exactly one auto-created endpoint is expected");
  if (!/network\s*=\s*local\.network\b/.test(instance))
    violations.push("the endpoint must be in the operator's network");
  if (/\bgoogle_\w*_iam_\w+/.test(text))
    violations.push("the module must not bind members itself");
  const roles = [...text.matchAll(/"(roles\/[A-Za-z0-9_.]+)"/g)].map(
    (match) => match[1],
  );
  if (roles.length !== 1 || roles[0] !== "roles/memorystore.dbConnectionUser")
    violations.push(
      `the only role must be roles/memorystore.dbConnectionUser (${roles})`,
    );
  const expression = text.match(/expression\s*=\s*"([^"]*)"/)?.[1] ?? "";
  if (
    !/resource\.name == '[^']*\$\{local\.instance_id\}'/.test(expression) ||
    !/resource\.type == 'memorystore\.googleapis\.com\/Instance'/.test(
      expression,
    ) ||
    /\*/.test(expression)
  )
    violations.push("the grant must be conditioned on exactly this instance");
  return violations;
}

/**
 * Source-level rules for exposing the API through an Application Load Balancer. In
 * `alb-lambda-target`: the one invoke permission names the load balancer service and this target
 * group (and nothing wider), the target group is a Lambda group with multi-value headers on and
 * refuses a listener that is not HTTPS, two listener rules cover the host (the API calls, `/api/0/*`, deny
 * unauthenticated requests at the better precedence; the catch-all at priority + 1 sends them to sign in), every sign-in
 * action comes before the forward, and the one session cookie is the stack's own. In every module
 * that takes the OIDC client secret (`oidc_client_secret`, `alb_oidc_client_secret`) the variable
 * is sensitive. Returns the violations (empty when clean); a directory without the resources is
 * checked only for the variables it has.
 */
export function albTargetContract(directory) {
  const violations = [];
  const read = (name) => {
    try {
      return readFileSync(resolve(directory, name), "utf8");
    } catch {
      return "";
    }
  };
  const main = read("main.tf");
  const variables = read("variables.tf");
  for (const name of ["oidc_client_secret", "alb_oidc_client_secret"]) {
    const block = variables.match(
      new RegExp(`variable "${name}" \\{([\\s\\S]*?)\n\\}`),
    )?.[1];
    if (block !== undefined && !/sensitive\s*=\s*true/.test(block))
      violations.push(`${name} must be sensitive`);
  }
  if (!/resource "aws_lb_target_group" "api"/.test(main)) return violations;
  const permissions = [
    ...main.matchAll(
      /resource "aws_lambda_permission" "[^"]+" \{([\s\S]*?)\n\}/g,
    ),
  ];
  if (permissions.length !== 1)
    violations.push("exactly one Lambda permission is expected");
  for (const permission of permissions) {
    const body = permission[1] ?? "";
    if (!/principal\s*=\s*"elasticloadbalancing\.amazonaws\.com"/.test(body))
      violations.push("the permission must name the load balancer service");
    if (!/action\s*=\s*"lambda:InvokeFunction"/.test(body))
      violations.push("the permission must grant lambda:InvokeFunction only");
    if (!/source_arn\s*=\s*aws_lb_target_group\.api\.arn/.test(body))
      violations.push("the permission must be scoped to the target group");
  }
  const group = main.match(
    /resource "aws_lb_target_group" "api" \{([\s\S]*?)\n\}/,
  )?.[1];
  if (!/target_type\s*=\s*"lambda"/.test(group ?? ""))
    violations.push("the target group must be a Lambda target group");
  if (!/lambda_multi_value_headers_enabled\s*=\s*true/.test(group ?? ""))
    violations.push("multi-value headers must be on");
  if (!/protocol\s*==\s*"HTTPS"/.test(group ?? ""))
    violations.push(
      "the target group must refuse a listener that is not HTTPS",
    );
  const rule = main.match(
    /resource "aws_lb_listener_rule" "api" \{([\s\S]*?)\n\}/,
  )?.[1];
  // The two rules of the host: the API calls (deny, so an XHR gets a 401 the web UI handles) at
  // the better precedence, then the catch-all that signs page navigations in.
  const layout = main.match(
    /rules = var\.auth != null \? \{([\s\S]*?)\n\s*\} : \(var\.forward_only \? \{([\s\S]*?)\n\s*\} : \{\}\)/,
  );
  const rules = layout?.[1];
  const forwardRules = layout?.[2];
  const apiCalls = rules?.match(/api_calls = \{([^\n]*)\}/)?.[1];
  const catchAll = rules?.match(/catch_all = \{([^\n]*)\}/)?.[1];
  const forwardOnly = forwardRules?.match(/forward = \{([^\n]*)\}/)?.[1];
  if (
    !apiCalls ||
    !catchAll ||
    (rules?.match(/\w+ = \{/g) ?? []).length !== 2 ||
    !forwardOnly ||
    (forwardRules?.match(/\w+ = \{/g) ?? []).length !== 1
  )
    violations.push(
      "the rules are api_calls and catch_all with auth, one forward rule with forward_only, none otherwise",
    );
  else {
    if (
      !/paths\s*=\s*\["\/api\/0\/\*"\]/.test(apiCalls) ||
      !/on_unauthenticated_request\s*=\s*"deny"/.test(apiCalls)
    )
      violations.push(
        "the API rule must match /api/0/* and deny unauthenticated requests",
      );
    if (!/priority\s*=\s*var\.priority(?!\w|\s*[-+])/.test(apiCalls))
      violations.push("the API rule must take the stack's priority");
    if (
      !/paths\s*=\s*\[\]/.test(catchAll) ||
      !/on_unauthenticated_request\s*=\s*"authenticate"/.test(catchAll)
    )
      violations.push(
        "the catch-all rule must match the host only and send unauthenticated requests to sign in",
      );
    if (!/priority\s*=\s*var\.priority\s*\+\s*1\b/.test(catchAll))
      violations.push(
        "the catch-all rule must come after the API rule (priority + 1)",
      );
    if (
      !/paths\s*=\s*\[\]/.test(forwardOnly) ||
      !/priority\s*=\s*var\.priority(?!\w|\s*[-+])/.test(forwardOnly) ||
      /on_unauthenticated_request\s*=\s*"[^"]/.test(forwardOnly)
    )
      violations.push(
        "the forward-only rule must match the host only at the stack's priority and carry no sign-in setting",
      );
    if (
      !/var\.auth\s*==\s*null\s*\?\s*\[\]\s*:\s*\(var\.auth\.cognito/.test(
        main,
      ) ||
      !/var\.auth\s*==\s*null\s*\?\s*\[\]\s*:\s*\(var\.auth\.oidc/.test(main)
    )
      violations.push(
        "a sign-in action may exist only when auth is given (never in forward-only mode)",
      );
    if (
      !/condition\s*=\s*!var\.forward_only \|\| var\.auth == null/.test(
        variables,
      )
    )
      violations.push("forward_only and auth must be exclusive");
  }
  if (!rule) violations.push("the listener rule is missing");
  else {
    if (!/for_each\s*=\s*local\.rules/.test(rule))
      violations.push("the rules must come from local.rules");
    if (!/priority\s*=\s*each\.value\.priority/.test(rule))
      violations.push("each rule must take its own priority");
    if (!/values\s*=\s*\[var\.host\]/.test(rule))
      violations.push("each rule must match the host");
    if (!/values\s*=\s*condition\.value/.test(rule))
      violations.push("the API rule's path pattern must come from its rule");
    const forward = rule.match(
      /action \{\s*order\s*=\s*(\d+)\s*type\s*=\s*"forward"/,
    );
    const signIns = [
      ...rule.matchAll(
        /order\s*=\s*(\d+)\s*type\s*=\s*"authenticate-(cognito|oidc)"/g,
      ),
    ];
    if (signIns.length !== 2)
      violations.push("the rule needs a Cognito and an OIDC sign-in action");
    if (!forward) violations.push("the rule must forward");
    for (const signIn of signIns)
      if (!forward || Number(signIn[1]) >= Number(forward[1]))
        violations.push(
          `authenticate-${signIn[2]} must come before the forward`,
        );
    if (
      [
        ...rule.matchAll(
          /on_unauthenticated_request\s*=\s*each\.value\.on_unauthenticated_request/g,
        ),
      ].length !== 2 ||
      /on_unauthenticated_request\s*=\s*"/.test(rule)
    )
      violations.push(
        "both sign-in actions must take on_unauthenticated_request from the rule",
      );
    if (
      [
        ...rule.matchAll(
          /session_cookie_name\s*=\s*local\.session_cookie_name/g,
        ),
      ].length !== 2
    )
      violations.push(
        "both sign-in actions must use the stack's own session cookie",
      );
  }
  if (!/session_cookie_name\s*=\s*"errtraq-\$\{var\.name\}"/.test(main))
    violations.push("the session cookie name must derive from the stack name");
  return violations;
}
