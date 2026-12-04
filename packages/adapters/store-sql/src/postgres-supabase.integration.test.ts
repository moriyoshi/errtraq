import { bootstrapDeployed } from "@moriyoshi/errtraq-core";
import { activeStoreContract, MemoryKV } from "@moriyoshi/errtraq-testing";
import { Kysely } from "kysely";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { create } from "./postgres.js";
import { postgresDialect, postgresStoreDialect } from "./postgres-dialect.js";
import type { SqlDatabase } from "./schema.js";
import { createSqlStore } from "./store.js";

// The Postgres store through Supavisor in transaction mode (`pnpm test:supabase` starts the local
// Supabase stack, `supabase start` with `[db.pooler] enabled = true`, and sets both URLs). The
// pooler connects to one database, so a case cannot get its own schema through `search_path` (the
// startup option does not survive pooling); every case starts by recreating schema `public` over
// the direct connection. That wipes the database: both URLs must be loopback.
const direct = process.env.ERRTRAQ_TEST_SUPABASE_DB_URL;
const pooled = process.env.ERRTRAQ_TEST_SUPABASE_POOLER_URL;
const enabled = Boolean(direct && pooled);
for (const url of [direct, pooled])
  if (url && !["127.0.0.1", "localhost"].includes(new URL(url).hostname))
    throw new Error(
      "The Supabase pooler lane wipes schema public: loopback only",
    );

describe.skipIf(!enabled)(
  "Postgres through Supavisor (transaction mode)",
  // Each case wipes and recreates schema public over a second connection, then migrates.
  { timeout: 30_000 },
  () => {
    const admin = new pg.Pool({ connectionString: direct, max: 1 });
    const databases: SqlDatabase[] = [];
    // As the deployed store runs behind a pooler: the statement bound is client-side.
    const open = () => {
      const db: SqlDatabase = new Kysely({
        dialect: postgresDialect(pooled as string, undefined, {
          viaProxy: true,
        }),
      });
      databases.push(db);
      return db;
    };
    async function clean() {
      await admin.query("drop schema if exists public cascade");
      await admin.query("create schema public");
    }
    afterEach(async () => {
      for (const db of databases.splice(0)) await db.destroy();
    });
    afterAll(async () => {
      await clean();
      await admin.end();
    });

    activeStoreContract(async () => {
      await clean();
      const store = createSqlStore({
        db: open(),
        dialect: postgresStoreDialect,
      });
      await store.migrate();
      return store;
    });

    it("serializes grouped writes and migrates concurrently through separate pools", async () => {
      await clean();
      const left = createSqlStore({
        db: open(),
        dialect: postgresStoreDialect,
      });
      const right = createSqlStore({
        db: open(),
        dialect: postgresStoreDialect,
      });
      // The schema lock is `pg_advisory_xact_lock`, held for one transaction on one server session.
      await Promise.all([left.migrate(), right.migrate()]);
      const projectId = "1" as import("@moriyoshi/errtraq-core").ProjectId;
      const issueId = "issue" as import("@moriyoshi/errtraq-core").IssueId;
      const time =
        "2025-01-01T00:00:00.000Z" as import("@moriyoshi/errtraq-core").Timestamp;
      const groups = Array.from({ length: 4 }, (_, n) =>
        Array.from({ length: 10 }, (_, i) => {
          const common = {
            projectId,
            issueId,
            eventId: `${n}-${i}` as import("@moriyoshi/errtraq-core").EventId,
            timestamp: time,
            receivedAt: time,
          };
          return {
            occurrence: {
              ...common,
              fingerprint: "fp",
              title: "title",
              culprit: "",
              level: "error" as const,
              type: "error",
              metadata: {},
            },
            event: {
              ...common,
              level: "error" as const,
              tags: {},
              payload: {},
            },
          };
        }),
      );
      const results = (
        await Promise.all(
          groups.map((group, i) => (i % 2 ? left : right).recordEvents(group)),
        )
      ).flat();
      expect(results.filter((result) => result?.isNew)).toHaveLength(1);
      expect((await left.issues.get(projectId, issueId))?.count).toBe(40);
    });

    it("bootstraps concurrently through separate pools", async () => {
      await clean();
      const left = createSqlStore({
        db: open(),
        dialect: postgresStoreDialect,
      });
      const right = createSqlStore({
        db: open(),
        dialect: postgresStoreDialect,
      });
      await left.migrate();
      let secret: string | undefined;
      const vault = {
        async claim(_name: string, candidate: string) {
          secret ??= candidate;
          return { identifier: "arn:bootstrap", value: secret };
        },
      };
      const options = {
        stackName: "stack",
        kv: new MemoryKV(),
        vault,
        secretName: "bootstrap",
        ingestUrl: "https://ingest.example/",
        orgSlug: "org",
        projectSlug: "project",
      };
      expect(
        await Promise.all([
          bootstrapDeployed({ ...options, store: left }),
          bootstrapDeployed({ ...options, store: right }),
        ]),
      ).toEqual(["arn:bootstrap", "arn:bootstrap"]);
    });

    it("builds through the runtime module from a secret and migrates twice", async () => {
      await clean();
      const store = await create({
        config: { mode: "secret" },
        bindings: { ERRTRAQ_POSTGRES_SECRET: "id" },
        secretSource: { read: async () => pooled as string },
      } as never);
      try {
        await store.migrate();
        await store.migrate();
        expect((await store.projects.list()).items).toEqual([]);
      } finally {
        await store.close();
      }
    });
  },
);
