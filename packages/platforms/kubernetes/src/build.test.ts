import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveStack } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import kubernetesStack from "../../../../stacks/kubernetes.ts";
import {
  kubernetesArchiveDockerfile,
  kubernetesDockerfile,
  kubernetesEntrySource,
} from "./build.js";
import { MARKER_FILE, writeKubernetesRelease } from "./generate.js";

describe("entry source and image", () => {
  it("builds an entry that hands the plan to runRole", () => {
    const source = kubernetesEntrySource({
      stackName: "s",
      plan: "{selections:[]}",
      specs: ["@moriyoshi/errtraq-store-sql/postgres"],
      kinds: { store: "store" },
      roles: ["cron"],
      http: [],
      timeoutMs: 30000,
      bootstrapPolicy: {},
      indexed: true,
    });
    expect(source).toContain(
      'import * as m0 from "@moriyoshi/errtraq-store-sql/postgres"',
    );
    expect(source).toContain("await runRole(");
    expect(source).toContain("createSubjectIndex:createParquetSubjectIndex");
    expect(source).not.toContain("process.env.PORT");
  });
  it("builds a non-root image with no entrypoint, volume or healthcheck", () => {
    const text = kubernetesDockerfile({
      functionIds: ["api", "cron"],
      ui: "ui/site",
    });
    expect(text).toContain(
      "COPY --chown=node:node api/index.mjs /app/api/index.mjs",
    );
    expect(text).toContain("COPY --chown=node:node ui/site /app/ui");
    expect(text).toContain("USER node");
    expect(text).not.toMatch(/^(VOLUME|HEALTHCHECK|ENTRYPOINT)/m);
    expect(text).not.toMatch(/FROM .*:latest/);
  });
});

describe("the archive image (K-D6)", () => {
  it("imports the DuckDB engine in the entry of an engine workload only", () => {
    const options = {
      stackName: "s",
      plan: "{selections:[]}",
      specs: [],
      kinds: {},
      roles: ["archive"],
      http: [],
      timeoutMs: 1,
      bootstrapPolicy: {},
      indexed: false,
    };
    expect(
      kubernetesEntrySource({ ...options, archiveEngine: true }),
    ).toContain(
      'import * as duckdbEngine from "@moriyoshi/errtraq-archive-iceberg/duckdb"',
    );
    expect(
      kubernetesEntrySource({ ...options, archiveEngine: true }),
    ).toContain("archiveEngine:duckdbEngine.create");
    expect(kubernetesEntrySource(options)).not.toContain("duckdb");
  });
  it("bakes the extensions at build time and never installs them at run time", () => {
    const text = kubernetesArchiveDockerfile({
      functionIds: ["archive", "api"],
      ui: "ui/site",
      duckdbNodeApiVersion: "9.9.9",
      extensionDirectory: "/opt/errtraq/duckdb-extensions",
      extensionScript: "duckdb-extensions.mjs",
    });
    expect(text).toContain("@duckdb/node-api@9.9.9");
    expect(text).toMatch(
      /RUN mkdir -p \/opt\/errtraq\/duckdb-extensions && node duckdb-extensions.mjs install && node duckdb-extensions.mjs load/,
    );
    expect(text).toContain(
      "COPY --chown=node:node archive/index.mjs /app/archive/index.mjs",
    );
    expect(text).toContain("USER node");
    expect(text).not.toMatch(/^(VOLUME|HEALTHCHECK|ENTRYPOINT)/m);
    // The install steps run before USER node: the image's extension directory is root-owned and read only to the pod.
    expect(text.indexOf("install")).toBeLessThan(text.indexOf("USER node"));
  });
});

describe("writing the release files", () => {
  const generate = { imageDigest: `sha256:${"b".repeat(64)}` };
  it("writes values and README with a marker, and refreshes them in place", async () => {
    const directory = await mkdtemp(join(tmpdir(), "errtraq-k8s-gen-"));
    try {
      const stack = resolveStack(kubernetesStack);
      const written = await writeKubernetesRelease({
        directory,
        stack,
        generate,
      });
      expect(written).toEqual(["README.md", "values.generated.yaml"]);
      expect(
        await readFile(join(directory, "values.generated.yaml"), "utf8"),
      ).toContain(`sha256:${"b".repeat(64)}`);
      expect(
        JSON.parse(await readFile(join(directory, MARKER_FILE), "utf8")),
      ).toMatchObject({
        generator: "errtraq",
        platform: "kubernetes",
        stack: "errtraq-k8s",
      });
      await writeKubernetesRelease({ directory, stack });
      expect(
        await readFile(join(directory, "values.generated.yaml"), "utf8"),
      ).toContain('digest: ""');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("refuses foreign files, a missing marker and a symbolic link", async () => {
    const directory = await mkdtemp(join(tmpdir(), "errtraq-k8s-gen-"));
    try {
      const stack = resolveStack(kubernetesStack);
      await writeFile(join(directory, "mine.txt"), "x");
      await expect(
        writeKubernetesRelease({ directory, stack }),
      ).rejects.toThrow("no generator marker");
      await rm(join(directory, "mine.txt"));
      await writeKubernetesRelease({ directory, stack });
      await writeFile(join(directory, "mine.txt"), "x");
      await expect(
        writeKubernetesRelease({ directory, stack }),
      ).rejects.toThrow("not owned");
      await rm(join(directory, "mine.txt"));
      await rm(join(directory, "README.md"));
      await symlink("/etc/passwd", join(directory, "README.md"));
      await expect(
        writeKubernetesRelease({ directory, stack }),
      ).rejects.toThrow("symbolic link");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
