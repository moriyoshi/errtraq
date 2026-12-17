/**
 * Offline test support for the probes: a routing AWS `fetch`, a deployment fixture and a probe
 * context over them. Not a probe; imported by the `*.test.mjs` files only.
 */
import { createContext, loadConfig, throwawayJwk } from "./lib.mjs";

export const ACCOUNT = "123456789012";
export const REGION = "eu-west-1";
export const STACK = "errtraq-t1";
export const BUCKET = "errtraq-t1-20260101abcdef";

export const DEPLOYMENT = {
  name: STACK,
  functions: [
    { id: "api", roles: ["api"], http: ["api"] },
    { id: "ingest", roles: ["ingest"], http: ["ingest"] },
    { id: "consumer", roles: ["consumer"], http: [] },
    { id: "record", roles: ["record"], http: [] },
    { id: "cron", roles: ["cron"], http: [] },
  ],
  physicalQueues: { ingest: { fifo: false }, record: { fifo: true } },
  outputs: {
    api_url: "https://api.example.test/",
    ingest_url: "https://ingest.example.test/",
  },
};

export const AWS_ENV = {
  AWS_ACCESS_KEY_ID: "AKIATESTTESTTESTTEST",
  AWS_SECRET_ACCESS_KEY: "secret-access-key-value",
  AWS_SESSION_TOKEN: "session-token-value",
};

/**
 * A fetch that answers AWS calls. A route is `{ target?, action?, method?, path?, handle }`:
 * `target` matches the `x-amz-target` header, `action` the Query-protocol `Action`, `path` a
 * RegExp over the URL path. `handle(request)` returns an object (JSON body) or a string (XML),
 * or `{ status, body }`. The first matching route wins; no match answers 599.
 */
export function awsRouter(routes, log = []) {
  const fetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const method = (init.method ?? "GET").toUpperCase();
    const text = typeof init.body === "string" ? init.body : "";
    const form = new URLSearchParams(
      headers["content-type"]?.startsWith("application/x-www-form") ? text : "",
    );
    const json =
      headers["content-type"]?.includes("json") && text
        ? JSON.parse(text)
        : undefined;
    const request = {
      method,
      url,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      host: url.host,
      target: headers["x-amz-target"],
      action: form.get("Action") ?? undefined,
      form,
      json,
      headers,
    };
    log.push(request);
    for (const route of routes) {
      if (route.target && route.target !== request.target) continue;
      if (route.action && route.action !== request.action) continue;
      if (route.method && route.method !== method) continue;
      if (route.path && !route.path.test(request.path)) continue;
      if (route.host && !route.host.test(request.host)) continue;
      const result = await route.handle(request);
      if (result instanceof Response) return result;
      const { status = 200, body = result } = result?.status
        ? result
        : { body: result };
      return new Response(
        typeof body === "string" ? body : JSON.stringify(body ?? {}),
        { status },
      );
    }
    return new Response(
      JSON.stringify({
        message: `no route ${method} ${url.pathname} ${request.target ?? request.action ?? ""}`,
      }),
      { status: 599 },
    );
  };
  fetcher.log = log;
  return fetcher;
}

/** Wraps member rows into an IAM-style XML response: `xml("Foo", { Bar: [..] })`. */
export const xml = (action, result) =>
  `<${action}Response><${action}Result>${result}</${action}Result></${action}Response>`;
export const members = (items) =>
  items.map((item) => `<member>${item}</member>`).join("");
export const tag = (name, value) => `<${name}>${value}</${name}>`;

export async function testContext({
  flags = {},
  env = AWS_ENV,
  deps = {},
} = {}) {
  const lines = [];
  const privateJwk = {
    ...throwawayJwk(),
    kid: "test-kid",
    alg: "ES256",
    use: "sig",
  };
  const config = loadConfig(
    {
      stack: "stacks/test.ts",
      "tf-dir": "infra/generated/test",
      key: "test.jwk",
      org: "acme",
      project: "web",
      region: REGION,
      "run-id": "abc123",
      ...flags,
    },
    env,
  );
  let time = 1_800_000_000_000;
  const sleeps = [];
  const ctx = await createContext(config, {
    env,
    print: (line) => lines.push(line),
    deployment: async () => DEPLOYMENT,
    readKey: async () => privateJwk,
    mintToken: async (_ctx, { scopes, org }) =>
      `eyJ.${Buffer.from(JSON.stringify({ scopes, org })).toString("base64url")}.sig`,
    clock: {
      sleep: async (ms) => {
        sleeps.push(ms);
        time += ms;
      },
      now: () => time,
    },
    ...deps,
  });
  return { ctx, lines, sleeps, privateJwk, output: () => lines.join("\n") };
}
