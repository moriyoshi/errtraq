import { expect, it, vi } from "vitest";
import { createServer } from "./server.js";

const { serve } = vi.hoisted(() => ({
  serve: vi.fn(() => ({ close: (done: () => void) => done() })),
}));
vi.mock("@hono/node-server", () => ({ serve }));
const fetchHandler = () => new Response("ok");
it("uses the default, environment and explicit bind addresses", async () => {
  createServer(fetchHandler, {});
  expect(serve).toHaveBeenLastCalledWith(
    expect.objectContaining({ hostname: "0.0.0.0", port: 8080 }),
  );
  const server = createServer(fetchHandler, {
    ERRTRAQ_HOST: "127.0.0.1",
    PORT: "4321",
  });
  expect(serve).toHaveBeenLastCalledWith(
    expect.objectContaining({ hostname: "127.0.0.1", port: 4321 }),
  );
  createServer(
    fetchHandler,
    { ERRTRAQ_HOST: "127.0.0.1" },
    { hostname: "::1" },
  );
  expect(serve).toHaveBeenLastCalledWith(
    expect.objectContaining({ hostname: "::1" }),
  );
  await expect(server.close()).resolves.toBeUndefined();
});
it("rejects malformed bind hosts and ports before opening a server", () => {
  for (const host of [
    "",
    "http://localhost",
    "127.0.0.1:8080",
    "bad host",
    "foo..bar",
    "-bad",
    "0.0.0.0/0",
    "999.999.999.999",
  ])
    expect(() => createServer(fetchHandler, { ERRTRAQ_HOST: host })).toThrow(
      "Invalid ERRTRAQ_HOST",
    );
  expect(() => createServer(fetchHandler, { PORT: "0" })).toThrow(
    "Invalid PORT",
  );
});
