import { describe, expect, it } from "vitest";
import { preflight, STRATEGIES } from "./preflight.mjs";

const all = { tool: () => true, context: () => true, nodes: () => null };
const run = (argv, env, probe = all) => preflight({ argv, env, probe });

describe("k8s-emulated preflight", () => {
  it("skips without a configured context and never falls back to the current one", () => {
    const result = run([], { ERRTRAQ_K8S_IMAGE_LOAD: "docker-shared" });
    expect(result.status).toBe("skip");
    expect(result.reason).toContain("ERRTRAQ_K8S_CONTEXT");
    expect(result.reason).toContain("ERRTRAQ_K8S_IMAGE_LOAD=docker-shared");
  });

  it("rejects an unknown strategy", () => {
    expect(() =>
      run([], { ERRTRAQ_K8S_CONTEXT: "c", ERRTRAQ_K8S_IMAGE_LOAD: "scp" }),
    ).toThrow(/Unknown image load strategy "scp"/);
    expect(() =>
      run(["--image-load", "toString"], { ERRTRAQ_K8S_CONTEXT: "c" }),
    ).toThrow(/Unknown/);
  });

  it("skips, not guesses, when the strategy is unset", () => {
    expect(run([], { ERRTRAQ_K8S_CONTEXT: "c" })).toMatchObject({
      status: "skip",
    });
  });

  it("skips when a tool is missing, naming it", () => {
    for (const missing of ["kubectl", "helm", "docker"]) {
      const result = run(
        [],
        { ERRTRAQ_K8S_CONTEXT: "c", ERRTRAQ_K8S_IMAGE_LOAD: "docker-shared" },
        {
          ...all,
          tool: (name) => name !== missing,
        },
      );
      expect(result).toMatchObject({ status: "skip" });
      expect(result.reason).toContain(missing);
    }
  });

  it("skips when the tool of the chosen strategy is missing, only for that strategy", () => {
    const probe = { ...all, tool: (name) => name !== "kind" && name !== "k3d" };
    for (const strategy of ["kind", "k3d"]) {
      const result = run(
        [],
        {
          ERRTRAQ_K8S_CONTEXT: `${strategy}-x`,
          ERRTRAQ_K8S_IMAGE_LOAD: strategy,
        },
        probe,
      );
      expect(result.status).toBe("skip");
      expect(result.reason).toContain(`${strategy} is unavailable`);
    }
    expect(
      run(
        [],
        { ERRTRAQ_K8S_CONTEXT: "c", ERRTRAQ_K8S_IMAGE_LOAD: "docker-shared" },
        probe,
      ).status,
    ).toBe("ready");
  });

  it("skips when the registry strategy has no registry or the context is unreachable", () => {
    expect(
      run([], { ERRTRAQ_K8S_CONTEXT: "c", ERRTRAQ_K8S_IMAGE_LOAD: "registry" })
        .reason,
    ).toContain("ERRTRAQ_K8S_REGISTRY");
    const result = run(
      [],
      { ERRTRAQ_K8S_CONTEXT: "c", ERRTRAQ_K8S_IMAGE_LOAD: "docker-shared" },
      {
        ...all,
        context: () => false,
      },
    );
    expect(result.status).toBe("skip");
    expect(result.reason).toContain('"c" is unreachable');
  });

  it("skips when no node can take pods, naming why", () => {
    const result = run(
      [],
      { ERRTRAQ_K8S_CONTEXT: "c", ERRTRAQ_K8S_IMAGE_LOAD: "docker-shared" },
      {
        ...all,
        nodes: () =>
          "no node can take new pods (n: node.kubernetes.io/disk-pressure)",
      },
    );
    expect(result.status).toBe("skip");
    expect(result.reason).toContain("disk-pressure");
  });

  it("is ready with flags overriding the environment", () => {
    const result = run(["--context", "kind-lane", "--image-load", "kind"], {
      ERRTRAQ_K8S_CONTEXT: "other",
      ERRTRAQ_K8S_IMAGE_LOAD: "docker-shared",
    });
    expect(result).toMatchObject({
      status: "ready",
      config: { context: "kind-lane", strategy: "kind", kindCluster: "lane" },
    });
    expect(
      run([], {
        ERRTRAQ_K8S_CONTEXT: "c",
        ERRTRAQ_K8S_IMAGE_LOAD: "registry",
        ERRTRAQ_K8S_REGISTRY: "reg.test/lane//",
      }).config.registry,
    ).toBe("reg.test/lane");
    expect(() => run(["--context"], {})).toThrow(/requires a value/);
  });

  it("documents every strategy", () => {
    expect(Object.keys(STRATEGIES)).toEqual([
      "docker-shared",
      "kind",
      "k3d",
      "registry",
    ]);
  });
});
