import { describe, expect, it } from "vitest";
import { main } from "./lib.mjs";
import {
  appStep,
  bindingChecks,
  caStep,
  databaseChecks,
  expiryStep,
  instanceChecks,
  probe,
  userChecks,
} from "./sql.mjs";
import {
  dataOf,
  PROJECT,
  REGION,
  routerFetch,
  testContext,
} from "./testing.mjs";

const flags = { "sql-instance": "my-inst", stack: "gcp-g8sql" };
const instance = (over = {}) => ({
  databaseVersion: "POSTGRES_17",
  state: "RUNNABLE",
  region: REGION,
  ipAddresses: [
    { type: "PRIMARY", ipAddress: "34.1.2.3" },
    { type: "PRIVATE", ipAddress: "10.9.8.7" },
  ],
  settings: {
    tier: "db-f1-micro",
    edition: "ENTERPRISE",
    databaseFlags: [{ name: "cloudsql.iam_authentication", value: "on" }],
    backupConfiguration: { enabled: false },
    ipConfiguration: {
      serverCaMode: "GOOGLE_MANAGED_INTERNAL_CA",
      ipv4Enabled: true,
      privateNetwork: "projects/x/global/networks/n",
      authorizedNetworks: [],
    },
    ...over,
  },
});
const sa = (fn) => `gcp-g8sql-${fn}@${PROJECT}.iam.gserviceaccount.com`;
const FNS = ["ingest", "api", "consumer", "record", "cron", "bootstrap"];

describe("sql instance checks", () => {
  const make = (body) =>
    routerFetch([["GET", /instances\/my-inst$/, () => ({ body })]]);
  it("passes the designed instance for both variants", async () => {
    for (const variant of ["socket", "private-ip"]) {
      const t = await testContext({
        fetch: make(instance()),
        flags: { ...flags, variant },
      });
      await instanceChecks(t.ctx);
      expect(t.ctx.report.summary().fail).toBe(0);
      expect(t.output()).toContain(
        "server CA mode: GOOGLE_MANAGED_INTERNAL_CA",
      );
      expect(t.output()).toContain("edition ENTERPRISE");
      expect(t.output()).not.toContain("10.9.8.7");
    }
  });
  it("fails on backups, authorized networks, a missing flag and a larger tier", async () => {
    const t = await testContext({
      fetch: make(
        instance({
          tier: "db-custom-2-7680",
          databaseFlags: [],
          backupConfiguration: { enabled: true },
          ipConfiguration: {
            ipv4Enabled: true,
            authorizedNetworks: [{ value: "0.0.0.0/0" }],
          },
        }),
      ),
      flags,
    });
    await instanceChecks(t.ctx);
    expect(t.ctx.report.summary().fail).toBe(4);
  });
  it("variant B needs a private address", async () => {
    const t = await testContext({
      fetch: make({ ...instance(), ipAddresses: [{ type: "PRIMARY" }] }),
      flags: { ...flags, variant: "private-ip" },
    });
    await instanceChecks(t.ctx);
    expect(t.output()).toContain("FAIL variant B");
  });
  it("requires the instance name", async () => {
    const t = await testContext({ fetch: make({}), flags: {} });
    await expect(instanceChecks(t.ctx)).rejects.toThrow(
      "ERRTRAQ_GCP_SQL_INSTANCE",
    );
  });
});

describe("sql users and databases", () => {
  it("wants one IAM user per function and no stray one", async () => {
    const users = (names) => ({
      items: [
        { name: "postgres", type: "BUILT_IN" },
        ...names.map((name) => ({ name, type: "CLOUD_IAM_SERVICE_ACCOUNT" })),
      ],
    });
    const run = async (names) => {
      const t = await testContext({
        fetch: routerFetch([["GET", /users$/, () => ({ body: users(names) })]]),
        flags,
      });
      await userChecks(t.ctx);
      return t.ctx.report.summary().fail;
    };
    const good = FNS.map((fn) => sa(fn).replace(".gserviceaccount.com", ""));
    expect(await run(good)).toBe(0);
    expect(await run(good.slice(1))).toBe(1);
    expect(await run([...good, `other@${PROJECT}.iam`])).toBe(1);
  });
  it("checks the application database", async () => {
    const t = await testContext({
      fetch: routerFetch([
        [
          "GET",
          /databases$/,
          () => ({ body: { items: [{ name: "errtraq" }] } }),
        ],
      ]),
      flags,
    });
    await databaseChecks(t.ctx);
    expect(t.ctx.report.summary().fail).toBe(0);
  });
});

describe("sql bindings", () => {
  const condition = {
    expression: `resource.name == 'projects/${PROJECT}/instances/my-inst' && resource.type == 'sqladmin.googleapis.com/Instance'`,
  };
  const policy = ({ client = true, drop, bare } = {}) => ({
    bindings: [
      ...FNS.filter((fn) => fn !== drop).map((fn) => ({
        role: "roles/cloudsql.instanceUser",
        members: [`serviceAccount:${sa(fn)}`],
        condition: fn === bare ? undefined : condition,
      })),
      ...(client
        ? FNS.map((fn) => ({
            role: "roles/cloudsql.client",
            members: [`serviceAccount:${sa(fn)}`],
            condition,
          }))
        : []),
    ],
  });
  const run = async (body, variant) => {
    const t = await testContext({
      fetch: routerFetch([["POST", /getIamPolicy/, () => ({ body })]]),
      flags: { ...flags, variant },
    });
    await bindingChecks(t.ctx);
    return t;
  };
  it("accepts the conditioned grants and distinguishes the variants", async () => {
    expect((await run(policy(), "socket")).ctx.report.summary().fail).toBe(0);
    expect(
      (await run(policy({ client: false }), "private-ip")).ctx.report.summary()
        .fail,
    ).toBe(0);
    expect(
      (await run(policy({ client: false }), "socket")).ctx.report.summary()
        .fail,
    ).toBe(1);
    expect((await run(policy(), "private-ip")).ctx.report.summary().fail).toBe(
      1,
    );
  });
  it("fails on a missing or unconditioned login grant and on a Cloud SQL role of the push account", async () => {
    expect(
      (await run(policy({ drop: "api" }), "socket")).ctx.report.summary().fail,
    ).toBe(1);
    expect(
      (await run(policy({ bare: "cron" }), "socket")).ctx.report.summary().fail,
    ).toBe(1);
    const withPush = policy();
    withPush.bindings.push({
      role: "roles/cloudsql.client",
      members: [
        `serviceAccount:gcp-g8sql-push@${PROJECT}.iam.gserviceaccount.com`,
      ],
    });
    expect((await run(withPush, "socket")).ctx.report.summary().fail).toBe(1);
  });
});

describe("sql server CA", () => {
  const settings = (over = {}) => ({
    serverCaCert: {
      cert: "-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----\n",
    },
    dnsName: "abc.def.sql.goog",
    ipAddresses: [{ type: "PRIVATE", ipAddress: "10.9.8.7" }],
    ...over,
  });
  const run = async (body, mode = "GOOGLE_MANAGED_INTERNAL_CA") => {
    const written = new Map();
    const t = await testContext({
      fetch: routerFetch([
        ["GET", /connectSettings$/, () => ({ body })],
        [
          "GET",
          /instances\/my-inst$/,
          () => ({
            body: instance({ ipConfiguration: { serverCaMode: mode } }),
          }),
        ],
      ]),
      flags,
      deps: { writeState: async (path, text) => written.set(path, text) },
    });
    await caStep(t.ctx);
    return { t, written };
  };
  it("pins a per-instance CA without a server name and never prints the address", async () => {
    const { t, written } = await run(settings());
    expect(t.ctx.report.summary().fail).toBe(0);
    const env = [...written].find(([path]) => path.endsWith("sql.env"))?.[1];
    expect(env).toContain("ERRTRAQ_GCP_SQL_PRIVATE_IP=10.9.8.7");
    expect(env).toContain("unset ERRTRAQ_GCP_SQL_SERVER_NAME");
    expect(t.output()).not.toContain("10.9.8.7");
  });
  it("uses the DNS name with a shared CA", async () => {
    const { written } = await run(
      settings({ dnsName: "abc.def.sql.goog." }),
      "GOOGLE_MANAGED_CAS_CA",
    );
    const env = [...written].find(([path]) => path.endsWith("sql.env"))?.[1];
    expect(env).toContain("ERRTRAQ_GCP_SQL_SERVER_NAME=abc.def.sql.goog\n");
  });
  it("fails for a shared CA without a DNS name and for a missing certificate", async () => {
    const { t } = await run(settings({ dnsName: "" }), "GOOGLE_MANAGED_CAS_CA");
    expect(t.output()).toContain("FAIL shared server CA without a DNS name");
    const bad = await run({});
    expect(bad.t.ctx.report.summary().fail).toBe(1);
    expect(bad.written.size).toBe(0);
  });
});

describe("sql application level steps", () => {
  const secret = {
    payload: {
      data: dataOf({
        dsn: "https://pk@ingest.example.test/7",
      }),
    },
  };
  const world = (failFrom) => {
    let sentAt = 0;
    const events = [];
    return routerFetch([
      ["GET", /secretmanager/, () => ({ body: secret })],
      [
        "GET",
        /services\/gcp-g8sql-(\w+)$/,
        (_u, _i, m) => ({
          body: { uri: `https://${m[1]}.run.test` },
        }),
      ],
      [
        "POST",
        /ingest\.run\.test/,
        (_u, init) => {
          sentAt++;
          const text = String(init.body).match(/"message":"([^"]+)"/)?.[1];
          if (failFrom === undefined || sentAt < failFrom) events.push(text);
          return { status: 200 };
        },
      ],
      [
        "GET",
        /api\.run\.test/,
        (_u, init) => {
          // A token stops working once a later event has been sent, like the one-hour JWT
          // expiring mid-soak.
          const token = String(new Headers(init.headers).get("authorization"));
          if (!issuedAt.has(token)) issuedAt.set(token, sentAt);
          if (issuedAt.get(token) < sentAt) return { status: 401 };
          return { body: events.map((title) => ({ title, count: "1" })) };
        },
      ],
    ]);
  };
  const issuedAt = new Map();
  let minted = 0;
  const ctxFor = (fetch, extra = {}) =>
    testContext({
      fetch,
      flags: { ...flags, ...extra },
      env: {},
      deps: { mintToken: async () => `api-token-${++minted}` },
    });
  it("reads an event back through ingest, consumer and API", async () => {
    const t = await ctxFor(world());
    t.ctx.config.stack = "gcp-g8sql";
    await appStep(t.ctx);
    expect(t.output()).toContain("PASS the OIDC push delivered");
  });
  it("keeps going past the token lifetime and reports a round that fails", async () => {
    const good = await ctxFor(world(), { minutes: "65", interval: "600" });
    await expiryStep(good.ctx);
    expect(good.ctx.report.summary().fail).toBe(0);
    expect(good.output()).toContain("round 0");
    expect(good.output()).toContain("PASS every event over 65 minutes");
    const bad = await ctxFor(world(3), { minutes: "65", interval: "600" });
    await expiryStep(bad.ctx);
    expect(bad.ctx.report.summary().fail).toBe(1);
  });
});

it("loads an outputs file only when a selected step needs it", async () => {
  const fetch = routerFetch([
    ["GET", /instances\/my-inst$/, () => ({ body: instance() })],
    [
      "GET",
      /secretmanager/,
      () => ({
        body: {
          payload: {
            data: dataOf({ dsn: "https://pk@ingest.example.test/7" }),
          },
        },
      }),
    ],
  ]);
  const args = [
    "--project",
    PROJECT,
    "--region",
    REGION,
    "--sql-instance",
    "my-inst",
    "--outputs",
    ".agents-workspace/tmp/nonexistent-g8-outputs",
    "--only",
  ];
  const lines = [];
  const deps = {
    fetch,
    print: (line) => lines.push(line),
    auth: { accessToken: async () => "" },
    mintToken: async () => "token",
  };
  expect(await main([probe], [...args, "instance"], {}, deps)).toBe(0);
  expect(
    await main(
      [probe],
      [
        "--project",
        PROJECT,
        "--region",
        REGION,
        "--sql-instance",
        "my-inst",
        "--only",
        "instance",
      ],
      {},
      deps,
    ),
  ).toBe(0);
  expect(await main([probe], [...args, "expiry"], {}, deps)).toBe(1);
  expect(lines.join("\n")).toContain("Cannot read the Terraform outputs file");
});
