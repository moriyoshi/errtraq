import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Miniflare } from "miniflare";
import { startFakeMysql } from "../packages/adapters/store-sql/src/test-support/fake-mysql-server.ts";

/**
 * The MySQL store on Workers through Hyperdrive: the real ingest Worker of `stacks/cloudflare-hyperdrive.ts`
 * (built as `errtraq build` does, with `nodejs_compat`) runs in workerd with a Hyperdrive binding that
 * Miniflare points at a fake MySQL server. A request for an unknown project key must reach the database
 * through mysql2 over the binding and be refused with no session statement and no named lock.
 * Needs the workspace built (`pnpm build`), like the generated-root checks.
 */
export async function hyperdriveSmoke() {
  const { buildStack } = await import(
    pathToFileURL(resolve("packages/cli/dist/build.js")).href
  );
  const { deriveDeployment } = await import(
    pathToFileURL(resolve("packages/core/dist/index.js")).href
  );
  const stack = (
    await import(pathToFileURL(resolve("stacks/cloudflare-hyperdrive.ts")).href)
  ).default;
  const output = resolve(".agents-workspace/tmp/workers-smoke-hyperdrive");
  await buildStack(
    stack,
    process.cwd(),
    output,
    resolve("stacks/cloudflare-hyperdrive.ts"),
  );
  const fn = deriveDeployment(stack).functions.find(
    (item) => item.id === "ingest",
  );
  const named = (type) =>
    Object.fromEntries(
      fn.platformBindings
        .filter((item) => item.binding.platformType === type)
        .map((item) => [item.binding.name, item.binding.name]),
    );
  const fake = await startFakeMysql(() => ({
    kind: "rows",
    columns: ["data"],
    rows: [],
  }));
  let mf;
  try {
    mf = new Miniflare({
      modules: true,
      scriptPath: resolve(output, "ingest/index.mjs"),
      compatibilityDate: "2026-01-01",
      compatibilityFlags: ["nodejs_compat"],
      bindings: Object.fromEntries(
        fn.envBindings.map((item) => [
          item.binding.name,
          typeof item.binding.value === "string"
            ? item.binding.value
            : "shared",
        ]),
      ),
      hyperdrives: {
        ERRTRAQ_STORE_HYPERDRIVE: `mysql://errtraq:secret@127.0.0.1:${fake.port}/errtraq`,
      },
      d1Databases: named("d1"),
      r2Buckets: Object.keys(named("r2")),
      queueProducers: named("queue"),
    });
    const response = await mf.dispatchFetch(
      "http://localhost/api/1/envelope/?sentry_key=unknown&sentry_version=7",
      { method: "POST", body: "{}" },
    );
    const text = fake.statements.join("\n").toLowerCase();
    if (
      ![401, 403, 404].includes(response.status) ||
      fake.logins.length === 0 ||
      !text.includes("select") ||
      /\bset\s+(session|@@|transaction)|get_lock/.test(text)
    )
      throw new Error(
        `Hyperdrive smoke failed: HTTP ${response.status}; logins ${JSON.stringify(fake.logins)}; statements ${JSON.stringify(fake.statements)}`,
      );
    console.log(
      `PASS workerd runs the built MySQL Worker (nodejs_compat, mysql2 with disableEval) through a Hyperdrive binding: HTTP ${response.status} after ${fake.statements.length} statement(s) as ${fake.logins[0].user}, no session statement`,
    );
  } finally {
    await mf?.dispose();
    await fake.close();
  }
}
