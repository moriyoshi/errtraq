import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cloudRunWebFront,
  createWebFrontHandler,
  webFrontApiOrigin,
} from "./web-front.js";

const API = "https://errtraq-api-123.europe-west1.run.app";
const ui = async (request: Request) =>
  new URL(request.url).pathname.startsWith("/api/")
    ? undefined
    : new Response("<!doctype html>", {
        headers: { "content-type": "text/html" },
      });
/** A front whose API calls are recorded and answered by `answer`. */
function front(answer: (request: Request) => Response | Promise<Response>) {
  const sent: Request[] = [];
  const handler = createWebFrontHandler({
    apiUrl: API,
    ui,
    fetch: async (request) => {
      sent.push(request);
      return answer(request);
    },
  });
  return { handler, sent };
}
const at = (path: string, init?: RequestInit) =>
  new Request(`https://errtraq-web-123.europe-west1.run.app${path}`, init);

describe("createWebFrontHandler", () => {
  it("forwards /api/0/* to the API service with IAP's assertion and the caller's headers", async () => {
    const { handler, sent } = front(() =>
      Response.json([{ id: "1" }], { headers: { link: "<x>; rel=next" } }),
    );
    const response = await handler(
      at("/api/0/organizations/?cursor=0:100:0", {
        headers: {
          "x-goog-iap-jwt-assertion": "assertion",
          "x-serverless-authorization": "Bearer iap-oidc",
          authorization: "Bearer jwt",
          accept: "application/json",
          "accept-encoding": "gzip, br",
          connection: "keep-alive",
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: "1" }]);
    expect(response.headers.get("link")).toBe("<x>; rel=next");
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request?.url).toBe(`${API}/api/0/organizations/?cursor=0:100:0`);
    expect(request?.method).toBe("GET");
    expect(request?.headers.get("x-goog-iap-jwt-assertion")).toBe("assertion");
    expect(request?.headers.get("authorization")).toBe("Bearer jwt");
    expect(request?.headers.get("accept")).toBe("application/json");
    // IAP's token for this service's invoker check and the hop's own headers stay behind.
    expect(request?.headers.get("x-serverless-authorization")).toBeNull();
    expect(request?.headers.get("connection")).toBeNull();
    expect(request?.headers.get("accept-encoding")).toBe("identity");
  });
  it("passes a request body and the method through", async () => {
    const { handler, sent } = front(() =>
      Response.json({ status: "resolved" }),
    );
    await handler(
      at("/api/0/issues/42/", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "resolved" }),
      }),
    );
    expect(sent[0]?.method).toBe("PUT");
    expect(await sent[0]?.json()).toEqual({ status: "resolved" });
  });
  it("keeps the API's status and points its own redirects back through the front", async () => {
    const { handler } = front(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: `${API}/api/0/organizations/x/` },
        }),
    );
    const response = await handler(at("/api/0/organizations/"));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/api/0/organizations/x/");
  });
  it("answers 502 when the API service cannot be reached", async () => {
    const { handler } = front(() => {
      throw new TypeError("fetch failed");
    });
    const response = await handler(at("/api/0/organizations/"));
    expect(response.status).toBe(502);
  });
  it("serves the UI for everything else and forwards nothing outside /api/0/", async () => {
    const { handler, sent } = front(() => new Response(null));
    const page = await handler(
      at("/organizations/x/issues/", { headers: { accept: "text/html" } }),
    );
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("<!doctype html>");
    // Ingest and other API versions are not the UI's: the front does not open them.
    expect((await handler(at("/api/1/envelope/"))).status).toBe(404);
    expect(sent).toHaveLength(0);
  });
  it("answers the health route itself", async () => {
    const { handler, sent } = front(() => new Response(null));
    const response = await handler(at("/_errtraq/health"));
    expect(await response.json()).toEqual({ status: "ok" });
    expect(sent).toHaveLength(0);
  });
});

describe("webFrontApiOrigin", () => {
  it("accepts an origin and refuses anything more or less", () => {
    expect(webFrontApiOrigin(API)).toBe(API);
    expect(webFrontApiOrigin(`${API}/`)).toBe(API);
    for (const value of [
      undefined,
      "",
      "not a url",
      "ftp://example.com",
      `${API}/api`,
      `${API}/?x=1`,
      "https://user:pass@example.com",
    ])
      expect(() => webFrontApiOrigin(value)).toThrow(
        "Invalid web front API URL",
      );
  });
});

describe("cloudRunWebFront", () => {
  let directory: string | undefined;
  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  it("reads the UI directory, the rendered shell and the API URL from the environment", async () => {
    directory = await mkdtemp(join(tmpdir(), "errtraq-web-front-"));
    await writeFile(join(directory, "index.html"), "__ERRTRAQ_CONFIG__");
    const handler = await cloudRunWebFront({
      ERRTRAQ_UI_DIR: directory,
      ERRTRAQ_UI_SHELL: "<!doctype html>",
      ERRTRAQ_WEB_API_URL: API,
    });
    const response = await handler(
      at("/projects/", { headers: { accept: "text/html" } }),
    );
    expect(await response.text()).toBe("<!doctype html>");
  });
  it("fails without a UI directory or a valid API URL", async () => {
    await expect(
      cloudRunWebFront({ ERRTRAQ_WEB_API_URL: API }),
    ).rejects.toThrow("ERRTRAQ_UI_DIR is not set");
    directory = await mkdtemp(join(tmpdir(), "errtraq-web-front-"));
    await writeFile(join(directory, "index.html"), "<!doctype html>");
    await expect(
      cloudRunWebFront({ ERRTRAQ_UI_DIR: directory, ERRTRAQ_UI_SHELL: "x" }),
    ).rejects.toThrow("Invalid web front API URL");
    await expect(
      cloudRunWebFront({ ERRTRAQ_UI_DIR: directory, ERRTRAQ_WEB_API_URL: API }),
    ).rejects.toThrow("ERRTRAQ_UI_SHELL is not set");
  });
});
