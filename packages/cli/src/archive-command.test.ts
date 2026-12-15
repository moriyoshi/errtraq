import {
  icebergArchive,
  s3TablesArchive,
} from "@moriyoshi/errtraq-archive-iceberg/stack";
import { resolveStack, type StackConfig } from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import archiveStack from "../../../stacks/aws-dynamodb-archive.js";
import localStack from "../../../stacks/local.js";
import {
  ARCHIVE_USAGE,
  parseApplyMaintenanceArgs,
  parseDropTablesArgs,
  runArchiveCommand,
} from "./archive-command.js";

const ARN = "arn:aws:s3tables:us-east-1:123456789012:bucket/demo-archive";
const environment = {
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "secret",
  AWS_REGION: "us-east-1",
};
const stackWith = (archive: StackConfig["archive"]) =>
  resolveStack({
    ...(Object.fromEntries(Object.entries(archiveStack)) as StackConfig),
    archive,
  } as StackConfig);
const defaultStack = stackWith(s3TablesArchive({ region: "us-east-1" }));

interface Call {
  method: string;
  url: string;
  body?: unknown;
}
/** A fake S3 Tables: GET answers `configuration`; PUT answers 204. */
function fake(options: { configuration?: unknown; status?: number } = {}) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      ...(typeof init?.body === "string"
        ? { body: JSON.parse(init.body) }
        : {}),
    };
    calls.push(call);
    if (options.status === 404)
      return new Response(
        JSON.stringify({ message: "no table", __type: "NotFoundException" }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    if (call.method === "PUT") return new Response(null, { status: 204 });
    return new Response(
      JSON.stringify({
        tableARN: `${ARN}/table/x`,
        configuration: options.configuration ?? {},
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}
const run = (
  args: string[],
  f: ReturnType<typeof fake>,
  env: Record<string, string | undefined> = environment,
  stack: ReturnType<typeof stackWith> = defaultStack,
) =>
  runArchiveCommand(args, env, {
    loadStack: async () => ({ stack }),
    fetch: f.fetch,
    sleep: async () => undefined,
  });
const puts = (f: ReturnType<typeof fake>) =>
  f.calls.filter((c) => c.method === "PUT");

describe("archive apply-table-maintenance arguments", () => {
  it("parses the documented flags", () => {
    expect(parseApplyMaintenanceArgs(["--stack", "s.ts"])).toEqual({
      stack: "s.ts",
      table: "events",
      compaction: false,
      execute: false,
    });
    expect(
      parseApplyMaintenanceArgs([
        "--stack",
        "s.ts",
        "--table-bucket-arn",
        ARN,
        "--namespace",
        "ns",
        "--table",
        "t",
        "--compaction",
        "--execute",
      ]),
    ).toEqual({
      stack: "s.ts",
      tableBucketArn: ARN,
      namespace: "ns",
      table: "t",
      compaction: true,
      execute: true,
    });
  });
  it("rejects repeats, unknown flags, missing values and bad names", () => {
    expect(() => parseApplyMaintenanceArgs(["--stack"])).toThrow(ARCHIVE_USAGE);
    expect(() =>
      parseApplyMaintenanceArgs(["--stack", "a", "--stack", "b"]),
    ).toThrow(ARCHIVE_USAGE);
    expect(() =>
      parseApplyMaintenanceArgs(["--stack", "a", "--execute", "--execute"]),
    ).toThrow(ARCHIVE_USAGE);
    expect(() => parseApplyMaintenanceArgs(["--stack", "a", "--x"])).toThrow(
      ARCHIVE_USAGE,
    );
    expect(() => parseApplyMaintenanceArgs(["--execute"])).toThrow(
      "requires --stack",
    );
    expect(() =>
      parseApplyMaintenanceArgs(["--stack", "a", "--namespace", "Bad-Name"]),
    ).toThrow("--namespace");
  });
  it("rejects an unknown subcommand", async () => {
    await expect(run(["nope"], fake())).rejects.toThrow(ARCHIVE_USAGE);
  });
});

describe("archive apply-table-maintenance", () => {
  it("dry run reads the table and sends no PUT", async () => {
    const f = fake();
    const result = await run(
      ["apply-table-maintenance", "--stack", "s.ts", "--table-bucket-arn", ARN],
      f,
    );
    expect(result.ok).toBe(true);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.method).toBe("GET");
    expect(f.calls[0]?.url).toBe(
      `https://s3tables.us-east-1.amazonaws.com/tables/${encodeURIComponent(ARN)}/errtraq/events/maintenance`,
    );
    expect(result.output).toContain("would apply");
    expect(result.output).toContain("Dry run");
    expect(result.output).toContain("icebergSnapshotManagement");
    expect(result.output).not.toContain("icebergCompaction:");
  });
  it("--execute sends the exact snapshot management JSON", async () => {
    const f = fake();
    const result = await run(
      [
        "apply-table-maintenance",
        "--stack",
        "s.ts",
        "--table-bucket-arn",
        ARN,
        "--execute",
      ],
      f,
    );
    expect(result.ok).toBe(true);
    expect(puts(f)).toEqual([
      {
        method: "PUT",
        url: `https://s3tables.us-east-1.amazonaws.com/tables/${encodeURIComponent(ARN)}/errtraq/events/maintenance/icebergSnapshotManagement`,
        body: {
          value: {
            status: "enabled",
            settings: {
              icebergSnapshotManagement: {
                minSnapshotsToKeep: 1,
                maxSnapshotAgeHours: 120,
              },
            },
          },
        },
      },
    ]);
    expect(result.output).toContain("applied");
  });
  it("uses the stack's settings and namespace, and the warehouse environment", async () => {
    const stack = stackWith(
      s3TablesArchive({
        region: "us-east-1",
        namespace: "ops",
        s3Tables: {
          snapshots: { maxAgeHours: 24, minToKeep: 2 },
          compaction: { targetFileSizeMb: 128, strategy: "binpack" },
        },
      }),
    );
    const f = fake();
    await run(
      ["apply-table-maintenance", "--stack", "s", "--compaction", "--execute"],
      f,
      { ...environment, ERRTRAQ_ARCHIVE_WAREHOUSE: ARN },
      stack,
    );
    expect(
      puts(f).map((c) => [c.url.split("/maintenance/")[1], c.body]),
    ).toEqual([
      [
        "icebergSnapshotManagement",
        {
          value: {
            status: "enabled",
            settings: {
              icebergSnapshotManagement: {
                minSnapshotsToKeep: 2,
                maxSnapshotAgeHours: 24,
              },
            },
          },
        },
      ],
      [
        "icebergCompaction",
        {
          value: {
            status: "enabled",
            settings: {
              icebergCompaction: { targetFileSizeMB: 128, strategy: "binpack" },
            },
          },
        },
      ],
    ]);
    expect(f.calls[0]?.url).toContain("/ops/events/maintenance");
  });
  it("applies compaction only with --compaction", async () => {
    const without = fake();
    await run(
      [
        "apply-table-maintenance",
        "--stack",
        "s",
        "--table-bucket-arn",
        ARN,
        "--execute",
      ],
      without,
    );
    expect(puts(without).map((c) => c.url)).toEqual([
      expect.stringMatching(/icebergSnapshotManagement$/),
    ]);
    const withFlag = fake();
    await run(
      [
        "apply-table-maintenance",
        "--stack",
        "s",
        "--table-bucket-arn",
        ARN,
        "--compaction",
        "--execute",
      ],
      withFlag,
    );
    expect(puts(withFlag)).toHaveLength(2);
    expect(puts(withFlag)[1]?.body).toEqual({
      value: {
        status: "enabled",
        settings: {
          icebergCompaction: { targetFileSizeMB: 512, strategy: "auto" },
        },
      },
    });
  });
  it("skips a type whose current configuration matches", async () => {
    const f = fake({
      configuration: {
        icebergSnapshotManagement: {
          status: "enabled",
          settings: {
            icebergSnapshotManagement: {
              minSnapshotsToKeep: 1,
              maxSnapshotAgeHours: 120,
            },
          },
        },
        icebergCompaction: {
          status: "enabled",
          settings: {
            icebergCompaction: { targetFileSizeMB: 64, strategy: "auto" },
          },
        },
      },
    });
    const result = await run(
      [
        "apply-table-maintenance",
        "--stack",
        "s",
        "--table-bucket-arn",
        ARN,
        "--compaction",
        "--execute",
      ],
      f,
    );
    // Snapshot management matches; compaction differs (64 against 512).
    expect(puts(f).map((c) => c.url)).toEqual([
      expect.stringMatching(/icebergCompaction$/),
    ]);
    expect(result.output).toContain("already matches, skipped");
  });
  it("reports a missing table", async () => {
    await expect(
      run(
        ["apply-table-maintenance", "--stack", "s", "--table-bucket-arn", ARN],
        fake({ status: 404 }),
      ),
    ).rejects.toThrow(/does not exist.*first archive run/);
  });
  it("refuses without a table bucket ARN or with a malformed one", async () => {
    const f = fake();
    await expect(
      run(["apply-table-maintenance", "--stack", "s"], f),
    ).rejects.toThrow(/--table-bucket-arn.*ERRTRAQ_ARCHIVE_WAREHOUSE/);
    await expect(
      run(
        [
          "apply-table-maintenance",
          "--stack",
          "s",
          "--table-bucket-arn",
          "demo",
        ],
        f,
      ),
    ).rejects.toThrow("Not a table bucket ARN");
    expect(f.calls).toHaveLength(0);
  });
  it("refuses a stack whose archive is not on S3 Tables", async () => {
    const f = fake();
    const generic = resolveStack({
      ...(Object.fromEntries(Object.entries(localStack)) as StackConfig),
      archive: icebergArchive({
        catalog: { uri: "http://localhost:8181/catalog" },
      }),
    } as StackConfig);
    await expect(
      run(
        ["apply-table-maintenance", "--stack", "s", "--table-bucket-arn", ARN],
        f,
        environment,
        generic,
      ),
    ).rejects.toThrow(/other than S3 Tables/);
    const noArchive = resolveStack(
      Object.fromEntries(Object.entries(localStack)) as StackConfig,
    );
    await expect(
      run(
        ["apply-table-maintenance", "--stack", "s", "--table-bucket-arn", ARN],
        f,
        environment,
        noArchive,
      ),
    ).rejects.toThrow(/only to an archive-iceberg archive/);
    expect(f.calls).toHaveLength(0);
  });
});

describe("archive drop-tables", () => {
  const disposable = resolveStack({
    ...(Object.fromEntries(Object.entries(archiveStack)) as StackConfig),
    protection: "disposable",
  } as StackConfig);
  /** A fake S3 Tables: ListTables in two pages (`events`, then `erasures`); DELETE answers 204. */
  function tables(options: { missing?: boolean; failOn?: string } = {}) {
    const calls: Call[] = [];
    const fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const call: Call = {
          method: init?.method ?? "GET",
          url: String(input),
        };
        calls.push(call);
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          });
        if (options.missing)
          return json(
            { message: "no namespace", __type: "NotFoundException" },
            404,
          );
        if (call.method === "DELETE")
          return options.failOn && call.url.endsWith(`/${options.failOn}`)
            ? json({ message: "denied", __type: "AccessDeniedException" }, 403)
            : new Response(null, { status: 204 });
        return new URL(call.url).searchParams.get("continuationToken")
          ? json({ tables: [{ name: "erasures", namespace: ["errtraq"] }] })
          : json({
              tables: [{ name: "events", namespace: ["errtraq"] }],
              continuationToken: "page-2",
            });
      },
    ) as unknown as typeof globalThis.fetch;
    return { calls, fetch };
  }
  const drop = (
    args: string[],
    f: ReturnType<typeof tables>,
    stack: ReturnType<typeof stackWith> = disposable,
  ) =>
    runArchiveCommand(["drop-tables", "--stack", "s", ...args], environment, {
      loadStack: async () => ({ stack }),
      fetch: f.fetch,
      sleep: async () => undefined,
    });
  const deletes = (f: ReturnType<typeof tables>) =>
    f.calls.filter((c) => c.method === "DELETE").map((c) => c.url);

  it("parses its flags and nothing else", () => {
    expect(
      parseDropTablesArgs([
        "--stack",
        "s.ts",
        "--namespace",
        "ns",
        "--execute",
      ]),
    ).toEqual({ stack: "s.ts", namespace: "ns", execute: true });
    expect(() =>
      parseDropTablesArgs(["--stack", "s", "--table", "events"]),
    ).toThrow(ARCHIVE_USAGE);
    expect(() => parseDropTablesArgs(["--execute"])).toThrow(
      "requires --stack",
    );
  });

  it("lists every page and changes nothing without --execute", async () => {
    const f = tables();
    const result = await drop(["--table-bucket-arn", ARN], f);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("2 tables");
    expect(result.output).toContain("events: would drop");
    expect(result.output).toContain("erasures: would drop");
    expect(deletes(f)).toEqual([]);
    expect(new URL(f.calls[0]?.url ?? "").searchParams.get("namespace")).toBe(
      "errtraq",
    );
  });

  it("drops each table of the namespace with --execute", async () => {
    const f = tables();
    const result = await drop(["--table-bucket-arn", ARN, "--execute"], f);
    expect(result.ok).toBe(true);
    const base = `https://s3tables.us-east-1.amazonaws.com/tables/${encodeURIComponent(ARN)}/errtraq`;
    expect(deletes(f)).toEqual([`${base}/events`, `${base}/erasures`]);
  });

  it("reports a failed drop and keeps going", async () => {
    const f = tables({ failOn: "events" });
    const result = await drop(["--table-bucket-arn", ARN, "--execute"], f);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/events: failed/);
    expect(result.output).toContain("erasures: dropped");
  });

  it("treats a missing namespace as nothing to drop", async () => {
    const result = await drop(
      ["--table-bucket-arn", ARN, "--execute"],
      tables({ missing: true }),
    );
    expect(result).toEqual({
      output: `No namespace errtraq in ${ARN}: nothing to drop.`,
      ok: true,
    });
  });

  it("refuses a stack that is not disposable, before any call", async () => {
    const f = tables();
    await expect(
      drop(["--table-bucket-arn", ARN, "--execute"], f, defaultStack),
    ).rejects.toThrow(/not protection: "disposable"/);
    expect(f.calls).toHaveLength(0);
  });
});
