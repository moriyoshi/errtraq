import type { Logger } from "@moriyoshi/errtraq-core";
import { UI_SHELL_ENV } from "@moriyoshi/errtraq-core/runtime";
import type { UiHandler } from "@moriyoshi/errtraq-http";
import { HEALTH_ROUTE, UI_DIR_ENV, WEB_API_URL_ENV } from "./stack.js";
import { createDirectoryUiHandler } from "./ui-files.js";

/** The API surface the UI calls; everything else on the web front is the UI. */
const API_PREFIX = "/api/0/";
/** Connection-level headers (RFC 9110 section 7.6.1) never cross a proxy. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
/**
 * Request headers the front does not pass on: the host and length belong to the hop, and
 * `x-serverless-authorization` is IAP's token for Cloud Run's own invoker check on this service.
 */
const REQUEST_DROPPED = [
  ...HOP_BY_HOP,
  "host",
  "content-length",
  "accept-encoding",
  "x-serverless-authorization",
];

export interface WebFrontOptions {
  /** The API service's origin (`ERRTRAQ_WEB_API_URL`, its run.app URL). */
  apiUrl: string;
  ui: UiHandler;
  logger?: Logger;
  /** The fetch that reaches the API service; tests pass their own. */
  fetch?: (request: Request) => Promise<Response>;
}

/** The API service's origin: an HTTP(S) origin without a path, credentials, query or fragment. */
export function webFrontApiOrigin(value: string | undefined): string {
  let url: URL | undefined;
  try {
    url = value ? new URL(value) : undefined;
  } catch {
    // reported below
  }
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error("Invalid web front API URL");
  return url.origin;
}

/**
 * The web front (`ui.service: "web"`): it serves the UI and forwards `/api/0/*` to the API service,
 * so the browser sees one origin. Behind Identity-Aware Proxy the forwarded request carries IAP's
 * signed assertion (`x-goog-iap-jwt-assertion`), which the API service verifies for this service's
 * audience; the front itself authenticates nothing and holds no grant. The API service stays public,
 * so Bearer JWT clients reach it directly.
 */
export function createWebFrontHandler(
  options: WebFrontOptions,
): (request: Request) => Promise<Response> {
  const origin = webFrontApiOrigin(options.apiUrl);
  const send = options.fetch ?? ((request: Request) => fetch(request));
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname === HEALTH_ROUTE) return Response.json({ status: "ok" });
    if (url.pathname.startsWith(API_PREFIX))
      return forward(request, url, origin, send, options.logger);
    return (
      (await options.ui(request)) ??
      Response.json({ detail: "Not found" }, { status: 404 })
    );
  };
}

async function forward(
  request: Request,
  url: URL,
  origin: string,
  send: (request: Request) => Promise<Response>,
  logger: Logger | undefined,
): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const name of REQUEST_DROPPED) headers.delete(name);
  // Node's fetch would decode a compressed body but keep its Content-Encoding; ask for none.
  headers.set("accept-encoding", "identity");
  const bodyless = request.method === "GET" || request.method === "HEAD";
  let response: Response;
  try {
    response = await send(
      new Request(`${origin}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        redirect: "manual",
        signal: request.signal,
        ...(bodyless ? {} : { body: request.body, duplex: "half" }),
      } as RequestInit),
    );
  } catch (error) {
    logger?.warn("The API service could not be reached", {
      reason: error instanceof Error ? error.name : "Error",
    });
    return Response.json({ detail: "The API is unavailable" }, { status: 502 });
  }
  const out = new Headers(response.headers);
  for (const name of HOP_BY_HOP) out.delete(name);
  // A redirect the API builds from its own URL points back through the front instead.
  const location = out.get("location");
  if (location?.startsWith(`${origin}/`))
    out.set("location", location.slice(origin.length));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: out,
  });
}

/** The web front as the image runs it: the UI directory and the API URL from the environment. */
export async function cloudRunWebFront(
  environment: Readonly<Record<string, string | undefined>>,
  logger?: Logger,
): Promise<(request: Request) => Promise<Response>> {
  const directory = environment[UI_DIR_ENV];
  if (!directory) throw new Error(`${UI_DIR_ENV} is not set`);
  return createWebFrontHandler({
    apiUrl: environment[WEB_API_URL_ENV] ?? "",
    ui: await createDirectoryUiHandler(directory, environment[UI_SHELL_ENV]),
    ...(logger ? { logger } : {}),
  });
}
