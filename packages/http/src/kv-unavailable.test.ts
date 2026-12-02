import {
  IngestError,
  KVAccessDeniedError,
  KVUnavailableError,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { createIngestApp } from "./ingest.js";

const appFor = (error: Error) =>
  createIngestApp(
    {
      maxBytes: 1024,
      authenticate: async () => {
        throw error;
      },
      accept: async () => {
        throw error;
      },
    } as never,
    { error() {} },
  );
const post = (app: ReturnType<typeof appFor>) =>
  app.request("/api/p1/envelope/?sentry_key=k", {
    method: "POST",
    body: "{}",
  });

describe("ingest KV failures", () => {
  it("answers 503 with Retry-After when the KV is unavailable", async () => {
    const res = await post(appFor(new KVUnavailableError("down")));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("1");
    expect(JSON.stringify(await res.json())).not.toContain("down");
  });
  it("keeps access denied as a 500 without Retry-After", async () => {
    const res = await post(appFor(new KVAccessDeniedError("denied")));
    expect(res.status).toBe(500);
    expect(res.headers.get("Retry-After")).toBeNull();
  });
  it("keeps IngestError statuses", async () => {
    const res = await post(appFor(new IngestError(429, "slow", 7)));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("7");
  });
});
