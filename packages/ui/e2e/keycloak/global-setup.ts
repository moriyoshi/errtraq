import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { preview } from "vite";
// Tooling, not the app: the e2e renders the shell the way a deployment does.
import { renderUiShell } from "../../../core/src/ui-settings.ts";
import { seed } from "../seed.mjs";
import { realmJson } from "./realm.ts";

const repo = resolve(import.meta.dirname, "../../../..");
const uiRoot = resolve(import.meta.dirname, "../..");

async function freePort(): Promise<number> {
  return await new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? done(address.port)
          : fail(new Error("no port")),
      );
    });
  });
}

async function until<T>(
  label: string,
  fn: () => Promise<T | undefined | false>,
  ms: number,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const docker = (...args: string[]) =>
  spawnSync("docker", args, { encoding: "utf8" });

/**
 * Starts a Keycloak container with the generated realm, `errtraq dev --stack
 * stacks/local-keycloak.ts` on a temporary data directory (seeded with the real Sentry SDK) and a
 * `vite preview` of a UI build that signs in through Keycloak. Returns the teardown.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const image =
    process.env.ERRTRAQ_KEYCLOAK_IMAGE ?? "quay.io/keycloak/keycloak:26.2.5";
  const tmpRoot = resolve(repo, ".agents-workspace/tmp");
  await mkdir(tmpRoot, { recursive: true });
  const workDir = await mkdtemp(join(tmpRoot, "keycloak-e2e-"));
  const keycloakPort = await freePort();
  const serverPort = await freePort();
  const uiPort = await freePort();
  const issuer = `http://127.0.0.1:${keycloakPort}/realms/errtraq`;
  const uiOrigin = `http://127.0.0.1:${uiPort}`;
  const container = `errtraq-keycloak-e2e-${process.pid}-${keycloakPort}`;
  let containerStarted = false;
  let server: ChildProcess | undefined;
  let previewServer: Awaited<ReturnType<typeof preview>> | undefined;
  let output = "";
  let errors = "";
  const teardown = async () => {
    await previewServer?.close();
    if (server && server.exitCode === null) {
      const exited = new Promise((r) => server?.once("exit", r));
      server.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
      if (server.exitCode === null) server.kill("SIGKILL");
    }
    if (containerStarted) docker("rm", "-f", container);
    await rm(workDir, { recursive: true, force: true });
  };
  try {
    const importDir = join(workDir, "import");
    await mkdir(importDir);
    // The container's user must be able to read the mounted directory.
    await chmod(importDir, 0o755);
    const realmFile = join(importDir, "errtraq-realm.json");
    await writeFile(realmFile, JSON.stringify(realmJson(uiOrigin), null, 2));
    await chmod(realmFile, 0o644);
    const run = docker(
      "run",
      "-d",
      "--name",
      container,
      "-p",
      `127.0.0.1:${keycloakPort}:8080`,
      "-e",
      `KC_BOOTSTRAP_ADMIN_USERNAME=${process.env.KEYCLOAK_ADMIN ?? "admin"}`,
      "-e",
      `KC_BOOTSTRAP_ADMIN_PASSWORD=${process.env.KEYCLOAK_ADMIN_PASSWORD ?? "admin-e2e"}`,
      "-v",
      `${importDir}:/opt/keycloak/data/import:ro`,
      image,
      "start-dev",
      "--import-realm",
      "--hostname-strict=false",
    );
    if (run.status !== 0)
      throw new Error(`cannot start Keycloak: ${run.stderr}`);
    containerStarted = true;
    process.env.ERRTRAQ_KEYCLOAK_ISSUER = issuer;
    // The realm is imported before the HTTP port opens, so discovery means ready.
    const discovery = await until(
      "Keycloak discovery",
      async () => {
        const response = await fetch(
          `${issuer}/.well-known/openid-configuration`,
        );
        return response.ok
          ? ((await response.json()) as Record<string, unknown>)
          : undefined;
      },
      180_000,
    ).catch((error) => {
      throw new Error(
        `${error.message}\n--- Keycloak logs ---\n${docker("logs", container).stdout}`,
      );
    });
    if (discovery.issuer !== issuer)
      throw new Error(
        `Keycloak reports the issuer ${String(discovery.issuer)}, expected ${issuer}`,
      );

    const dataDir = join(workDir, "data");
    server = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "packages/cli/dist/bin.js",
        "dev",
        "--stack",
        "stacks/local-keycloak.ts",
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          ERRTRAQ_DATA_DIR: dataDir,
          ERRTRAQ_PORT: String(serverPort),
          ERRTRAQ_HOST: "127.0.0.1",
          ERRTRAQ_PUBLIC_URL: `http://127.0.0.1:${serverPort}`,
          ERRTRAQ_OIDC_ISSUER: issuer,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    server.stdout?.setEncoding("utf8").on("data", (c: string) => {
      output += c;
    });
    server.stderr?.setEncoding("utf8").on("data", (c: string) => {
      errors += c;
    });
    await until(
      `server startup: ${errors}`,
      async () => output.includes("Listening:") && output.includes("JWT:"),
      30_000,
    );
    const dsn = output.match(/^DSN: (.+)$/m)?.[1];
    const token = output.match(/^JWT: (.+)$/m)?.[1];
    const origin = output.match(/^Listening: (.+)$/m)?.[1];
    if (!dsn || !token || !origin)
      throw new Error(`unexpected startup output: ${output}`);
    await seed(dsn);
    await until(
      "seeded issues",
      async () => {
        const response = await fetch(
          `${origin}/api/0/projects/default/default/issues/`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        const rows = (await response.json()) as { count: string }[];
        return rows.length === 2 && rows.some((r) => r.count === "3");
      },
      30_000,
    );

    // The prebuilt UI with its shell rendered for Keycloak; the issuer joins connect-src by itself.
    process.env.ERRTRAQ_API_TARGET = origin;
    process.env.ERRTRAQ_PUBLIC_URL = `http://127.0.0.1:${serverPort}`;
    const uiDir = join(workDir, "ui");
    await cp(join(uiRoot, "dist"), uiDir, { recursive: true });
    await writeFile(
      join(uiDir, "index.html"),
      renderUiShell(await readFile(join(uiRoot, "dist/index.html"), "utf8"), {
        auth: "token",
        oidc: { issuer, clientId: "errtraq-ui" },
      }).html,
    );
    previewServer = await preview({
      root: uiRoot,
      build: { outDir: uiDir },
      preview: { host: "127.0.0.1", port: uiPort, strictPort: true },
      logLevel: "error",
    });
    process.env.ERRTRAQ_KEYCLOAK_UI_URL = uiOrigin;
    process.env.ERRTRAQ_KEYCLOAK_API_URL = origin;
    return teardown;
  } catch (error) {
    await teardown();
    throw error;
  }
}
