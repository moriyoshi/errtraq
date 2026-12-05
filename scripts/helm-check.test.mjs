import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { assertRoleUsers } from "./helm-role-users.mjs";
import { parseYaml, parseYamlDocuments } from "./helm-yaml.mjs";

describe("helm chart checks", () => {
  // Offline: `helm lint` and `helm template` only. Without helm the script prints SKIP.
  it("lints, renders, asserts, matches the goldens and catches the mutations", () => {
    const result = spawnSync(process.execPath, ["scripts/helm-check.mjs"], {
      encoding: "utf8",
    });
    if (result.stdout.startsWith("SKIP:")) {
      console.log(result.stdout.trim());
      return;
    }
    expect(result.stdout + result.stderr).toContain("helm checks passed");
    expect(result.status).toBe(0);
  }, 120_000);
});

describe("chart yaml reader", () => {
  it("reads block and flow collections, quoted keys and documents", () => {
    expect(
      parseYaml(
        [
          "# comment",
          "a:",
          "  - x: 1",
          '    "y z": [1, "two", three]',
          "  - { k: v, n: [] }",
          "b: {}",
          "c:",
          "- plain",
          'd: "quoted: text"',
        ].join("\n"),
      ),
    ).toEqual({
      a: [
        { x: 1, "y z": [1, "two", "three"] },
        { k: "v", n: [] },
      ],
      b: {},
      c: ["plain"],
      d: "quoted: text",
    });
    expect(parseYamlDocuments("---\na: 1\n---\nb: 2\n")).toEqual([
      { a: 1 },
      { b: 2 },
    ]);
  });
  it("refuses constructs it does not implement", () => {
    expect(() => parseYaml("a: |\n  text")).toThrow();
  });
});

describe("per-role database users in the rendered chart", () => {
  const podOf = (item) => item.spec.template;
  const pod = (name, component, env) => ({
    kind: "Deployment",
    metadata: { name },
    spec: {
      template: {
        metadata: { labels: { "app.kubernetes.io/component": component } },
        spec: { containers: [{ env }] },
      },
    },
  });
  const literal = (name, value) => ({ name, value });
  const secret = (name) => ({
    name,
    valueFrom: { secretKeyRef: { name: "s", key: name } },
  });
  const values = { bootstrap: { workload: "bootstrap" } };
  const check = (pods) => assertRoleUsers({ pods, podOf, values });
  for (const [engine, prefix] of [
    ["PostgreSQL", "ERRTRAQ_POSTGRES_SECRET"],
    ["MySQL", "ERRTRAQ_MYSQL_SECRET"],
  ]) {
    describe(engine, () => {
      const good = () => [
        pod("ingest", "ingest", [
          literal(`${prefix}_INGEST`, "URL_INGEST"),
          secret("URL_INGEST"),
        ]),
        pod("api", "api", [
          literal(`${prefix}_API`, "URL_API"),
          secret("URL_API"),
        ]),
        pod("bootstrap", "bootstrap", [
          literal(prefix, "URL"),
          literal(`${prefix}_INGEST`, "URL_INGEST"),
          literal(`${prefix}_API`, "URL_API"),
          secret("URL"),
          secret("URL_INGEST"),
          secret("URL_API"),
        ]),
      ];
      it("accepts each pod on its own credential and the bootstrap pod on all", () => {
        expect(check(good())).toEqual([]);
      });
      it("rejects a role pod that also holds the shared identifier", () => {
        const pods = good();
        pods[0].spec.template.spec.containers[0].env.push(
          literal(prefix, "URL"),
        );
        expect(check(pods).join("\n")).toContain(
          "holds a role database credential and the shared one",
        );
      });
      it("rejects a role pod that receives the shared Secret key", () => {
        const pods = good();
        pods[0].spec.template.spec.containers[0].env.push(secret("URL"));
        expect(check(pods).join("\n")).toContain(
          "receives the shared database Secret key URL",
        );
      });
      it("rejects a role pod that holds another role's credential", () => {
        const pods = good();
        pods[0].spec.template.spec.containers[0].env.push(
          literal(`${prefix}_API`, "URL_API"),
        );
        expect(check(pods).join("\n")).toContain(
          "holds several role database credentials",
        );
      });
      it("rejects a bootstrap pod that lacks a role credential", () => {
        const pods = good();
        const env = pods[2].spec.template.spec.containers[0].env;
        env.splice(
          env.findIndex((e) => e.name === `${prefix}_API`),
          1,
        );
        expect(check(pods).join("\n")).toContain(
          `the bootstrap pod lacks ${prefix}_API`,
        );
      });
    });
  }
  it("does not let one engine's credentials excuse another's", () => {
    // MySQL role credentials on a pod that also holds the PostgreSQL shared one: no conflict,
    // each engine is judged on its own names.
    const pods = [
      pod("ingest", "ingest", [
        literal("ERRTRAQ_MYSQL_SECRET_INGEST", "URL_INGEST"),
        literal("ERRTRAQ_POSTGRES_SECRET", "PG"),
      ]),
    ];
    expect(check(pods)).toEqual([]);
  });
});
