import { beforeEach, describe, expect, it, vi } from "vitest";

const dialects: Array<{ connection: unknown; viaProxy: unknown }> = [];
vi.mock("./postgres-dialect.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("./postgres-dialect.js")>();
  return {
    ...original,
    postgresDialect: (
      connection: unknown,
      timeout?: number,
      options?: { viaProxy?: boolean },
    ) => {
      dialects.push({ connection, viaProxy: options?.viaProxy });
      return original.postgresDialect(connection as string, timeout, options);
    },
  };
});

const { create } = await import("./postgres.js");
const { isSupabaseTransactionPooler } = await import("./postgres-supabase.js");
const { postgresPoolConfig } = await import("./postgres-dialect.js");

const pooler = (port: number) =>
  `postgresql://postgres.abcdefghij:s3cret@aws-0-eu-west-1.pooler.supabase.com:${port}/postgres`;

describe("Supabase transaction pooler detection", () => {
  it("recognises port 6543 on Supabase hosts only", () => {
    expect(isSupabaseTransactionPooler(pooler(6543))).toBe(true);
    expect(
      isSupabaseTransactionPooler(
        "postgres://postgres:x@db.abcdefghij.supabase.co:6543/postgres",
      ),
    ).toBe(true);
    expect(isSupabaseTransactionPooler(pooler(5432))).toBe(false);
    expect(
      isSupabaseTransactionPooler(
        "postgres://u:p@db.abcdefghij.supabase.co:5432/postgres",
      ),
    ).toBe(false);
    expect(
      isSupabaseTransactionPooler("postgres://u:p@pgbouncer.internal:6543/db"),
    ).toBe(false);
    expect(
      isSupabaseTransactionPooler("postgres://u:p@notsupabase.com:6543/db"),
    ).toBe(false);
    expect(isSupabaseTransactionPooler("host=x port=6543")).toBe(false);
  });
});

describe("create with a Supabase connection string", () => {
  beforeEach(() => {
    dialects.length = 0;
  });
  const build = (url: string) =>
    create({
      config: { mode: "secret" },
      bindings: { ERRTRAQ_POSTGRES_SECRET: "id" },
      secretSource: { read: async () => url },
    } as never);

  it("accepts the transaction pooler and bounds statements on the client", async () => {
    const store = await build(pooler(6543));
    try {
      expect(dialects).toEqual([{ connection: pooler(6543), viaProxy: true }]);
    } finally {
      await store.close();
    }
  });
  it("keeps the server-side bounds on the session pooler and the direct connection", async () => {
    for (const url of [
      pooler(5432),
      "postgres://postgres:x@db.abcdefghij.supabase.co:5432/postgres",
    ]) {
      dialects.length = 0;
      const store = await build(url);
      try {
        expect(dialects).toEqual([{ connection: url, viaProxy: false }]);
      } finally {
        await store.close();
      }
    }
  });
  it("sends no startup options through the pooler: only the client-side query timeout", () => {
    const behind = postgresPoolConfig(pooler(6543), 30000, { viaProxy: true });
    expect(behind).toMatchObject({ query_timeout: 30000 });
    expect(behind).not.toHaveProperty("statement_timeout");
    expect(behind).not.toHaveProperty("idle_in_transaction_session_timeout");
    expect(postgresPoolConfig(pooler(5432))).toMatchObject({
      statement_timeout: 30000,
    });
  });
});
