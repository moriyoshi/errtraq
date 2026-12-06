import {
  type ActiveStore,
  generateErrtraqKeyPair,
  mintErrtraqJwt,
  publicJwksOf,
} from "@moriyoshi/errtraq-core";
import type { DemoAlert, DemoBackend } from "../backend";

interface BackendOptions {
  baseUrl: string;
}

/**
 * A development stand-in for `@moriyoshi/errtraq-platform-browser`: the same `DemoBackend`
 * interface, a handful of canned API answers, and an ingest endpoint that records envelopes as
 * issues. It is only used until the real backend lands (see `src/backend.ts`).
 */
interface StubIssue {
  id: string;
  title: string;
  level: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

/** The title Errtraq would show for a Sentry event payload. */
function titleOf(event: Record<string, unknown>): string {
  const values = (
    event.exception as { values?: Record<string, unknown>[] } | undefined
  )?.values;
  const last = values?.[values.length - 1];
  if (last) return `${last.type ?? "Error"}: ${last.value ?? ""}`.trim();
  const message = event.message;
  if (typeof message === "string") return message;
  if (
    message &&
    typeof (message as { formatted?: unknown }).formatted === "string"
  )
    return (message as { formatted: string }).formatted;
  return "Unknown event";
}

/** Event payloads of a Sentry envelope (JSON lines: envelope header, then item header + payload). */
export function eventsOfEnvelope(text: string): Record<string, unknown>[] {
  const lines = text.split("\n");
  const events: Record<string, unknown>[] = [];
  for (let i = 1; i + 1 < lines.length; i += 2) {
    try {
      const header = JSON.parse(lines[i] ?? "{}") as { type?: string };
      if (header.type === "event")
        events.push(
          JSON.parse(lines[i + 1] ?? "{}") as Record<string, unknown>,
        );
    } catch {
      // skip a malformed item
    }
  }
  return events;
}

export async function createStubBackend(
  options: BackendOptions,
): Promise<DemoBackend> {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const { privateJwk } = await generateErrtraqKeyPair();
  const issuer = "errtraq:demo";
  const token = await mintErrtraqJwt({
    privateJwk,
    issuer,
    org: "default",
    scopes: ["event:read", "event:write", "alerts:read", "alerts:write"],
    ttlSec: 24 * 3600,
  });
  const url = new URL(baseUrl);
  const dsn = `${url.protocol}//demopublickey0000000000000000000@${url.host}${url.pathname}/1`;
  const issues = new Map<string, StubIssue>();
  const listeners = new Set<(alert: DemoAlert) => void>();
  const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { "cache-control": "no-store" } });

  const org = { id: "1", slug: "default", name: "Default" };
  const project = {
    id: "1",
    slug: "default",
    name: "Default",
    organization: org,
  };

  const store = {
    projects: {
      async getOrgBySlug(slug: string) {
        return slug === "default" ? { ...org, rateLimits: undefined } : null;
      },
      async getProjectBySlug(_org: string, slug: string) {
        return slug === "default" ? { ...project, orgId: "1" } : null;
      },
      async put() {},
    },
  } as unknown as ActiveStore;

  async function fetchImpl(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const prefix = url.pathname;
    if (!pathname.startsWith(`${prefix}/api/`))
      return json({ error: "not found" }, 404);
    const path = pathname.slice(prefix.length);
    if (path === "/api/1/envelope/" || path === "/api/1/store/") {
      const body = await request.text();
      const now = new Date().toISOString();
      const events =
        path === "/api/1/store/"
          ? [JSON.parse(body) as Record<string, unknown>]
          : eventsOfEnvelope(body);
      for (const event of events) {
        const title = titleOf(event);
        const existing = issues.get(title);
        if (existing) {
          existing.count++;
          existing.lastSeen = now;
        } else
          issues.set(title, {
            id: String(issues.size + 1),
            title,
            level: String(event.level ?? "error"),
            count: 1,
            firstSeen: now,
            lastSeen: now,
          });
      }
      return json({ id: crypto.randomUUID().replaceAll("-", "") });
    }
    if (!request.headers.get("authorization")?.startsWith("Bearer "))
      return json(
        { detail: "Authentication credentials were not provided." },
        401,
      );
    if (path === "/api/0/")
      return json({
        auth: {
          scopes: ["event:read", "event:write", "alerts:read", "alerts:write"],
        },
        user: { id: "demo", name: "Demo user" },
        errtraq: { principal: { kind: "errtraq", organization: org } },
      });
    if (path === "/api/0/organizations/") return json([org]);
    if (path === "/api/0/organizations/default/projects/")
      return json([project]);
    if (path === "/api/0/projects/default/default/issues/")
      return json(
        [...issues.values()].map((issue) => ({
          ...issue,
          count: String(issue.count),
          project: { id: "1", name: "Default", slug: "default" },
          status: "unresolved",
        })),
      );
    return json({ detail: "Not found." }, 404);
  }

  return {
    fetch: fetchImpl,
    baseUrl,
    dsn,
    token,
    issuer,
    privateJwk: privateJwk as unknown as JsonWebKey,
    publicJwks: publicJwksOf(privateJwk) as unknown as { keys: JsonWebKey[] },
    store,
    onAlert(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      listeners.clear();
    },
  };
}
