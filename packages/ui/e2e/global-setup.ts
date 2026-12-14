import { type ChildProcess, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  request as httpRequest,
} from "node:http";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createServer as createViteServer, preview } from "vite";
// Tooling, not the app: the e2e renders shells the way a deployment does.
import { renderUiShell, type UiSettings } from "../../core/src/ui-settings.ts";
import { type FakeGitHub, startFakeGitHub } from "./fake-github.ts";
import { type FakeIdp, startFakeIdp } from "./fake-idp.ts";
import { seed } from "./seed.mjs";

const repo = resolve(import.meta.dirname, "../../..");
const uiRoot = resolve(import.meta.dirname, "..");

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
  ms = 30_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * One prebuilt UI (`dist/`) with its shell rendered for `settings`, in a directory of its own, as
 * a deployment renders it: the variants differ only in `index.html`.
 */
async function uiVariant(directory: string, settings: UiSettings) {
  await cp(join(uiRoot, "dist"), directory, { recursive: true });
  const { html, rendered } = renderUiShell(
    await readFile(join(uiRoot, "dist/index.html"), "utf8"),
    settings,
  );
  if (!rendered) throw new Error("dist/index.html has no placeholders");
  await writeFile(join(directory, "index.html"), html);
  return directory;
}

/**
 * Starts `errtraq dev --stack stacks/local.ts` on a temporary data directory, seeds it with the
 * real Sentry SDK, and serves the built UI with `vite preview` (same-origin `/api/0` proxy, the
 * production CSP in force). Returns the teardown.
 */
export default function globalSetup(): Promise<() => Promise<void>> {
  return startUiHarness("full");
}

/**
 * The harness behind `globalSetup`. `plain` stops after the server, the seed and the plain UI:
 * no single sign-on, GitHub or proxy UIs and no Vite dev server, for a test that needs only an
 * isolated server.
 */
export async function startUiHarness(
  scope: "full" | "plain",
): Promise<() => Promise<void>> {
  const tmp = resolve(repo, ".agents-workspace/tmp");
  await mkdir(tmp, { recursive: true });
  const dataDir = await mkdtemp(join(tmp, "ui-e2e-"));
  let output = "";
  let errors = "";
  let closeIdp: (() => Promise<void>) | undefined;
  let closeGithub: (() => Promise<void>) | undefined;
  let childProcess: ChildProcess | undefined;
  let previewServer: Awaited<ReturnType<typeof preview>> | undefined;
  let ssoServer: Awaited<ReturnType<typeof preview>> | undefined;
  let githubUi: Awaited<ReturnType<typeof preview>> | undefined;
  let proxyUi: Awaited<ReturnType<typeof preview>> | undefined;
  let devUi: Awaited<ReturnType<typeof createViteServer>> | undefined;
  let signingProxy: HttpServer | undefined;
  let gatedProxy: HttpServer | undefined;
  const teardown = async () => {
    await previewServer?.close();
    await ssoServer?.close();
    await githubUi?.close();
    await proxyUi?.close();
    await devUi?.close();
    await new Promise((r) => (signingProxy ? signingProxy.close(r) : r(0)));
    await new Promise((r) => (gatedProxy ? gatedProxy.close(r) : r(0)));
    await closeIdp?.();
    await closeGithub?.();
    if (childProcess && childProcess.exitCode === null) {
      const exited = new Promise((r) => childProcess?.once("exit", r));
      childProcess.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
      if (childProcess.exitCode === null) childProcess.kill("SIGKILL");
    }
    await rm(dataDir, { recursive: true, force: true });
  };
  try {
    const idp: FakeIdp = await startFakeIdp(await freePort());
    closeIdp = () => idp.close();
    const serverPort = await freePort();
    const devUiPort = await freePort();
    // The GitHub sign-in: a fake GitHub, the token issuer's port and signing key, and the origin of
    // the UI build that signs in through it.
    const githubSecret = randomBytes(16).toString("hex");
    const github: FakeGitHub = await startFakeGitHub(
      await freePort(),
      githubSecret,
    );
    closeGithub = () => github.close();
    const issuerPort = await freePort();
    const githubUiPort = await freePort();
    const issuerUrl = `http://127.0.0.1:${issuerPort}`;
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const privateJwk = {
      ...privateKey.export({ format: "jwk" }),
      kid: "e2e-issuer",
      alg: "ES256",
      use: "sig",
    };
    const { d: _private, ...publicJwk } = privateJwk;
    const issuerKeyFile = join(dataDir, "issuer-signer.jwk");
    await writeFile(issuerKeyFile, JSON.stringify(privateJwk), { mode: 0o600 });
    const server: ChildProcess = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "packages/cli/dist/bin.js",
        "dev",
        "--stack",
        "stacks/local-oidc.ts",
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          ERRTRAQ_DATA_DIR: dataDir,
          ERRTRAQ_PORT: String(serverPort),
          ERRTRAQ_HOST: "127.0.0.1",
          // The key list builds DSNs from this origin, so the settings page shows a real one.
          ERRTRAQ_PUBLIC_URL: `http://127.0.0.1:${serverPort}`,
          ERRTRAQ_OIDC_ISSUER: idp.issuer,
          ERRTRAQ_DEV_UI_ORIGIN: `http://127.0.0.1:${devUiPort}`,
          ERRTRAQ_E2E_GITHUB_URL: github.url,
          ERRTRAQ_E2E_GITHUB_SECRET: githubSecret,
          ERRTRAQ_E2E_GITHUB_UI_ORIGIN: `http://127.0.0.1:${githubUiPort}`,
          ERRTRAQ_E2E_SEALING_KEY: randomBytes(32).toString("base64url"),
          ERRTRAQ_E2E_ISSUER_URL: issuerUrl,
          ERRTRAQ_E2E_ISSUER_PORT: String(issuerPort),
          ERRTRAQ_E2E_ISSUER_KEY_FILE: issuerKeyFile,
          ERRTRAQ_E2E_ISSUER_JWKS: JSON.stringify({ keys: [publicJwk] }),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    childProcess = server;
    server.stdout?.setEncoding("utf8").on("data", (c: string) => {
      output += c;
    });
    server.stderr?.setEncoding("utf8").on("data", (c: string) => {
      errors += c;
    });
    await until(
      `server startup: ${errors}`,
      async () => output.includes("Listening:") && output.includes("JWT:"),
    );
    const dsn = output.match(/^DSN: (.+)$/m)?.[1];
    const token = output.match(/^JWT: (.+)$/m)?.[1];
    const origin = output.match(/^Listening: (.+)$/m)?.[1];
    if (!dsn || !token || !origin)
      throw new Error(`unexpected startup output: ${output}`);
    await seed(dsn);
    // The bulk-events test sends its own events with this.
    process.env.ERRTRAQ_DSN = dsn;
    await until("seeded issues", async () => {
      const response = await fetch(
        `${origin}/api/0/projects/default/default/issues/`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      const rows = (await response.json()) as { count: string }[];
      return rows.length === 2 && rows.some((r) => r.count === "3");
    });
    // The Vite config reads this when preview() loads it.
    process.env.ERRTRAQ_API_TARGET = origin;
    process.env.ERRTRAQ_PUBLIC_URL = `http://127.0.0.1:${serverPort}`;
    const port = await freePort();
    previewServer = await preview({
      root: uiRoot,
      build: {
        outDir: await uiVariant(join(dataDir, "ui-plain"), { auth: "token" }),
      },
      preview: { host: "127.0.0.1", port, strictPort: true },
      logLevel: "error",
    });
    process.env.ERRTRAQ_UI_URL = `http://127.0.0.1:${port}`;
    if (scope === "plain") {
      process.env.ERRTRAQ_TOKEN = token;
      return teardown;
    }
    // The UI with single sign-on against the fake provider, served beside the plain one. The
    // production CSP, rendered with the provider's origin, is in force there too.
    const ssoDir = await uiVariant(join(dataDir, "ui-sso"), {
      auth: "token",
      oidc: { issuer: idp.issuer, clientId: "errtraq-ui" },
    });
    const ssoPort = await freePort();
    ssoServer = await preview({
      root: uiRoot,
      build: { outDir: ssoDir },
      preview: { host: "127.0.0.1", port: ssoPort, strictPort: true },
      logLevel: "error",
    });
    process.env.ERRTRAQ_SSO_UI_URL = `http://127.0.0.1:${ssoPort}`;
    process.env.ERRTRAQ_IDP_ISSUER = idp.issuer;
    // GitHub sign-in: the UI whose provider is the token issuer's /signin, on the origin the
    // stack lists in signin.uiOrigins.
    const githubDir = await uiVariant(join(dataDir, "ui-github"), {
      auth: "token",
      oidc: { issuer: `${issuerUrl}/signin`, clientId: "errtraq-ui" },
    });
    githubUi = await preview({
      root: uiRoot,
      build: { outDir: githubDir },
      preview: { host: "127.0.0.1", port: githubUiPort, strictPort: true },
      logLevel: "error",
    });
    process.env.ERRTRAQ_GITHUB_UI_URL = `http://127.0.0.1:${githubUiPort}`;
    // Proxy mode: no login page, behind a tiny signing proxy that plays the identity-aware proxy
    // (it adds a signed assertion header and forwards everything else).
    const proxyDir = await uiVariant(join(dataDir, "ui-proxy"), {
      auth: "proxy",
    });
    const proxyUiPort = await freePort();
    proxyUi = await preview({
      root: uiRoot,
      build: { outDir: proxyDir },
      preview: { host: "127.0.0.1", port: proxyUiPort, strictPort: true },
      logLevel: "error",
    });
    const signing = { enabled: true };
    // `gated` plays an ALB with a session: a navigation (anything but /api/) without the session
    // cookie gets one set (the sign-in round trip, collapsed) and a call to /api/0/ without it gets
    // the `deny` rule's bare 401.
    const makeProxy = (gated: boolean) =>
      createHttpServer((req, res) => {
        const headers: Record<string, string | string[] | undefined> = {
          ...req.headers,
          host: `127.0.0.1:${proxyUiPort}`,
        };
        delete headers["x-e2e-assertion"];
        const hasSession = /(?:^|;\s*)e2e-alb-session=1/.test(
          req.headers.cookie ?? "",
        );
        const isApi = (req.url ?? "").startsWith("/api/");
        if (gated && isApi && !hasSession) {
          res.writeHead(401, { "content-length": "0" });
          res.end();
          return;
        }
        if (signing.enabled) {
          const now = Math.floor(Date.now() / 1000);
          headers["x-e2e-assertion"] = idp.sign({
            iss: idp.issuer,
            aud: "errtraq-proxy",
            sub: "proxy-user",
            email: "proxy@example.test",
            name: "Proxy Tester",
            groups: ["errtraq-admins"],
            iat: now,
            exp: now + 300,
          });
        }
        const upstream = httpRequest(
          {
            host: "127.0.0.1",
            port: proxyUiPort,
            path: req.url,
            method: req.method,
            headers,
          },
          (response) => {
            const out = { ...response.headers };
            if (gated && !isApi && !hasSession)
              out["set-cookie"] = ["e2e-alb-session=1; Path=/"];
            res.writeHead(response.statusCode ?? 502, out);
            response.pipe(res);
          },
        );
        upstream.on("error", () => {
          res.writeHead(502);
          res.end();
        });
        req.pipe(upstream);
      });
    signingProxy = makeProxy(false);
    gatedProxy = makeProxy(true);
    const proxyPort = await freePort();
    await new Promise<void>((resolve) =>
      signingProxy?.listen(proxyPort, "127.0.0.1", resolve),
    );
    const gatedPort = await freePort();
    await new Promise<void>((resolve) =>
      gatedProxy?.listen(gatedPort, "127.0.0.1", resolve),
    );
    process.env.ERRTRAQ_PROXY_GATED_URL = `http://127.0.0.1:${gatedPort}`;
    process.env.ERRTRAQ_PROXY_UI_URL = `http://127.0.0.1:${proxyPort}`;
    process.env.ERRTRAQ_PROXY_DIRECT_URL = `http://127.0.0.1:${proxyUiPort}`;
    process.env.ERRTRAQ_TOKEN = token;
    // Load .env.development as the normal Vite dev command does; only the issuer's port
    // differs because this run uses a free port. The client ID comes from that file.
    const previousIssuer = process.env.VITE_ERRTRAQ_OIDC_ISSUER;
    process.env.VITE_ERRTRAQ_OIDC_ISSUER = `${origin}/_dev/oidc`;
    try {
      devUi = await createViteServer({
        root: uiRoot,
        logLevel: "error",
        server: { host: "127.0.0.1", port: devUiPort, strictPort: true },
      });
      await devUi.listen();
    } finally {
      if (previousIssuer === undefined)
        delete process.env.VITE_ERRTRAQ_OIDC_ISSUER;
      else process.env.VITE_ERRTRAQ_OIDC_ISSUER = previousIssuer;
    }
    process.env.ERRTRAQ_DEV_UI_URL = `http://127.0.0.1:${devUiPort}`;
    process.env.ERRTRAQ_DEV_ISSUER = `${origin}/_dev/oidc`;
    return teardown;
  } catch (error) {
    await teardown();
    throw error;
  }
}
