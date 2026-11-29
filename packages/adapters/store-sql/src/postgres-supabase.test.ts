import { describe, expect, it } from "vitest";
import { create } from "./postgres.js";
import { assertNotSupabaseTransactionPooler } from "./postgres-supabase.js";

const pooler = (port: number) =>
  `postgresql://postgres.abcdefghij:s3cret@aws-0-eu-west-1.pooler.supabase.com:${port}/postgres`;

describe("Supabase transaction pooler guard", () => {
  it("refuses port 6543 on Supabase hosts without leaking the password", () => {
    let message = "";
    try {
      assertNotSupabaseTransactionPooler(pooler(6543));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/transaction pooler/);
    expect(message).toMatch(/session pooler/);
    expect(message).not.toContain("s3cret");
    expect(() =>
      assertNotSupabaseTransactionPooler(
        "postgres://postgres:x@db.abcdefghij.supabase.co:6543/postgres",
      ),
    ).toThrow(/6543/);
  });
  it("accepts the session pooler, the direct connection and other hosts", () => {
    expect(() =>
      assertNotSupabaseTransactionPooler(pooler(5432)),
    ).not.toThrow();
    expect(() =>
      assertNotSupabaseTransactionPooler(
        "postgres://u:p@db.abcdefghij.supabase.co:5432/postgres",
      ),
    ).not.toThrow();
    expect(() =>
      assertNotSupabaseTransactionPooler(
        "postgres://u:p@pgbouncer.internal:6543/db",
      ),
    ).not.toThrow();
    expect(() =>
      assertNotSupabaseTransactionPooler("host=x port=6543"),
    ).not.toThrow();
  });
  it("create rejects a secret holding the pooler URL before connecting", async () => {
    await expect(
      create({
        config: { mode: "secret" },
        bindings: { ERRTRAQ_POSTGRES_SECRET: "id" },
        secretSource: { read: async () => pooler(6543) },
      } as never),
    ).rejects.toThrow(/session pooler/);
  });
});
