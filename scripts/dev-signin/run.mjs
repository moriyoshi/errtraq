// Local sign-in development mode: Errtraq, a fake GitHub or Google beside it, and the UI dev
// server (HMR) wired to sign in through the token issuer's /signin. Offline, loopback only.
//
//   pnpm dev:signin [--provider github|google|both] [--port <ui port>]
//
// Run `pnpm build` first (the package script does). Ctrl-C stops everything.
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFakeGitHub, startFakeGoogle } from "./fake-providers.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const uiRoot = join(repo, "packages/ui");

export function parseArgs(argv) {
  const options = { provider: "github", port: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.split("=", 2);
    const value = () => inline ?? argv[++i];
    if (flag === "--provider") options.provider = value();
    else if (flag === "--port") options.port = Number(value());
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!["github", "google", "both"].includes(options.provider))
    throw new Error("--provider must be github, google or both");
  if (
    options.port !== undefined &&
    !(
      Number.isInteger(options.port) &&
      options.port > 0 &&
      options.port < 65536
    )
  )
    throw new Error("--port must be a port number");
  return options;
}

async function freePort(preferred) {
  return await new Promise((done, fail) => {
    const server = createServer();
    server.once("error", (error) =>
      preferred ? freePort().then(done, fail) : fail(error),
    );
    server.listen(preferred ?? 0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? done(address.port)
          : fail(new Error("no port")),
      );
    });
  });
}

async function until(label, fn, ms = 60_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function main() {
  const { provider, port: wantedUiPort } = parseArgs(process.argv.slice(2));
  const dataDir = join(repo, ".errtraq", `dev-signin-${provider}`);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  // Secrets are new on every run; none of them is ever printed.
  const clientSecret = randomBytes(16).toString("hex");
  const sealingKey = randomBytes(32).toString("base64url");
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const privateJwk = {
    ...privateKey.export({ format: "jwk" }),
    kid: "dev-signin-issuer",
    alg: "ES256",
    use: "sig",
  };
  const { d: _private, ...publicJwk } = privateJwk;
  const issuerKeyFile = join(dataDir, "issuer-signer.jwk");
  await writeFile(issuerKeyFile, JSON.stringify(privateJwk), { mode: 0o600 });

  // One fake per provider; the same client secret for both, which is only a local convenience.
  const fakes = {
    ...(provider === "google"
      ? {}
      : { github: await startFakeGitHub({ clientSecret }) }),
    ...(provider === "github"
      ? {}
      : {
          google: await startFakeGoogle({
            clientId: "fake-local-dev.apps.googleusercontent.com",
            clientSecret,
          }),
        }),
  };
  const fake = {
    close: () => Promise.all(Object.values(fakes).map((f) => f.close())),
  };
  const serverPort = await freePort();
  const issuerPort = await freePort();
  const uiPort = await freePort(wantedUiPort ?? 5173);
  if (wantedUiPort && uiPort !== wantedUiPort)
    console.warn(`Port ${wantedUiPort} is busy; using ${uiPort}.`);
  const uiOrigin = `http://127.0.0.1:${uiPort}`;
  const issuerUrl = `http://127.0.0.1:${issuerPort}`;
  const apiOrigin = `http://127.0.0.1:${serverPort}`;

  let output = "";
  let errors = "";
  const server = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "packages/cli/dist/bin.js",
      "dev",
      "--stack",
      "stacks/local-signin.ts",
    ],
    {
      cwd: repo,
      env: {
        ...process.env,
        ERRTRAQ_DATA_DIR: dataDir,
        ERRTRAQ_PORT: String(serverPort),
        ERRTRAQ_HOST: "127.0.0.1",
        ERRTRAQ_PUBLIC_URL: apiOrigin,
        ERRTRAQ_DEV_SIGNIN_PROVIDER: provider,
        ERRTRAQ_DEV_SIGNIN_GITHUB_URL: fakes.github?.url ?? "",
        ERRTRAQ_DEV_SIGNIN_GOOGLE_URL: fakes.google?.url ?? "",
        ERRTRAQ_DEV_SIGNIN_CLIENT_SECRET: clientSecret,
        ERRTRAQ_DEV_SIGNIN_SEALING_KEY: sealingKey,
        ERRTRAQ_DEV_SIGNIN_UI_ORIGIN: uiOrigin,
        ERRTRAQ_DEV_SIGNIN_ISSUER_URL: issuerUrl,
        ERRTRAQ_DEV_SIGNIN_ISSUER_PORT: String(issuerPort),
        ERRTRAQ_DEV_SIGNIN_ISSUER_KEY_FILE: issuerKeyFile,
        ERRTRAQ_DEV_SIGNIN_ISSUER_JWKS: JSON.stringify({ keys: [publicJwk] }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  server.stdout.setEncoding("utf8").on("data", (c) => {
    output += c;
  });
  server.stderr.setEncoding("utf8").on("data", (c) => {
    errors += c;
  });

  let vite;
  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    console.log("\nStopping...");
    await vite?.close().catch(() => {});
    await fake.close().catch(() => {});
    if (server.exitCode === null) {
      const exited = new Promise((r) => server.once("exit", r));
      server.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
      if (server.exitCode === null) server.kill("SIGKILL");
    }
    process.exit(code);
  };
  process.on("SIGINT", () => stop(0));
  process.on("SIGTERM", () => stop(0));
  server.once("exit", (code) => {
    if (!stopping) {
      // The log may hold a bearer token (the JWT line); never echo it.
      const redacted = (output + errors).replace(
        /^JWT: .*$/gm,
        "JWT: <hidden>",
      );
      console.error(`errtraq dev exited (${code}):\n${redacted}`);
      stop(1);
    }
  });

  try {
    await until(
      "server startup",
      async () => output.includes("Listening:") && output.includes("JWT:"),
    );
    const dsn = output.match(/^DSN: (.+)$/m)?.[1];
    if (!dsn) throw new Error("errtraq dev printed no DSN");
    await until(
      "token issuer",
      async () =>
        (await fetch(`${issuerUrl}/signin/.well-known/openid-configuration`))
          .ok,
    );
    const { seed } = await import(
      pathToFileURL(join(uiRoot, "e2e/seed.mjs")).href
    );
    await seed(dsn);

    // Vite lives in the UI package; resolve it from there. Variables already set win over its
    // .env files, so the UI signs in through the token issuer instead of the dev issuer.
    Object.assign(process.env, {
      VITE_ERRTRAQ_OIDC_ISSUER: `${issuerUrl}/signin`,
      VITE_ERRTRAQ_OIDC_CLIENT_ID: "errtraq-ui",
      ERRTRAQ_API_TARGET: apiOrigin,
    });
    const viteEntry = createRequire(join(uiRoot, "package.json")).resolve(
      "vite",
    );
    const { createServer: createViteServer } = await import(
      pathToFileURL(viteEntry).href
    );
    vite = await createViteServer({
      root: uiRoot,
      logLevel: "warn",
      server: { host: "127.0.0.1", port: uiPort, strictPort: true },
    });
    await vite.listen();

    const names = { github: "GitHub", google: "Google" };
    const label = provider === "both" ? "GitHub and Google" : names[provider];
    const fakeLines = Object.entries(fakes)
      .map(([name, f]) => `  ${`Fake ${names[name]}:`.padEnd(16)}${f.url}`)
      .join("\n");
    const accountLines = Object.entries(fakes)
      .flatMap(([name, f]) =>
        f.accounts.map(
          (a) =>
            `  - ${provider === "both" ? `${names[name]}: ` : ""}${a.login ?? a.email}: ${a.note}`,
        ),
      )
      .join("\n");
    console.log(`
Errtraq local sign-in development (${label}, fake provider${provider === "both" ? "s" : ""}, offline)

  UI:             ${uiOrigin}
${fakeLines}
  Token issuer:   ${issuerUrl}/signin
  Errtraq API:    ${apiOrigin}

Open the UI and press ${provider === "both" ? "Sign in with GitHub or Sign in with Google" : `Sign in with ${provider === "google" ? "Google" : "GitHub"}`}. The fake provider shows an account chooser:
${accountLines}
  - Cancel: returns access_denied, to check the error rendering

Seeded a few issues so the signed-in pages have content. The UI reloads on edits.
Press Ctrl-C to stop everything.`);
  } catch (error) {
    const redacted = (output + errors).replace(/^JWT: .*$/gm, "JWT: <hidden>");
    console.error(
      `${error instanceof Error ? error.message : error}\n${redacted}`,
    );
    await stop(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
