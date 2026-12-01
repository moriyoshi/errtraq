import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApiClient } from "./client";
import { ApiError } from "./errors";

function setup(
  respond: (url: URL, init: RequestInit) => Response | Promise<Response>,
  token: string | null = "tok",
) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const onUnauthorized = vi.fn();
  const client = createApiClient({
    base: "https://api.test",
    getToken: () => token,
    onUnauthorized,
    fetch: (async (input: URL | string, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return respond(url, init);
    }) as typeof fetch,
  });
  return { client, calls, onUnauthorized };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...init.headers },
    ...init,
  });

describe("api client", () => {
  it("sends the Bearer token and query, and parses the response", async () => {
    const { client, calls } = setup(() => json([{ id: "1" }]));
    const data = await client.get(
      "/api/0/x/",
      z.array(z.object({ id: z.string() })),
      {
        query: { a: "b c", skip: undefined, empty: "" },
      },
    );
    expect(data).toEqual([{ id: "1" }]);
    expect(calls[0]?.url.toString()).toBe("https://api.test/api/0/x/?a=b+c");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok");
  });

  it("sends extra headers and a DELETE, reads the ETag and accepts a 204", async () => {
    const { client, calls } = setup(
      () => new Response(null, { status: 204, headers: { ETag: '"4"' } }),
    );
    const result = await client.request("/api/0/x/1/", z.null(), {
      method: "DELETE",
      headers: { "If-Match": '"3"' },
    });
    expect(result).toEqual({ data: null, next: undefined, etag: '"4"' });
    expect(calls[0]?.init.method).toBe("DELETE");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["If-Match"]).toBe('"3"');
    expect(headers.Authorization).toBe("Bearer tok");
  });

  it("returns the next cursor from the Link header", async () => {
    const { client } = setup(() =>
      json([], {
        headers: {
          Link: '<u>; rel="next"; results="true"; cursor="n1"',
        },
      }),
    );
    expect((await client.page("/p", z.array(z.unknown()))).next).toBe("n1");
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "notFound"],
    [400, "badRequest"],
    [500, "server"],
  ])("maps %i to %s and keeps the detail", async (status, kind) => {
    const { client } = setup(() => json({ detail: "why" }, { status }));
    const error = await client.get("/p", z.unknown()).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ kind, status, message: "why" });
  });

  it("calls onUnauthorized on 401 unless quiet", async () => {
    const { client, onUnauthorized } = setup(() => json({}, { status: 401 }));
    await client.get("/p", z.unknown()).catch(() => {});
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    await client.get("/p", z.unknown(), { quiet401: true }).catch(() => {});
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("falls back to the status text for a non-JSON error body", async () => {
    const { client } = setup(
      () => new Response("<html>", { status: 502, statusText: "Bad Gateway" }),
    );
    await expect(client.get("/p", z.unknown())).rejects.toMatchObject({
      kind: "server",
      message: "Bad Gateway",
    });
  });

  it("reports an unreachable API and a schema mismatch", async () => {
    const down = setup(() => {
      throw new TypeError("fetch failed");
    });
    await expect(down.client.get("/p", z.unknown())).rejects.toMatchObject({
      kind: "network",
    });
    const odd = setup(() => json({ id: 5 }));
    await expect(
      odd.client.get("/p", z.object({ id: z.string() })),
    ).rejects.toMatchObject({ kind: "parse" });
  });

  it("sends a JSON body with PUT", async () => {
    const { client, calls } = setup(() => json({}));
    await client.get("/p", z.unknown(), {
      method: "PUT",
      body: { status: "resolved" },
    });
    expect(calls[0]?.init.method).toBe("PUT");
    expect(calls[0]?.init.body).toBe('{"status":"resolved"}');
  });

  it("opts only selected writes into keepalive without changing authorization", async () => {
    const { client, calls } = setup(() => json({}));
    await client.get("/read", z.unknown());
    await client.get("/ordinary-write", z.unknown(), {
      method: "PUT",
      body: {},
    });
    await client.get("/status", z.unknown(), {
      method: "PUT",
      body: { status: "resolved" },
      keepalive: true,
    });
    expect(calls[0]?.init.keepalive).toBeUndefined();
    expect(calls[1]?.init.keepalive).toBeUndefined();
    expect(calls[2]?.init.keepalive).toBe(true);
    expect(new Headers(calls[2]?.init.headers).get("authorization")).toBe(
      "Bearer tok",
    );
  });
});

describe("proxy mode", () => {
  const seen: { headers: Headers; credentials?: RequestCredentials }[] = [];
  const proxyClient = createApiClient({
    base: "https://app.test",
    getToken: () => "must-not-be-sent",
    proxy: true,
    fetch: (async (_url: URL | string, init: RequestInit = {}) => {
      seen.push({
        headers: new Headers(init.headers),
        credentials: init.credentials,
      });
      return json({});
    }) as typeof fetch,
  });
  it("sends no Authorization header, keeps same-origin credentials and adds the CSRF header to writes only", async () => {
    await proxyClient.get("/api/0/", z.object({}));
    await proxyClient.get("/api/0/x", z.object({}), {
      method: "PUT",
      body: {},
    });
    const [read, write] = seen;
    expect(read?.headers.get("authorization")).toBeNull();
    expect(read?.headers.get("x-errtraq-csrf")).toBeNull();
    expect(read?.credentials).toBe("same-origin");
    expect(write?.headers.get("x-errtraq-csrf")).toBe("1");
    expect(write?.headers.get("content-type")).toBe("application/json");
  });

  describe("proxy mode", () => {
    function proxied(respond: () => Response | Promise<Response>) {
      const onUnauthorized = vi.fn();
      const client = createApiClient({
        base: "",
        getToken: () => null,
        onUnauthorized,
        proxy: true,
        fetch: (async () => respond()) as typeof fetch,
      });
      return { client, onUnauthorized };
    }
    it("treats a network error like a 401 and still reports it as a network error", async () => {
      const { client, onUnauthorized } = proxied(() => {
        throw new TypeError("Failed to fetch");
      });
      await expect(client.get("/api/0/x/", z.unknown())).rejects.toMatchObject({
        kind: "network",
      });
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    });
    it("treats an opaque redirect like a 401", async () => {
      const redirect = {
        ok: false,
        status: 0,
        type: "opaqueredirect",
      } as Response;
      const { client, onUnauthorized } = proxied(() => redirect);
      await expect(client.get("/api/0/x/", z.unknown())).rejects.toMatchObject({
        kind: "unauthorized",
      });
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    });
    it("does not reload for an aborted request or a quiet one", async () => {
      const abort = new AbortController();
      const { client, onUnauthorized } = proxied(() => {
        abort.abort();
        throw new DOMException("aborted", "AbortError");
      });
      await expect(
        client.get("/api/0/x/", z.unknown(), { signal: abort.signal }),
      ).rejects.toBeDefined();
      await expect(
        client.get("/api/0/x/", z.unknown(), { quiet401: true }),
      ).rejects.toBeDefined();
      expect(onUnauthorized).not.toHaveBeenCalled();
    });
  });
});
