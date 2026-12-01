import type { Logger } from "@moriyoshi/errtraq-core";
import { createUiHandler } from "@moriyoshi/errtraq-http";
import { MemoryActiveStore, MemoryBlobStore } from "@moriyoshi/errtraq-testing";
import { expect, it, vi } from "vitest";
import { uiFileLimitBytes } from "./alb.js";
import { albEvent, functionUrlEvent } from "./aws-event-fixtures.js";
import { createHandler } from "./handler.js";

// createHandler itself finishes every HTTP response with finalizeHttpResult (alb.ts): the UI
// marker leaves in either header shape, and an ALB response over the limit becomes a logged 502.
const silent = (): Logger => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});
const handlerFor = (size: number, logger: Logger) =>
  createHandler({
    roles: ["api"],
    http: ["api"],
    adapters: { store: new MemoryActiveStore(), blob: new MemoryBlobStore() },
    logger,
    ui: createUiHandler({
      read: async (path, encoding) =>
        path === "index.html" && !encoding
          ? { body: new Uint8Array(size).fill(65), size }
          : undefined,
    }),
  });
type Result = {
  statusCode: number;
  body: string;
  isBase64Encoded: boolean;
  headers?: Record<string, string>;
  multiValueHeaders?: Record<string, string[]>;
};
const html = { accept: "text/html" };

it("encodes a UI file for an ALB event in either header shape and drops the marker", async () => {
  const size = uiFileLimitBytes({ alb: {} });
  for (const multiValue of [false, true]) {
    const logger = silent();
    const result = (await handlerFor(
      size,
      logger,
    )(
      albEvent({ method: "GET", path: "/", headers: html, multiValue }),
    )) as Result;
    expect(result.statusCode).toBe(200);
    expect(result.isBase64Encoded).toBe(true);
    expect(Buffer.from(result.body, "base64")).toHaveLength(size);
    expect(JSON.stringify(result)).not.toContain("x-errtraq-internal-ui");
    expect(logger.error).not.toHaveBeenCalled();
  }
});
it("answers a logged 502 when the ALB response would exceed 1 MB", async () => {
  const logger = silent();
  const result = (await handlerFor(
    800_000,
    logger,
  )(
    albEvent({ method: "GET", path: "/", headers: html, multiValue: true }),
  )) as Result;
  expect(result.statusCode).toBe(502);
  expect(JSON.parse(result.body)).toMatchObject({
    error: "response_too_large",
  });
  expect(logger.error).toHaveBeenCalledWith(
    "Response exceeds the load balancer limit",
    expect.objectContaining({ path: "/" }),
  );
});
it("serves the same file to a function URL without a guard", async () => {
  const logger = silent();
  const result = (await handlerFor(
    800_000,
    logger,
  )(
    functionUrlEvent({ method: "GET", rawPath: "/", headers: html }),
  )) as Result;
  expect(result.statusCode).toBe(200);
  expect(result.isBase64Encoded).toBe(true);
  expect(result.headers).not.toHaveProperty("x-errtraq-internal-ui");
  expect(logger.error).not.toHaveBeenCalled();
});
