import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  albTargetContract,
  cloudflareProtection,
  dynamoMetadataProtection,
  elasticacheContract,
  googlePrivateNetworkContract,
  googleRoleContract,
  memorydbContract,
  memorystoreContract,
  privateNetworkContract,
  staticSiteContract,
} from "./infra-security-contract.mjs";

describe("DynamoDB metadata lifecycle", () => {
  it("protects the production metadata item from destruction", () => {
    expect(dynamoMetadataProtection("infra/modules/aws/dynamodb")).toBe(true);
  });
});

describe("Cloudflare protection contract", () => {
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/cf-protection-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  for (const name of ["d1", "r2", "r2-data-catalog"])
    it(`${name} protects production and permits disposable teardown`, () => {
      expect(cloudflareProtection(`infra/modules/cloudflare/${name}`)).toEqual(
        [],
      );
    });
  it("flags an unprotected production resource and a protected disposable one", () => {
    const write = (name, text) => {
      mkdirSync(resolve(temp, name), { recursive: true });
      writeFileSync(resolve(temp, name, "main.tf"), text);
      return resolve(temp, name);
    };
    const source = readFileSync(
      "infra/modules/cloudflare/d1/main.tf",
      "utf8",
    ).split("\n");
    const open = source.join("\n");
    expect(
      cloudflareProtection(
        write(
          "open",
          open.replace("prevent_destroy = true", "prevent_destroy = false"),
        ),
      ),
    ).toEqual([
      "cloudflare_d1_database.production lacks prevent_destroy = true",
    ]);
    expect(
      cloudflareProtection(
        write(
          "locked",
          open.replace(
            'resource "cloudflare_d1_database" "disposable" {',
            'resource "cloudflare_d1_database" "disposable" {\n  lifecycle {\n    prevent_destroy = true\n  }',
          ),
        ),
      ),
    ).toEqual(["cloudflare_d1_database.disposable must permit teardown"]);
    expect(cloudflareProtection(write("empty", ""))).toEqual([
      "no production resource found",
    ]);
  });
});

describe("Google role contract", () => {
  const modules = readdirSync("infra/modules/google", {
    withFileTypes: true,
  }).filter((entry) => entry.isDirectory());
  it("finds modules to check", () => {
    expect(modules.length).toBeGreaterThanOrEqual(6);
  });
  for (const entry of modules)
    it(`${entry.name} grants no broad role or wildcard permission`, () => {
      expect(googleRoleContract(`infra/modules/google/${entry.name}`)).toEqual(
        [],
      );
    });
});

describe("Google IAP contract", () => {
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/google-iap-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  const source = readFileSync(
    "infra/modules/google/cloud-run-app/main.tf",
    "utf8",
  );
  function mutated(find, replace) {
    expect(source.split(find).length, find).toBe(2);
    const directory = mkdtempSync(resolve(temp, "m-"));
    writeFileSync(resolve(directory, "main.tf"), source.replace(find, replace));
    return googleRoleContract(directory);
  }
  it("flags IAP enabled on every service, on the functions and on the web front", () => {
    const find = "contains(keys(local.iap_services), each.key) ? true : null";
    const parts = source.split(find);
    expect(parts.length, find).toBe(3);
    for (let index = 1; index < parts.length; index++) {
      const directory = mkdtempSync(resolve(temp, "m-"));
      writeFileSync(
        resolve(directory, "main.tf"),
        parts.slice(0, index).join(find) +
          "true" +
          parts.slice(index).join(find),
      );
      expect(googleRoleContract(directory).join("\n")).toContain(
        "iap_enabled not tied",
      );
    }
  });
  it("flags an accessor grant that leaves var.iap.members", () => {
    expect(
      mutated("var.iap == null ? [] : var.iap.members", '["allUsers"]').join(
        "\n",
      ),
    ).toContain("IAP accessor grant not limited");
  });
});

describe("Cloud KMS key grant contract", () => {
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/google-kms-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  const source = readFileSync(
    "infra/modules/google/cloud-run-app/main.tf",
    "utf8",
  );
  function mutated(find, replace) {
    expect(source.split(find).length, find).toBe(2);
    const directory = mkdtempSync(resolve(temp, "m-"));
    writeFileSync(resolve(directory, "main.tf"), source.replace(find, replace));
    return googleRoleContract(directory);
  }
  it("holds for the module", () => {
    expect(googleRoleContract("infra/modules/google/cloud-run-app")).toEqual(
      [],
    );
  });
  it("flags a key ring or project wide KMS grant", () => {
    expect(
      mutated(
        'resource "google_kms_crypto_key_iam_member" "binding"',
        'resource "google_kms_key_ring_iam_member" "binding"',
      ).join("\n"),
    ).toContain("KMS grant on google_kms_key_ring_iam_member");
  });
  it("flags a key grant that leaves its binding or its own service account", () => {
    expect(
      mutated(
        "crypto_key_id = each.value.resource",
        'crypto_key_id = "projects/p/locations/l/keyRings/r/cryptoKeys/k"',
      ).join("\n"),
    ).toContain("KMS key grant not limited");
    expect(
      mutated(
        "for_each      = local.key_bindings",
        "for_each      = local.bindings_all",
      ).join("\n"),
    ).toContain("KMS key grant not limited");
  });
});

describe("Cloud Run Pub/Sub agent grants", () => {
  it("does not grant the Pub/Sub service agent token creator on the push account", () => {
    const source = readFileSync(
      "infra/modules/google/cloud-run-app/main.tf",
      "utf8",
    );
    expect(source).not.toContain("roles/iam.serviceAccountTokenCreator");
  });
});

describe("static site contract", () => {
  const source = readFileSync("infra/modules/aws/static-site/main.tf", "utf8");
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/static-site-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  /** The violations of the module's main.tf after one textual change. */
  function mutated(find, replace) {
    expect(source.split(find).length, find).toBe(2);
    const directory = mkdtempSync(resolve(temp, "m-"));
    writeFileSync(resolve(directory, "main.tf"), source.replace(find, replace));
    return staticSiteContract(directory);
  }
  it("holds for the module", () => {
    expect(staticSiteContract("infra/modules/aws/static-site")).toEqual([]);
  });
  it("flags a custom domain on an old TLS policy", () => {
    expect(mutated('"TLSv1.2_2021"', '"TLSv1"')).toEqual([
      "a custom certificate needs minimum_protocol_version TLSv1.2 or newer",
    ]);
  });
  it("flags a public bucket, a broad or unscoped policy and plain HTTP", () => {
    expect(
      mutated(
        "block_public_policy     = true",
        "block_public_policy     = false",
      ),
    ).toEqual(["bucket does not set block_public_policy = true"]);
    expect(mutated('Action    = "s3:GetObject"', 'Action    = "s3:*"')).toEqual(
      ["wildcard action s3:*"],
    );
    expect(
      mutated(
        'Principal = { Service = "cloudfront.amazonaws.com" }\n        Action    = "s3:GetObject"',
        'Principal = "*"\n        Action    = "s3:GetObject"',
      ),
    ).toEqual([
      "every Allow must name the CloudFront principal and this distribution",
    ]);
    expect(
      mutated(
        '"https-only"\n    allowed_methods          = ["GET", "HEAD", "OPTIONS"',
        '"allow-all"\n    allowed_methods          = ["GET", "HEAD", "OPTIONS"',
      ),
    ).toEqual(["viewer_protocol_policy allow-all"]);
  });
  it("flags custom error responses and origin access control on the API origin", () => {
    expect(
      mutated(
        "  restrictions {",
        "  custom_error_response {\n    error_code = 404\n  }\n  restrictions {",
      ),
    ).toEqual(["custom_error_response rewrites the API's error JSON"]);
    expect(
      mutated(
        "domain_name = local.api_host",
        "domain_name = local.api_host\n    origin_access_control_id = aws_cloudfront_origin_access_control.site.id",
      ),
    ).toEqual(["API origin must not use origin access control"]);
    expect(
      mutated(
        'signing_behavior                  = "always"',
        'signing_behavior                  = "never"',
      ),
    ).toEqual(["origin access control must always sign"]);
  });
});

describe("ElastiCache contract", () => {
  const source = readFileSync("infra/modules/aws/elasticache/main.tf", "utf8");
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/elasticache-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  /** The violations of the module's main.tf after one textual change. */
  function mutated(find, replace) {
    expect(source.split(find).length, find).toBe(2);
    const directory = mkdtempSync(resolve(temp, "m-"));
    writeFileSync(resolve(directory, "main.tf"), source.replace(find, replace));
    return elasticacheContract(directory);
  }
  it("holds for the module", () => {
    expect(elasticacheContract("infra/modules/aws/elasticache")).toEqual([]);
  });
  it("flags an open or widened ingress", () => {
    expect(
      mutated(
        "referenced_security_group_id = each.value",
        'cidr_ipv4 = "0.0.0.0/0"',
      ),
    ).toEqual([
      "ingress must be a referenced-security-group rule only",
      "ingress must reference a function security group",
    ]);
    expect(
      mutated("from_port                    = 6379", "from_port = 0"),
    ).toEqual(["ingress must be port 6379 alone"]);
  });
  it("flags a broad ACL, an enabled default user and a non-IAM user", () => {
    expect(mutated("-@all +get", "+@all +get")).toHaveLength(1);
    expect(
      mutated('access_string = "off -@all"', 'access_string = "on ~* +@all"'),
    ).toEqual(["the default user must be switched off"]);
    expect(
      mutated(
        'access_string = local.access_string\n  authentication_mode {\n    type = "iam"',
        'access_string = local.access_string\n  authentication_mode {\n    type = "no-password-required"',
      ),
    ).toEqual(["the user must authenticate by IAM"]);
  });
  it("flags a broad connect policy", () => {
    expect(
      mutated(
        'Action   = ["elasticache:Connect"]\n      Resource',
        'Action   = ["elasticache:*"]\n      Resource',
      ),
    ).toEqual([
      "the connect policy must allow only elasticache:Connect on exact ARNs",
    ]);
  });
});

describe("MemoryDB contract", () => {
  const source = readFileSync("infra/modules/aws/memorydb/main.tf", "utf8");
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/memorydb-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  /** The violations of the module's main.tf after one textual change. */
  function mutated(find, replace) {
    expect(source.split(find).length, find).toBe(2);
    const directory = mkdtempSync(resolve(temp, "m-"));
    writeFileSync(resolve(directory, "main.tf"), source.replace(find, replace));
    return memorydbContract(directory);
  }
  it("holds for the module", () => {
    expect(memorydbContract("infra/modules/aws/memorydb")).toEqual([]);
  });
  it("flags a different engine or a subnet group bypassing the created VPC", () => {
    expect(
      mutated('engine                   = "valkey"', 'engine = "redis"'),
    ).toEqual(["the cluster must use Valkey"]);
    expect(
      mutated("subnet_ids  = local.subnet_ids", "subnet_ids = var.subnet_ids"),
    ).toEqual(["the subnet group must use the selected network's subnets"]);
  });
  it("flags an open or widened ingress", () => {
    expect(
      mutated(
        "referenced_security_group_id = each.value",
        'cidr_ipv4 = "0.0.0.0/0"',
      ),
    ).toEqual([
      "ingress must be a referenced-security-group rule only",
      "ingress must reference a function security group",
    ]);
    expect(
      mutated("from_port                    = 6379", "from_port = 0"),
    ).toEqual(["ingress must be port 6379 alone"]);
  });
  it("flags a broad ACL, a non-IAM user, an open ACL and TLS off", () => {
    expect(mutated("-@all +get", "+@all +get")).toHaveLength(1);
    expect(
      mutated(
        'access_string = local.access_string\n  authentication_mode {\n    type = "iam"',
        'access_string = local.access_string\n  authentication_mode {\n    type = "password"',
      ),
    ).toEqual(["the user must authenticate by IAM"]);
    expect(
      mutated(
        "user_names = concat([aws_memorydb_user.iam.user_name], [for role, user in aws_memorydb_user.role : user.user_name])",
        'user_names = ["open-access"]',
      ),
    ).toEqual(["the ACL must list exactly the IAM user (never open-access)"]);
    expect(
      mutated("tls_enabled              = true", "tls_enabled = false"),
    ).toEqual(["TLS must be enabled"]);
  });
  it("flags a broad connect policy", () => {
    expect(
      mutated(
        'Action   = ["memorydb:Connect"]\n      Resource',
        'Action   = ["memorydb:*"]\n      Resource',
      ),
    ).toEqual([
      "the connect policy must allow only memorydb:Connect on exact ARNs",
    ]);
  });
});

describe("Memorystore contract", () => {
  const source = readFileSync(
    "infra/modules/google/memorystore/main.tf",
    "utf8",
  );
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/memorystore-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  /** The violations of the module's main.tf after one textual change. */
  function mutated(find, replace) {
    expect(source.split(find).length, find).toBe(2);
    const directory = mkdtempSync(resolve(temp, "m-"));
    writeFileSync(resolve(directory, "main.tf"), source.replace(find, replace));
    return memorystoreContract(directory);
  }
  it("holds for the module", () => {
    expect(memorystoreContract("infra/modules/google/memorystore")).toEqual([]);
  });
  it("flags disabled IAM authentication or transit encryption", () => {
    expect(
      mutated(
        'authorization_mode          = "IAM_AUTH"',
        'authorization_mode = "AUTH_DISABLED"',
      ),
    ).toEqual(["the instance must use IAM authentication"]);
    expect(
      mutated(
        'transit_encryption_mode     = "SERVER_AUTHENTICATION"',
        'transit_encryption_mode = "TRANSIT_ENCRYPTION_DISABLED"',
      ),
    ).toEqual(["the instance must encrypt the transport"]);
  });
  it("flags a second endpoint, an endpoint outside the operator's network and a member binding", () => {
    expect(
      mutated(
        "  depends_on = [google_network_connectivity_service_connection_policy.memorystore]",
        "  desired_psc_auto_connections {\n    network = local.network\n  }\n  depends_on = []",
      ),
    ).toEqual(["only the auto-created private endpoint may exist"]);
    expect(
      mutated(
        "    network    = local.network\n    project_id = local.project\n  }\n  depends_on",
        '    network    = "x"\n    project_id = local.project\n  }\n  depends_on',
      ),
    ).toEqual(["the endpoint must be in the operator's network"]);
    expect(
      mutated(
        'resource "google_memorystore_instance" "this" {',
        'resource "google_project_iam_member" "all" {\n}\nresource "google_memorystore_instance" "this" {',
      ),
    ).toEqual(["the module must not bind members itself"]);
  });
  it("flags a broad role or an unconditioned grant", () => {
    expect(
      mutated(
        'role      = "roles/memorystore.dbConnectionUser"',
        'role      = "roles/memorystore.admin"',
      ),
    ).toEqual([
      "the only role must be roles/memorystore.dbConnectionUser (roles/memorystore.admin)",
    ]);
    expect(
      mutated("instances/$" + "{local.instance_id}' &&", "instances/* ' &&"),
    ).toEqual(["the grant must be conditioned on exactly this instance"]);
  });
});

describe("private network contract", () => {
  const source = readFileSync(
    "infra/modules/aws/private-network/main.tf",
    "utf8",
  );
  const variables = readFileSync(
    "infra/modules/aws/private-network/variables.tf",
    "utf8",
  );
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/private-network-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  function mutated(find, replace, file = "main.tf") {
    const text = file === "main.tf" ? source : variables;
    expect(text.split(find).length, find).toBe(2);
    const directory = mkdtempSync(resolve(temp, "m-"));
    writeFileSync(resolve(directory, "main.tf"), source);
    writeFileSync(resolve(directory, "variables.tf"), variables);
    writeFileSync(resolve(directory, file), text.replace(find, replace));
    return privateNetworkContract(directory);
  }
  it("holds for the module", () => {
    expect(privateNetworkContract("infra/modules/aws/private-network")).toEqual(
      [],
    );
  });
  it("flags internet egress without nat, a NAT default and open ingress", () => {
    expect(
      mutated(
        'resource "aws_vpc_security_group_egress_rule" "function_internet" {\n  count             = var.nat ? 1 : 0',
        'resource "aws_vpc_security_group_egress_rule" "function_internet" {\n  count             = 1',
      ),
    ).toEqual([
      "aws_vpc_security_group_egress_rule.function_internet reaches the internet without nat",
    ]);
    expect(
      mutated(
        "  default     = false\n  validation {\n    condition     = var.nat != null",
        "  default     = true\n  validation {\n    condition     = var.nat != null",
        "variables.tf",
      ),
    ).toEqual(["nat must default to false"]);
    expect(
      mutated(
        "referenced_security_group_id = aws_security_group.function.id",
        'cidr_ipv4 = "0.0.0.0/0"',
      ).length,
    ).toBeGreaterThan(0);
  });
});

describe("Google private network contract", () => {
  const directory = "infra/modules/google/private-network";
  const source = readFileSync(`${directory}/main.tf`, "utf8");
  const variables = readFileSync(`${directory}/variables.tf`, "utf8");
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(
    resolve(".agents-workspace/tmp/google-private-network-"),
  );
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  function mutated(find, replace, file = "main.tf") {
    const text = file === "main.tf" ? source : variables;
    expect(text.split(find).length, find).toBe(2);
    const target = mkdtempSync(resolve(temp, "m-"));
    writeFileSync(resolve(target, "main.tf"), source);
    writeFileSync(resolve(target, "variables.tf"), variables);
    writeFileSync(resolve(target, file), text.replace(find, replace));
    return googlePrivateNetworkContract(target);
  }
  it("holds for the module", () => {
    expect(googlePrivateNetworkContract(directory)).toEqual([]);
  });
  it("flags NAT without nat, a NAT default, every subnetwork and a firewall rule", () => {
    expect(
      mutated(
        'resource "google_compute_router" "this" {\n  count   = var.nat ? 1 : 0',
        'resource "google_compute_router" "this" {\n  count   = 1',
      ),
    ).toEqual(["google_compute_router must exist only with nat = true"]);
    expect(
      mutated(
        "  default     = false\n  validation {\n    condition     = var.nat != null",
        "  default     = true\n  validation {\n    condition     = var.nat != null",
        "variables.tf",
      ),
    ).toEqual(["nat must default to false"]);
    expect(
      mutated('"LIST_OF_SUBNETWORKS"', '"ALL_SUBNETWORKS_ALL_IP_RANGES"'),
    ).toEqual(["the NAT must cover only the listed subnetwork"]);
    expect(
      mutated(
        "# ---- internet egress (only with nat = true) ----",
        'resource "google_compute_firewall" "any" {\n  source_ranges = ["0.0.0.0/0"]\n}',
      ).length,
    ).toBeGreaterThan(0);
  });
});

describe.each([
  {
    module: "elasticache",
    contract: elasticacheContract,
    service: "elasticache",
    userSeparator: ":user:",
  },
  {
    module: "memorydb",
    contract: memorydbContract,
    service: "memorydb",
    userSeparator: ":user/",
  },
])("per-role users contract ($module)", (target) => {
  const source = readFileSync(
    `infra/modules/aws/${target.module}/main.tf`,
    "utf8",
  );
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(
    resolve(`.agents-workspace/tmp/${target.module}-roles-`),
  );
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  function mutated(find, replace) {
    expect(source.split(find).length, find).toBe(2);
    const directory = mkdtempSync(resolve(temp, "m-"));
    writeFileSync(resolve(directory, "main.tf"), source.replace(find, replace));
    return target.contract(directory);
  }
  const loosePolicy = `a role policy must allow only ${target.service}:Connect on the cluster and that role's user`;
  it("flags a role user that runs more than its capabilities allow", () => {
    expect(mutated('read   = ["+get"]', 'read   = ["+get", "+set"]')).toEqual([
      "a read role user may run GET alone",
    ]);
    expect(mutated('delete = ["+del"]', 'delete = ["+del", "+set"]')).toEqual([
      "a delete role user may run DEL alone",
    ]);
    expect(
      mutated(
        "flatten([for capability in capabilities : local.role_commands[capability]])",
        "flatten(values(local.role_commands))",
      ),
    ).toHaveLength(1);
    expect(
      mutated('-@all ${join(" ", distinct', '+@all ${join(" ", distinct'),
    ).toHaveLength(1);
    expect(
      mutated(
        'authentication_mode {\n    type = "iam"\n  }\n  tags = var.tags\n  lifecycle',
        'authentication_mode {\n    type = "password"\n  }\n  tags = var.tags\n  lifecycle',
      ),
    ).toEqual(["a role user must authenticate by IAM"]);
  });
  it("flags a role policy that names the shared user, a wildcard or a broad action", () => {
    for (const user of [`${"$"}{local.user_name}`, "*"])
      expect(
        mutated(
          `${target.userSeparator}\${user}"]`,
          `${target.userSeparator}${user}"]`,
        ),
        user,
      ).toEqual([loosePolicy]);
    expect(
      mutated(
        `Action   = ["${target.service}:Connect"]\n        Resource`,
        `Action   = ["${target.service}:*"]\n        Resource`,
      ),
    ).toEqual([loosePolicy]);
  });
});

describe("ALB target contract", () => {
  const read = (name) =>
    readFileSync(`infra/modules/aws/alb-lambda-target/${name}`, "utf8");
  mkdirSync(resolve(".agents-workspace/tmp"), { recursive: true });
  const temp = mkdtempSync(resolve(".agents-workspace/tmp/alb-target-"));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  /** The violations after one textual change to a file of the module. */
  function mutated(file, find, replace) {
    const source = read(file);
    expect(source.split(find).length, find).toBe(2);
    const directory = mkdtempSync(resolve(temp, "m-"));
    for (const name of ["main.tf", "variables.tf"])
      writeFileSync(
        resolve(directory, name),
        name === file ? source.replace(find, replace) : read(name),
      );
    return albTargetContract(directory);
  }
  it("holds for the module and for the secret variable of lambda-app", () => {
    expect(albTargetContract("infra/modules/aws/alb-lambda-target")).toEqual(
      [],
    );
    expect(albTargetContract("infra/modules/aws/lambda-app")).toEqual([]);
  });
  it("flags a permission that is wider than this target group", () => {
    expect(
      mutated(
        "main.tf",
        'principal     = "elasticloadbalancing.amazonaws.com"',
        'principal     = "*"',
      ),
    ).toEqual(["the permission must name the load balancer service"]);
    expect(
      mutated(
        "main.tf",
        "source_arn    = aws_lb_target_group.api.arn",
        "source_arn    = var.listener_arn",
      ),
    ).toEqual(["the permission must be scoped to the target group"]);
    expect(
      mutated(
        "main.tf",
        'action        = "lambda:InvokeFunction"',
        'action        = "lambda:*"',
      ),
    ).toEqual(["the permission must grant lambda:InvokeFunction only"]);
  });
  it("flags a missing HTTPS check and multi-value headers off", () => {
    expect(
      mutated(
        "main.tf",
        'data.aws_lb_listener.this.protocol == "HTTPS"',
        "true",
      ),
    ).toEqual(["the target group must refuse a listener that is not HTTPS"]);
    expect(
      mutated(
        "main.tf",
        "lambda_multi_value_headers_enabled = true",
        "lambda_multi_value_headers_enabled = false",
      ),
    ).toEqual(["multi-value headers must be on"]);
  });
  it("flags a forward before sign-in and a rule that lets unauthenticated requests through", () => {
    expect(
      mutated(
        "main.tf",
        'order = 1\n      type  = "authenticate-cognito"',
        'order = 3\n      type  = "authenticate-cognito"',
      ),
    ).toEqual(["authenticate-cognito must come before the forward"]);
    expect(
      mutated(
        "main.tf",
        'on_unauthenticated_request = each.value.on_unauthenticated_request\n        scope                      = "openid"\n        session_cookie_name        = local.session_cookie_name\n      }\n    }\n  }\n  dynamic "action" {\n    for_each = var.auth == null ? [] : (var.auth.oidc',
        'on_unauthenticated_request = "allow"\n        scope                      = "openid"\n        session_cookie_name        = local.session_cookie_name\n      }\n    }\n  }\n  dynamic "action" {\n    for_each = var.auth == null ? [] : (var.auth.oidc',
      ),
    ).toEqual([
      "both sign-in actions must take on_unauthenticated_request from the rule",
    ]);
  });
  it("flags the two-rule layout going wrong: a swapped deny, a missing API rule, a shared priority", () => {
    const api =
      'api_calls = { priority = var.priority, paths = ["/api/0/*"], on_unauthenticated_request = "deny" }';
    expect(
      mutated(
        "main.tf",
        'paths = ["/api/0/*"], on_unauthenticated_request = "deny"',
        'paths = ["/api/0/*"], on_unauthenticated_request = "authenticate"',
      ),
    ).toEqual([
      "the API rule must match /api/0/* and deny unauthenticated requests",
    ]);
    expect(
      mutated(
        "main.tf",
        'paths = [], on_unauthenticated_request = "authenticate"',
        'paths = [], on_unauthenticated_request = "deny"',
      ),
    ).toEqual([
      "the catch-all rule must match the host only and send unauthenticated requests to sign in",
    ]);
    expect(mutated("main.tf", `${api}\n`, "")).toEqual([
      "the rules are api_calls and catch_all with auth, one forward rule with forward_only, none otherwise",
    ]);
    expect(
      mutated(
        "main.tf",
        "catch_all = { priority = var.priority + 1,",
        "catch_all = { priority = var.priority,",
      ),
    ).toEqual([
      "the catch-all rule must come after the API rule (priority + 1)",
    ]);
    expect(mutated("main.tf", 'paths = ["/api/0/*"]', "paths = []")).toEqual([
      "the API rule must match /api/0/* and deny unauthenticated requests",
    ]);
  });
  it("flags a forward-only rule that signs in, is missing or shares the API rule's priority", () => {
    expect(
      mutated(
        "main.tf",
        "for_each = var.auth == null ? [] : (var.auth.cognito",
        "for_each = var.auth == null ? [1] : (var.auth.cognito",
      ),
    ).toEqual([
      "a sign-in action may exist only when auth is given (never in forward-only mode)",
    ]);
    expect(
      mutated(
        "main.tf",
        'forward = { priority = var.priority, paths = [], on_unauthenticated_request = "" }\n',
        "",
      ),
    ).toEqual([
      "the rules are api_calls and catch_all with auth, one forward rule with forward_only, none otherwise",
    ]);
    expect(
      mutated(
        "main.tf",
        "forward = { priority = var.priority, paths = []",
        "forward = { priority = var.priority + 1, paths = []",
      ),
    ).toEqual([
      "the forward-only rule must match the host only at the stack's priority and carry no sign-in setting",
    ]);
    expect(
      mutated(
        "main.tf",
        'forward = { priority = var.priority, paths = [], on_unauthenticated_request = ""',
        'forward = { priority = var.priority, paths = [], on_unauthenticated_request = "authenticate"',
      ),
    ).toEqual([
      "the forward-only rule must match the host only at the stack's priority and carry no sign-in setting",
    ]);
    expect(
      mutated(
        "variables.tf",
        "condition     = !var.forward_only || var.auth == null",
        "condition     = true",
      ),
    ).toEqual(["forward_only and auth must be exclusive"]);
  });
  it("flags a shared session cookie and a secret that is not sensitive", () => {
    expect(
      mutated(
        "main.tf",
        `session_cookie_name = "errtraq-${"$"}{var.name}"`,
        'session_cookie_name = "AWSELBAuthSessionCookie"',
      ),
    ).toEqual(["the session cookie name must derive from the stack name"]);
    expect(
      mutated("variables.tf", "sensitive   = true", "sensitive   = false"),
    ).toEqual(["oidc_client_secret must be sensitive"]);
  });
});
