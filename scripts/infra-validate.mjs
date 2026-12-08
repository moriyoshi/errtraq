import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { copyChildren } from "./infra-children.mjs";
import {
  capturedShape,
  checkShape,
  shapeFixture,
  snapshotPaths,
} from "./infra-shapes.mjs";

const root = resolve("infra/modules");
const fixtureRoot = resolve("infra/fixtures");
const scratch = resolve(".agents-workspace/tmp");
const cache = resolve(scratch, "terraform-plugin-cache");
mkdirSync(cache, { recursive: true });
const temporary = mkdtempSync(resolve(scratch, "terraform-modules-"));
const env = {
  ...process.env,
  TF_PLUGIN_CACHE_DIR: cache,
  TF_IN_AUTOMATION: "1",
  CHECKPOINT_DISABLE: "1",
  TF_VAR_SECRET: "errtraq-sensitive-canary",
};
function run(args, cwd, offline = false, extraEnv = {}) {
  const commandEnv = {
    ...env,
    ...extraEnv,
    TF_DATA_DIR: resolve(cwd, ".terraform"),
  };
  if (offline) delete commandEnv.TF_PLUGIN_CACHE_DIR;
  const result = spawnSync("terraform", args, {
    cwd,
    env: commandEnv,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    throw new Error(`terraform ${args[0]} exited ${result.status}`);
  }
  const output = `${result.stdout}\n${result.stderr}`;
  const summary = output.match(/Success! \d+ passed, \d+ failed\./)?.[0];
  console.log(`  ${args[0]}: ${summary ?? "passed"}`);
  // A -json run embeds provider schemas whose descriptions say "deprecated"; only diagnostics count there.
  const checked = args.includes("-json")
    ? output
        .split("\n")
        .flatMap((line) => {
          try {
            const event = JSON.parse(line);
            return event.type === "diagnostic" &&
              event.diagnostic?.severity === "warning"
              ? [
                  `Warning: ${event.diagnostic.summary} ${event.diagnostic.detail ?? ""}`,
                ]
              : [];
          } catch {
            return [];
          }
        })
        .join("\n")
    : output;
  if (
    /Warning:[\s\S]*?deprecated/i.test(checked) ||
    /"summary"\s*:\s*"[^"]*deprecated/i.test(checked)
  ) {
    process.stdout.write(checked);
    throw new Error(`terraform ${args[0]} emitted a deprecation warning`);
  }
  return output;
}
// Each provider family pins two versions for validation: the floor and a recent release. A module may
// raise its own floor (lambda-app needs a provider whose runtime enum includes nodejs26.x).
const families = {
  aws: {
    label: "AWS",
    constraint: /version = ">= (\d+\.\d+\.\d+), < 7\.0"/,
    versions: ["6.32.1", "6.73.0"],
    defaultFloor: "6.32.1",
  },
  google: {
    label: "Google",
    constraint: /version = ">= (\d+\.\d+\.\d+), < 9\.0"/,
    versions: ["8.0.0", "8.12.0"],
    defaultFloor: "8.0.0",
  },
  // The Cloudflare provider is pinned with `~> 5.29` (5.x minors can change resource schemas).
  cloudflare: {
    label: "Cloudflare",
    namespace: "cloudflare",
    constraint: /version = "~> (\d+\.\d+)"/,
    versions: ["5.29.0"],
    defaultFloor: "5.29.0",
  },
};
const observed = { aws: {}, google: {}, cloudflare: {} };
const platform = `${process.platform === "win32" ? "windows" : process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`;
/** A CLI config that installs one provider from the plugin cache and the rest directly. */
function mirrorConfig(family, name) {
  const source = `registry.terraform.io/${family.namespace ?? "hashicorp"}/${name}`;
  const file = resolve(temporary, `mirror-${name}.tfrc`);
  writeFileSync(
    file,
    `provider_installation {
  filesystem_mirror {
    path    = ${JSON.stringify(cache)}
    include = [${JSON.stringify(source)}]
  }
  direct {
    exclude = [${JSON.stringify(source)}]
  }
}
`,
  );
  return file;
}
/**
 * `terraform init` for a generated root: the family's provider, which the module pass has cached,
 * from the cache; anything else (hashicorp/random) from the registry, as the cache may lack it.
 */
function initFromCache(target, family, name) {
  run(["init", "-backend=false", "-input=false", "-no-color"], target, true, {
    TF_CLI_CONFIG_FILE: mirrorConfig(family, name),
  });
}
function cachedProvider(source, version, namespace = "hashicorp") {
  const directory = resolve(
    cache,
    "registry.terraform.io",
    namespace,
    source,
    version,
    platform,
  );
  return (
    existsSync(directory) &&
    readdirSync(directory).some((name) =>
      name.startsWith(`terraform-provider-${source}_v${version}`),
    )
  );
}
try {
  const build = spawnSync("pnpm", ["build"], { stdio: "inherit" });
  if (build.status !== 0) throw new Error("Workspace build failed");
  const { fixtures, prepareRoot } = await import("./infra-roots.mjs");
  console.log("Checking Terraform module formatting");
  run(["fmt", "-check", "-recursive", root], process.cwd());
  run(["fmt", "-check", "-recursive", fixtureRoot], process.cwd());
  for (const provider of readdirSync(root, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory(),
  )) {
    const family = families[provider.name];
    if (!family) throw new Error(`No provider family for ${provider.name}`);
    const providerRoot = resolve(root, provider.name);
    for (const component of readdirSync(providerRoot, {
      withFileTypes: true,
    }).filter((entry) => entry.isDirectory())) {
      const name = `${provider.name}/${component.name}`;
      const declared = readFileSync(
        resolve(providerRoot, component.name, "versions.tf"),
        "utf8",
      ).match(family.constraint)?.[1];
      // A `~> 5.29` pin names major.minor; its floor is the first patch release.
      const floor = declared
        ? declared.split(".").length === 2
          ? `${declared}.0`
          : declared
        : family.defaultFloor;
      const atLeastFloor = (version) => {
        const a = version.split(".").map(Number);
        const b = floor.split(".").map(Number);
        for (let i = 0; i < 3; i += 1)
          if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
        return true;
      };
      for (const version of family.versions.filter(atLeastFloor)) {
        const target = resolve(
          temporary,
          version,
          provider.name,
          component.name,
        );
        mkdirSync(target, { recursive: true });
        cpSync(resolve(providerRoot, component.name), target, {
          recursive: true,
        });
        // A module may call a sibling (lambda-app hosts static-site); copy it beside the copy.
        copyChildren(
          providerRoot,
          component.name,
          resolve(temporary, version, provider.name),
          family.constraint,
          version,
        );
        const versions = resolve(target, "versions.tf");
        const source = readFileSync(versions, "utf8");
        const constraint = source.match(family.constraint)?.[0];
        if (!constraint)
          throw new Error(`Unexpected provider constraint in ${name}`);
        writeFileSync(
          versions,
          source.replace(constraint, `version = "= ${version}"`),
        );
        console.log(
          `\nValidating ${name} with ${family.label} provider ${version}`,
        );
        const cached = cachedProvider(provider.name, version, family.namespace);
        const initArgs = [
          "init",
          "-backend=false",
          "-input=false",
          "-no-color",
        ];
        // The family's provider from the cache; any other (hashicorp/random) from the registry.
        // -plugin-dir would make the cache the only source, and it may lack those.
        run(
          initArgs,
          target,
          cached,
          cached
            ? { TF_CLI_CONFIG_FILE: mirrorConfig(family, provider.name) }
            : {},
        );
        run(["validate", "-no-color"], target);
        run(["test", "-no-color"], target);
        const fixturePath = resolve(target, "tests", "shapes.tftest.hcl");
        writeFileSync(
          fixturePath,
          shapeFixture(
            readFileSync(
              resolve(target, "tests", "contract.tftest.hcl"),
              "utf8",
            ),
          ),
        );
        const output = run(
          [
            "test",
            "-json",
            "-verbose",
            "-no-color",
            "-filter=tests/shapes.tftest.hcl",
          ],
          target,
        );
        const current = capturedShape(output, component.name);
        if (process.env.UPDATE_INFRA_SHAPES === "1") {
          const seen = observed[provider.name];
          if (
            seen[component.name] &&
            JSON.stringify(seen[component.name]) !== JSON.stringify(current)
          )
            throw new Error(
              `Provider versions disagree on ${component.name} output shape`,
            );
          seen[component.name] = current;
        } else checkShape(component.name, current, provider.name);
        console.log(`  shape: matched`);
      }
    }
  }
  // Test-only fixtures (not product modules): validate and mock-test only.
  for (const version of ["6.32.1", "6.73.0"]) {
    for (const fixture of ["aws/rds-postgres"]) {
      const target = resolve(temporary, `fixtures-${version}`, fixture);
      mkdirSync(target, { recursive: true });
      cpSync(resolve(fixtureRoot, fixture), target, { recursive: true });
      const versions = resolve(target, "versions.tf");
      const source = readFileSync(versions, "utf8");
      if (!source.includes('version = ">= 6.32.1, < 7.0"'))
        throw new Error(`Unexpected provider constraint in fixture ${fixture}`);
      writeFileSync(
        versions,
        source.replace(
          'version = ">= 6.32.1, < 7.0"',
          `version = "= ${version}"`,
        ),
      );
      console.log(
        `\nValidating fixture ${fixture} with AWS provider ${version}`,
      );
      const platform = `${process.platform === "win32" ? "windows" : process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`;
      const cachedDirectory = resolve(
        cache,
        "registry.terraform.io",
        "hashicorp",
        "aws",
        version,
        platform,
      );
      const cached =
        existsSync(cachedDirectory) &&
        readdirSync(cachedDirectory).some((name) =>
          name.startsWith(`terraform-provider-aws_v${version}`),
        );
      const initArgs = ["init", "-backend=false", "-input=false", "-no-color"];
      if (cached) initArgs.push(`-plugin-dir=${cache}`);
      run(initArgs, target, cached);
      run(["validate", "-no-color"], target);
      run(["test", "-no-color"], target);
    }
  }
  if (process.env.UPDATE_INFRA_SHAPES === "1")
    for (const [provider, shapes] of Object.entries(observed))
      writeFileSync(
        snapshotPaths[provider],
        `${JSON.stringify(shapes, null, 2)}\n`,
      );
  // Every generated root contains the lambda-app module, so the minimum provider version tested
  // here is the lambda-app floor.
  const lambdaFloor = readFileSync(
    resolve(root, "aws/lambda-app/versions.tf"),
    "utf8",
  ).match(/version = ">= (\d+\.\d+\.\d+), < 7\.0"/)?.[1];
  for (const version of ["6.32.1", "6.73.0"].filter(
    (candidate) => lambdaFloor !== undefined && candidate >= lambdaFloor,
  )) {
    for (const name of Object.keys(fixtures)) {
      const target = prepareRoot(
        resolve(temporary, `roots-${version}`),
        name,
        version,
      );
      console.log(
        `\nValidating generated ${name} with AWS provider ${version}`,
      );
      for (const file of readdirSync(target).filter((f) => f.endsWith(".json")))
        if (
          readFileSync(resolve(target, file), "utf8").includes(
            env.TF_VAR_SECRET,
          )
        )
          throw new Error(`Sensitive value leaked into ${name}/${file}`);
      run(["fmt", "-check"], target);
      initFromCache(target, families.aws, "aws");
      run(["validate", "-no-color"], target);
      const result = run(["test", "-json", "-verbose", "-no-color"], target);
      const state = result
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .find((item) => item.type === "test_state")?.test_state;
      if (!state) throw new Error(`Missing mock state for ${name}`);
      for (const [key, value] of Object.entries(state.outputs ?? {}))
        if (
          !value.sensitive &&
          JSON.stringify(value.value).includes(env.TF_VAR_SECRET)
        )
          throw new Error(`Sensitive value leaked into output ${key}`);
      if (
        name === "existing" &&
        state.root_module.child_modules.some((module) =>
          ["module.store", "module.queue"].includes(module.address),
        )
      )
        throw new Error("Existing selections unexpectedly created resources");
      console.log("  derived deployment and sensitive outputs: matched");
    }
  }
  console.log(
    `Generated roots: ${Object.keys(fixtures).length} variants passed at both pinned provider versions.`,
  );
  const { prepareModuleLayout } = await import("./infra-module-layout.mjs");
  for (const version of ["6.32.1", "6.73.0"].filter(
    (candidate) => lambdaFloor !== undefined && candidate >= lambdaFloor,
  )) {
    const layout = prepareModuleLayout(
      resolve(temporary, `module-layout-${version}`),
      version,
    );
    console.log(
      `\nValidating the module layout from a parent root with AWS provider ${version}`,
    );
    run(["fmt", "-check", "-recursive"], layout.root);
    initFromCache(layout.root, families.aws, "aws");
    run(["validate", "-no-color"], layout.root);
    run(["test", "-no-color"], layout.root);
    // The region check, run in the module itself: its constraint is a range, so this takes the
    // newest cached provider and needs no second version.
    if (version === "6.73.0") {
      initFromCache(layout.module, families.aws, "aws");
      run(["test", "-no-color"], layout.module);
    }
  }
  const { prepareGoogleModuleLayout, prepareCloudflareModuleLayout } =
    await import("./infra-module-layout.mjs");
  for (const version of families.google.versions) {
    const layout = await prepareGoogleModuleLayout(
      resolve(temporary, `module-layout-google-${version}`),
      version,
    );
    console.log(
      `\nValidating the module layout from a parent root with Google provider ${version}`,
    );
    run(["fmt", "-check", "-recursive"], layout.root);
    initFromCache(layout.root, families.google, "google");
    run(["validate", "-no-color"], layout.root);
    run(["test", "-no-color"], layout.root);
    // The project and region checks, run in the module itself.
    initFromCache(layout.module, families.google, "google");
    run(["test", "-no-color"], layout.module);
  }
  for (const version of families.cloudflare.versions) {
    const layout = await prepareCloudflareModuleLayout(
      resolve(temporary, `module-layout-cloudflare-${version}`),
      version,
    );
    console.log(
      `\nValidating the module layout from a parent root with Cloudflare provider ${version}`,
    );
    run(["fmt", "-check", "-recursive"], layout.root);
    initFromCache(layout.root, families.cloudflare, "cloudflare");
    run(["validate", "-no-color"], layout.root);
    run(["test", "-no-color"], layout.root);
  }
  const { gcpFixtures, prepareGcpRoot } = await import("./infra-gcp-roots.mjs");
  for (const version of families.google.versions) {
    for (const name of Object.keys(gcpFixtures)) {
      const target = prepareGcpRoot(
        resolve(temporary, `gcp-roots-${version}`),
        name,
        version,
      );
      console.log(
        `\nValidating generated ${name} with Google provider ${version}`,
      );
      run(["fmt", "-check"], target);
      initFromCache(target, families.google, "google");
      run(["validate", "-no-color"], target);
      run(["test", "-no-color"], target);
    }
  }
  console.log(
    `Generated Google roots: ${Object.keys(gcpFixtures).length} variants passed at both pinned provider versions.`,
  );
  const { cloudflareFixtures, prepareCloudflareRoot } = await import(
    "./infra-cloudflare-roots.mjs"
  );
  for (const version of families.cloudflare.versions) {
    for (const name of Object.keys(cloudflareFixtures)) {
      const target = prepareCloudflareRoot(
        resolve(temporary, `cloudflare-roots-${version}`),
        name,
        version,
      );
      console.log(
        `\nValidating generated ${name} with Cloudflare provider ${version}`,
      );
      run(["fmt", "-check"], target);
      initFromCache(target, families.cloudflare, "cloudflare");
      run(["validate", "-no-color"], target);
      run(["test", "-no-color"], target);
    }
  }
  console.log(
    `Generated Cloudflare roots: ${Object.keys(cloudflareFixtures).length} variants passed at the pinned provider version.`,
  );
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
