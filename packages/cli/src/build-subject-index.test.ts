import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveStack, type StackConfig } from "@moriyoshi/errtraq-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import aws from "../../../stacks/aws-dynamodb.js";
import awsArchive from "../../../stacks/aws-dynamodb-archive.js";
import cloudflareErasure from "../../../stacks/cloudflare-erasure.js";
import gcp from "../../../stacks/gcp-firestore.js";
import { buildStack } from "./build.js";

/**
 * The Parquet reader and writer (`hyparquet`, `hyparquet-writer`) are bundled only into the
 * functions that build the subject index: the consumer (appends and removes), the archive role and
 * the cron role (the erasure worker and the index maintenance). The API, record, ingest and
 * notifier functions serve erasure requests and suppression through the reducer and the KV and
 * never touch the index, so a stack with a `subjectIndex` section must not grow their bundles.
 * The markers are error strings that only the two libraries contain.
 */
const READER = "parquet file invalid (footer != PAR1)";
const WRITER = "bloom filter block count must be a multiple of 8 uint32 words";

vi.hoisted(() => {
  // The GCP example stacks have no default project or region; set them before they are imported.
  process.env.ERRTRAQ_GCP_PROJECT = "example-project";
  process.env.ERRTRAQ_GCP_REGION = "europe-west1";
  process.env.ERRTRAQ_GCP_OPERATOR_MEMBER = "user:operator@example.com";
});
const repo = process.cwd();
let temp: string;
beforeAll(async () => {
  await mkdir(resolve(repo, ".agents-workspace/tmp"), { recursive: true });
  temp = await mkdtemp(resolve(repo, ".agents-workspace/tmp/subject-bundle-"));
}, 30000);
afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});

const section = (secret: (name: string) => string) => ({
  suppressionSecretId: secret("erasure"),
  peppers: [{ id: "p1", secretId: secret("pepper-1") }],
  writePepper: "p1",
});
const awsSection = section(
  (name) =>
    `arn:aws:secretsmanager:us-east-1:123456789012:secret:errtraq/${name}-AbCdEf`,
);
const withSection = (
  stack: StackConfig,
  subjectIndex: StackConfig["subjectIndex"],
) =>
  resolveStack({
    ...(Object.fromEntries(Object.entries(stack)) as StackConfig),
    subjectIndex,
  });

const bundles = async (
  stack: ReturnType<typeof resolveStack>,
  file: string,
  name: string,
) => {
  const output = resolve(temp, name);
  const manifest = await buildStack(
    stack,
    repo,
    output,
    resolve(repo, "stacks", file),
  );
  return Object.fromEntries(
    await Promise.all(
      Object.keys(manifest.artifacts).map(
        async (id) =>
          [
            id,
            await readFile(resolve(output, id, "index.mjs"), "utf8"),
          ] as const,
      ),
    ),
  );
};
const hasParquet = (text: string) => [
  text.includes(READER),
  text.includes(WRITER),
];

describe("Parquet in function bundles", () => {
  it("AWS Lambda: only the consumer and the cron function bundle it", async () => {
    const result = await bundles(
      withSection(aws, awsSection),
      "aws-dynamodb.ts",
      "aws",
    );
    expect(Object.keys(result).sort()).toEqual([
      "api",
      "consumer",
      "cron",
      "ingest",
      "record",
    ]);
    for (const id of ["consumer", "cron"])
      expect(hasParquet(result[id] ?? "")).toEqual([true, true]);
    for (const id of ["ingest", "api", "record"])
      expect(hasParquet(result[id] ?? "")).toEqual([false, false]);
  }, 120000);
  it("AWS Lambda: the archive role bundles it too, and the cron function stays without a section", async () => {
    const archived = await bundles(
      withSection(awsArchive, awsSection),
      "aws-dynamodb-archive.ts",
      "aws-archive",
    );
    expect(hasParquet(archived.archive ?? "")).toEqual([true, true]);
    expect(hasParquet(archived.api ?? "")).toEqual([false, false]);
    expect(hasParquet(archived.ingest ?? "")).toEqual([false, false]);
    // Without the section nothing in the stack builds the index.
    const plain = await bundles(aws, "aws-dynamodb.ts", "aws-plain");
    for (const [id, text] of Object.entries(plain))
      expect([id, ...hasParquet(text)]).toEqual([id, false, false]);
  }, 120000);
  it("Cloud Run: only the consumer and the cron service bundle it", async () => {
    {
      const result = await bundles(
        withSection(
          gcp,
          section((name) => `projects/example-project/secrets/errtraq-${name}`),
        ),
        "gcp-firestore.ts",
        "gcp",
      );
      for (const id of ["consumer", "cron"])
        expect(hasParquet(result[id] ?? "")).toEqual([true, true]);
      for (const id of ["ingest", "api", "record"])
        expect(hasParquet(result[id] ?? "")).toEqual([false, false]);
    }
  }, 120000);
  it("Workers: only the consumer and the cron Worker bundle it", async () => {
    const result = await bundles(
      resolveStack(cloudflareErasure),
      "cloudflare-erasure.ts",
      "cloudflare",
    );
    for (const id of ["consumer", "cron"])
      expect(hasParquet(result[id] ?? "")).toEqual([true, true]);
    for (const id of ["ingest", "api", "record"])
      expect(hasParquet(result[id] ?? "")).toEqual([false, false]);
  }, 120000);
});
