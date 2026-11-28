import { REMOTE_BOOTSTRAP_VERSION } from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import plain from "../../../stacks/cloudflare.js";
import bootstrap from "../../../stacks/cloudflare-bootstrap.js";
import {
  invokeWorkersBootstrap,
  invokeWorkersMigrate,
} from "./remote-bootstrap.js";

const TOKEN = "operator-token-0123456789abcdef012345";
const input = {
  orgSlug: "acme",
  projectSlug: "web",
  ingestUrl: "https://ingest.example.com",
  serviceUrl: "https://bootstrap.example.com",
};
const summary = {
  ok: true,
  version: REMOTE_BOOTSTRAP_VERSION,
  org: { id: "1", slug: "acme", created: true },
  project: { id: "2", slug: "web", retentionDays: 30, created: true },
  key: { created: true },
  secret: { arn: "kv:bootstrap/errtraq-dsn", created: true },
  dsn: "https://abc@ingest.example.com/2",
};
const respond = (body: unknown, status = 200) =>
  vi.fn(async () => Response.json(body, { status })) as unknown as typeof fetch;

describe("the Workers bootstrap client", () => {
  it("posts the non-secret request with the bearer token and returns the DSN", async () => {
    const fetcher = respond(summary);
    const result = await invokeWorkersBootstrap(
      bootstrap,
      { ERRTRAQ_BOOTSTRAP_TOKEN: TOKEN },
      input,
      fetcher,
    );
    expect(result.dsn).toBe(summary.dsn);
    expect(result.response.ok).toBe(true);
    const call = vi.mocked(fetcher).mock.calls[0];
    expect(call?.[0]).toBe("https://bootstrap.example.com/_errtraq/bootstrap");
    const init = call?.[1] as RequestInit;
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${TOKEN}`,
    );
    expect(JSON.parse(String(init.body))).toEqual({
      version: REMOTE_BOOTSTRAP_VERSION,
      orgSlug: "acme",
      projectSlug: "web",
      ingestUrl: "https://ingest.example.com",
    });
  });
  it("needs the token, a bare https URL and a stack that deploys the role", async () => {
    const fetcher = respond(summary);
    await expect(
      invokeWorkersBootstrap(bootstrap, {}, input, fetcher),
    ).rejects.toThrow("ERRTRAQ_BOOTSTRAP_TOKEN");
    for (const serviceUrl of [
      "http://bootstrap.example.com",
      "https://bootstrap.example.com/path",
      "https://u:p@bootstrap.example.com",
      "not a url",
    ])
      await expect(
        invokeWorkersBootstrap(
          bootstrap,
          { ERRTRAQ_BOOTSTRAP_TOKEN: TOKEN },
          { ...input, serviceUrl },
          fetcher,
        ),
      ).rejects.toThrow(/service-url/);
    await expect(
      invokeWorkersBootstrap(
        plain,
        { ERRTRAQ_BOOTSTRAP_TOKEN: TOKEN },
        input,
        fetcher,
      ),
    ).rejects.toThrow("does not deploy the bootstrap role");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("explains a refused token or a Worker without a secret, never echoing the token", async () => {
    for (const [status, text] of [
      [401, "bearer token was refused"],
      [503, "no ERRTRAQ_BOOTSTRAP_TOKEN secret"],
    ] as const) {
      const error = await invokeWorkersBootstrap(
        bootstrap,
        { ERRTRAQ_BOOTSTRAP_TOKEN: TOKEN },
        input,
        respond({}, status),
      ).catch((e: Error) => e);
      expect((error as Error).message).toContain(text);
      expect((error as Error).message).not.toContain(TOKEN);
    }
    const failed = await invokeWorkersBootstrap(
      bootstrap,
      { ERRTRAQ_BOOTSTRAP_TOKEN: TOKEN },
      input,
      vi.fn(async () => {
        throw new Error(`network down ${TOKEN}`);
      }) as unknown as typeof fetch,
    ).catch((e: Error) => e);
    expect((failed as Error).message).toBe("Bootstrap Worker request failed");
  });
  it("migrates through the same Worker", async () => {
    const fetcher = vi.fn(
      async () => new Response("{}"),
    ) as unknown as typeof fetch;
    await invokeWorkersMigrate(
      bootstrap,
      { ERRTRAQ_BOOTSTRAP_TOKEN: TOKEN },
      "https://bootstrap.example.com",
      fetcher,
    );
    expect(vi.mocked(fetcher).mock.calls[0]?.[0]).toBe(
      "https://bootstrap.example.com/_errtraq/migrate",
    );
    await expect(
      invokeWorkersMigrate(
        bootstrap,
        { ERRTRAQ_BOOTSTRAP_TOKEN: TOKEN },
        "https://bootstrap.example.com",
        respond({}, 401),
      ),
    ).rejects.toThrow("refused");
  });
});
