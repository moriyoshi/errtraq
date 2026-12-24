import {
  type ActiveStore,
  type AlertChannelType,
  type ApiScope,
  type ArchiveStore,
  ArtifactBundleService,
  type AuthSettings,
  type BlobStore,
  type ChunkUploadLimits,
  type Clock,
  ConflictError,
  type Cursor,
  decodeCursor,
  type ErasureId,
  type ErasureRequest,
  type ErasureService,
  type ErasureStatus,
  type EventFilterTerm,
  type EventId,
  EventQueryService,
  encodeCursor,
  FACET_KEYS,
  type FacetKey,
  type IdGen,
  InvalidCursorError,
  InvalidErasureRequestError,
  InvalidIdentifierError,
  type Issue,
  type IssueId,
  type IssueStatus,
  isFacetKey,
  type KV,
  type Logger,
  MAX_FACET_TOP_VALUES,
  NotFoundError,
  type Org,
  type OrgId,
  type Project,
  ProjectDeletionUnsupportedError,
  type ProjectId,
  parseAuthSettings,
  parseEventFilter,
  parseSubjectSelector,
  type RateRejectionConfig,
  rateRejectionEnabled,
  readDropped,
  requestProjectDeletion,
  type StoredEvent,
  scopeSatisfied,
  type Timestamp,
  UnsupportedQueryError,
  VersionConflictError,
  WebCryptoIdGen,
} from "@moriyoshi/errtraq-core/runtime";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { addAlertRoutes } from "./alert-routes.js";
import type { ApiEnv } from "./api-env.js";
import {
  eventJson,
  issueJson,
  keyJson,
  orgJson,
  projectJson,
} from "./api-mappers.js";
import { createAuthenticator, csrfAllowed, type Principal } from "./auth.js";
import {
  isKVUnavailable,
  KV_UNAVAILABLE_RETRY_AFTER_SEC,
  logUnexpected,
} from "./errors.js";
import type { FetchLike } from "./jwt.js";
import { publicApiOrigin, publicRequestUrl } from "./public-url.js";
import { addReleaseRoutes } from "./release-routes.js";
import {
  facetJson,
  LIST_STATS_PERIODS,
  type PeriodWindow,
  periodWindow,
  type StatsPeriod,
  storeRange,
  tagValueJson,
  zeroFill,
} from "./stats.js";

type Env = ApiEnv;
const statuses = ["unresolved", "resolved", "ignored"] as const;
const MAX_EMPTY_PAGES = 20;
/** Exact origins only: no wildcard, no path. */
function corsOrigin(value: string): string {
  let origin: string | undefined;
  try {
    origin = new URL(value).origin;
  } catch {
    // fall through to the error
  }
  if (value === "*" || !origin || origin === "null" || origin !== value)
    throw new Error(`Invalid CORS origin: ${value}`);
  return origin;
}
/** What the single-event routes page within: the list's filter terms and period. */
interface EventScope {
  filter: EventFilterTerm[];
  from?: Timestamp;
  to?: Timestamp;
}
const NO_SCOPE: EventScope = { filter: [] };
const isScoped = (scope: EventScope) =>
  scope.filter.length > 0 || scope.from !== undefined || scope.to !== undefined;

/** Windows of the issue event-counts route: hourly for a day, daily otherwise. */
const EVENT_COUNT_PERIODS: Record<string, { step: number; points: number }> = {
  "24h": { step: 3600, points: 24 },
  "7d": { step: 86_400, points: 7 },
  "14d": { step: 86_400, points: 14 },
  "30d": { step: 86_400, points: 30 },
};

/**
 * Columns of the organization events table (Sentry's Discover, for Grafana): event fields, and
 * tags as `tags[<key>]` or a bare key. No `user.*`: dashboards are not a place for personal data.
 */
const DISCOVER_FIELDS = [
  "id",
  "title",
  "message",
  "timestamp",
  "level",
  "environment",
  "release",
  "issue",
  "issue.id",
  "project",
  "project.id",
  "culprit",
  "platform",
  "event.type",
] as const;
const DISCOVER_TAG_FIELD =
  /^(?:tags\[(?!user)[A-Za-z0-9_.:-]{1,64}\]|(?!user)[A-Za-z][A-Za-z0-9_.:-]{0,63})$/;
const DISCOVER_MAX_FIELDS = 30;
const HOUR_MS = 3_600_000;
/** The per-issue hourly counters keep 31 days. */
const STATS_MAX_RANGE_MS = 31 * 24 * HOUR_MS;
/** Pages of 100 issues an events-stats request may rank. */
const STATS_MAX_ISSUE_PAGES = 5;
/** Filtered walks (each within the events service's examine budget) one table may take. */
const DISCOVER_MAX_WALKS = 5;

/** Parallel overflow-blob reads per project events page. */
const EVENTS_PAYLOAD_CONCURRENCY = 4;
const EVENTS_PERIOD_UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/**
 * The read routes that reveal organization or project metadata only (no events, issues, keys or
 * release data). Each needs its own scope, which `event:read` also satisfies through
 * `SCOPE_IMPLICATIONS` (core), so an existing token loses nothing. Every other GET needs
 * `event:read` and every write `event:write`, so a route that is not listed here fails closed.
 * Matched against the path without a trailing slash, as the routes themselves are.
 */
const METADATA_READ_SCOPES: readonly (readonly [
  RegExp,
  readonly ApiScope[],
])[] = [
  // The caller's own identity and the store's capabilities (`whoami`): either metadata read, or
  // `release:write`, since sentry-cli checks a CI token with it.
  [/^\/api\/0\/?$/, ["org:read", "project:read", "release:write"]],
  [/^\/api\/0\/organizations$/, ["org:read"]],
  [/^\/api\/0\/organizations\/[^/]+$/, ["org:read"]],
  [/^\/api\/0\/organizations\/[^/]+\/projects$/, ["project:read"]],
  // Grafana's Sentry data source lists teams for its project picker; Errtraq has none.
  [/^\/api\/0\/organizations\/[^/]+\/teams$/, ["org:read"]],
  [/^\/api\/0\/projects\/[^/]+\/[^/]+$/, ["project:read"]],
];
/**
 * The release surface: what sentry-cli calls for releases, deploys and source map uploads, and
 * bundle management. A write here needs `release:write` (which `event:write` implies) instead of
 * `event:write`, and a read `event:read` or `release:write`, so a CI token holding `release:write`
 * alone reaches these routes and nothing else (`.agents-docs/RELEASE_UPLOAD_PLAN.md`).
 */
const RELEASE_SURFACE: readonly RegExp[] = [
  /^\/api\/0\/organizations\/[^/]+\/releases(?:\/.*)?$/,
  /^\/api\/0\/projects\/[^/]+\/[^/]+\/releases(?:\/.*)?$/,
  /^\/api\/0\/organizations\/[^/]+\/chunk-upload\/?$/,
  /^\/api\/0\/organizations\/[^/]+\/artifactbundle\/assemble\/?$/,
  /^\/api\/0\/projects\/[^/]+\/[^/]+\/(?:files\/)?artifact-bundles\/?$/,
];
const isReleaseSurface = (path: string) =>
  RELEASE_SURFACE.some((pattern) => pattern.test(path));
/**
 * Project deletion: `DELETE /api/0/projects/:org/:project`. It needs `project:admin` and nothing
 * else (not `event:write`), and that scope is implied by no other (`.agents-docs/PROJECT_DELETE_PLAN.md`).
 */
const isProjectAdminRoute = (method: string, path: string) =>
  method === "DELETE" && /^\/api\/0\/projects\/[^/]+\/[^/]+\/?$/.test(path);
/** The scopes of which a GET on `path` needs one; `event:read` unless the route is listed. */
function readScopesFor(path: string): readonly ApiScope[] {
  return (
    METADATA_READ_SCOPES.find(([pattern]) => pattern.test(path))?.[1] ?? [
      "event:read",
    ]
  );
}

/**
 * The API app restricted to the release surface and whoami (`GET /api/0/`), for the `release`
 * role's own origin (sentry-cli's `SENTRY_URL`). Same options and authentication as `createApiApp`;
 * every other path answers 404.
 */
export function createReleaseApp(
  options: Omit<
    Parameters<typeof createApiApp>[0],
    | "releaseOnly"
    | "releaseUrl"
    | "releaseElsewhere"
    | "releaseUnavailable"
    | "cors"
  >,
): Hono<Env> {
  return createApiApp({ ...options, releaseOnly: true });
}

/** Minimal Sentry-compatible project and issue API; every resource is scoped to the token organization. */
export function createApiApp(options: {
  store: ActiveStore;
  clock: Clock;
  blobs?: BlobStore;
  kv?: KV;
  /**
   * The durable KV the notifier records `alert:last:<ruleId>` in (read only here, for the rules
   * API's `lastTriggered`). Absent, `lastTriggered` is always `null`.
   */
  alertLastKv?: Pick<KV, "get">;
  rateRejection?: RateRejectionConfig;
  logger?: Pick<Logger, "error"> & Partial<Pick<Logger, "warn">>;
  /**
   * Alert evaluation for the `resolved` trigger (M7a): called once per issue whose status changed
   * to `resolved`, after the update committed. It must not throw (`AlertEmitter.resolved` does
   * not). Absent, no alert fires on resolution. Standalone (M7b) and the
   * function platforms (M7d) pass it, with the API role's KV and `notifications` grants.
   */
  alerts?: { resolved(issue: Issue): Promise<void> };
  /**
   * The stack's alert channels, name and type only (never a reference): the rules API (M7c)
   * validates rules against the names and offers them to the UI. Absent, the rules routes answer
   * 501. Every platform passes it (M7b, M7d).
   */
  alertChannels?: Readonly<Record<string, { type: AlertChannelType }>>;
  ids?: IdGen;
  /** Chunk upload limits advertised to sentry-cli and enforced during assembly. */
  chunkUpload?: Partial<ChunkUploadLimits>;
  /** Second event tier; absent means events are read from the active store only. */
  archive?: ArchiveStore;
  /**
   * The erasure request side (M4j). Absent, `erasure-requests` answers 501. The routes need the
   * `erasure:read` / `erasure:write` token scopes on top of the generic `event:*` ones.
   */
  erasure?: ErasureService;
  /**
   * Public ingest origin used to build DSNs in the key list. API and ingest can be served from
   * different hosts, so without it the key list carries no `dsn` instead of guessing one.
   */
  ingestUrl?: string;
  /**
   * Public origin of the API (`https://errtraq.example.com`) for the absolute URLs it builds:
   * `Link` headers, issue permalinks and the chunk-upload endpoint. Behind a CDN the request URL
   * is the function URL host. Configuration only, never a request header. Absent, the request URL.
   */
  publicApiUrl?: string;
  /** Cross-origin browser access for a UI hosted elsewhere; off by default. Exact origins only. */
  cors?: { origins: string[]; maxAgeSec?: number };
  /** Issuers of Bearer JWTs and the identity-aware proxy; with none, every request is refused. */
  auth?: AuthSettings;
  /** Fetch used for JWKS and discovery; defaults to the global `fetch`. For tests. */
  authFetch?: FetchLike;
  /**
   * Whether this request came through the identity-aware proxy, decided by the platform from what
   * only the platform sees (the Hono bindings, `c.env`: for example the AWS event's request
   * context), never from a request header a client could set. Where it returns `false` the
   * configured proxy source is skipped and the request may authenticate with a Bearer JWT only.
   * Absent, every request is treated as having come through the proxy.
   */
  proxyTrusted?: (env: unknown) => boolean;
  /**
   * Origin of the stack's `release` role. When set, a write (any method but GET, HEAD and
   * OPTIONS) to the release surface answers 403 naming it: the role holds the blob write grant and
   * the API does not. Reads keep working (the UI lists releases and bundles).
   */
  releaseUrl?: string;
  /**
   * The stack deploys the `release` role. Writes to the release surface are refused as with
   * `releaseUrl`, naming the URL when it is known: this API has no blob write grant, so serving
   * them would fail midway through an upload.
   */
  releaseElsewhere?: boolean;
  /**
   * The platform's API holds no blob write grant and the stack deploys no `release` role: writes
   * to the release surface answer 503 saying the role is needed. Ignored when `releaseUrl` or
   * `releaseElsewhere` is set (those answer 403 naming the role's endpoint).
   */
  releaseUnavailable?: boolean;
  /**
   * Serve the release surface and whoami only, every other path 404 (`createReleaseApp`'s mode;
   * the authentication and the route handlers are this app's).
   */
  releaseOnly?: boolean;
}): Hono<Env> {
  const publicOrigin = publicApiOrigin(options.publicApiUrl);
  const app = new Hono<Env>({ strict: false });
  if (options.releaseOnly)
    // Before authentication: a path outside the surface is not this app's, whoever asks.
    app.use("*", async (c, next) => {
      const path = c.req.path;
      if (!isReleaseSurface(path) && !/^\/api\/0\/?$/.test(path))
        return c.json({ detail: "Not found" }, 404);
      await next();
    });
  if (options.releaseUrl !== undefined || options.releaseElsewhere) {
    const where =
      options.releaseUrl ?? "the stack's release endpoint (its release_url)";
    app.use("/api/0/*", async (c, next) => {
      if (
        !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
        isReleaseSurface(c.req.path)
      )
        return c.json(
          {
            detail: `Release uploads and changes are served by ${where}`,
          },
          // Not 404: sentry-cli turns a 404 into its own "Release not found" and drops the body,
          // while any other 4xx prints `detail`, so the CI user sees where to point SENTRY_URL.
          403,
        );
      await next();
    });
  } else if (options.releaseUnavailable)
    app.use("/api/0/*", async (c, next) => {
      if (
        !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
        isReleaseSurface(c.req.path)
      )
        return c.json(
          {
            detail:
              "Release uploads and changes need the stack's release role on this platform; add release to the stack's roles and deploy it",
          },
          // 503, not 404: see above (sentry-cli drops a 404's body and prints its own message).
          503,
        );
      await next();
    });
  const { store, clock } = options;
  const events = new EventQueryService({
    store,
    ...(options.archive ? { archive: options.archive } : {}),
  });
  if (rateRejectionEnabled(options.rateRejection) && !options.kv)
    throw new Error("Rate rejection API requires KV");
  async function payloadOf(
    event: StoredEvent,
  ): Promise<Record<string, unknown>> {
    if (!event.payloadBlobKey) return event.payload;
    if (!options.blobs) throw new Error("Event payload store unavailable");
    const body = await options.blobs.get(event.payloadBlobKey);
    if (!body) throw new Error("Event payload missing");
    let payload: unknown;
    try {
      payload = await new Response(body).json();
    } catch {
      throw new Error("Invalid stored event payload");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      throw new Error("Invalid stored event payload");
    return payload as Record<string, unknown>;
  }
  async function renderEvent(event: StoredEvent, issue: Issue) {
    return eventJson(event, issue, await payloadOf(event));
  }
  /**
   * The first event of an issue in `order`, strictly after `after` when given, within `scope` (the
   * events list's filters and period, so the pager stays inside what the list shows). A page may
   * be empty and still carry a continuation, so the walk follows it, at most MAX_EMPTY_PAGES
   * times; running out of that budget reads as "no neighbour" rather than scanning on.
   */
  async function firstEvent(
    issue: Issue,
    order: "asc" | "desc",
    after?: StoredEvent,
    scope: EventScope = NO_SCOPE,
  ): Promise<StoredEvent | null> {
    return events.firstByIssueFiltered(
      {
        projectId: issue.projectId,
        issueId: issue.id,
        order,
        ...(scope.from ? { from: scope.from } : {}),
        ...(scope.to ? { to: scope.to } : {}),
        ...(after
          ? { after: { receivedAt: after.receivedAt, eventId: after.eventId } }
          : {}),
      },
      scope.filter,
      MAX_EMPTY_PAGES,
    );
  }
  /**
   * Single-event response with Sentry's neighbours; previous is older, next is newer. With a
   * scope (the list's `query=` and period) the neighbours are the adjacent events inside it.
   */
  async function renderEventWithNeighbours(
    event: StoredEvent,
    issue: Issue,
    scope: EventScope = NO_SCOPE,
  ) {
    const [previous, next] = await Promise.all([
      firstEvent(issue, "desc", event, scope),
      firstEvent(issue, "asc", event, scope),
    ]);
    return {
      ...(await renderEvent(event, issue)),
      previousEventID: previous?.eventId ?? null,
      nextEventID: next?.eventId ?? null,
    };
  }
  /** The statistics repo, or the 400 a store without the capability gives. */
  function statsRepo(
    capability: "issueStats" | "tagFacets",
  ): NonNullable<ActiveStore["stats"]> {
    if (!store.stats || !store.capabilities[capability])
      throw new UnsupportedQueryError(
        capability === "issueStats"
          ? "Issue statistics are not supported by this store"
          : "Tag facets are not supported by this store",
      );
    return store.stats;
  }
  /** `statsPeriod` on the issue list: absent or empty means none; 24h and 14d only. */
  function listStatsPeriod(value: string | undefined): StatsPeriod | undefined {
    if (value === undefined || value === "") return undefined;
    if (!(LIST_STATS_PERIODS as readonly string[]).includes(value))
      throw new UnsupportedQueryError(
        `Unsupported statsPeriod: ${value} (use 24h or 14d)`,
      );
    statsRepo("issueStats");
    return value as StatsPeriod;
  }
  async function issueSeries(
    projectId: Issue["projectId"],
    issueIds: IssueId[],
    windows: PeriodWindow[],
  ) {
    const rows = await statsRepo("issueStats").series(
      projectId,
      issueIds,
      storeRange(windows),
    );
    return new Map(
      rows.map((row) => [
        row.issueId,
        Object.fromEntries(
          windows.map((w) => [w.period, zeroFill(row.buckets, w)]),
        ),
      ]),
    );
  }
  /**
   * `list` carries the page's project and organization, resolved once: a list of N issues costs
   * no per-issue read (on D1, which runs one query at a time, 100 issues with 3 reads each took
   * about 35 s). The issue's own first-event fields stand in for its event (each an archive
   * lookup once the event is archived). An issue recorded before those fields existed reads its
   * last event from the active store when rendered alone, and shows neither field in a list.
   */
  async function renderIssue(
    issue: Issue,
    origin: string,
    list?: { project: Project; org: Org },
  ) {
    const project =
      list?.project ?? (await store.projects.get(issue.projectId));
    const org =
      list?.org ?? (project && (await store.projects.getOrg(project.orgId)));
    if (!project || !org)
      throw new Error("Issue project or organization missing");
    let source: Record<string, unknown> = {};
    if (issue.platform !== undefined && issue.logger !== undefined)
      source = { platform: issue.platform, logger: issue.logger };
    else if (!list) {
      const event = await store.events.get(issue.projectId, issue.lastEventId);
      if (event) source = await payloadOf(event);
    }
    const result = issueJson(issue, project, org, origin, source);
    if (!options.kv || !rateRejectionEnabled(options.rateRejection))
      return result;
    const now = clock.now();
    const dropped = await readDropped(
      options.kv,
      options.rateRejection,
      issue.projectId,
      issue.id,
      now,
    );
    if (!dropped) return result;
    const start =
      Math.floor(Date.parse(now) / (dropped.windowSec * 1000)) *
      dropped.windowSec *
      1000;
    return {
      ...result,
      approximateDropped: {
        ...dropped,
        windowStart: new Date(start).toISOString(),
        windowEnd: new Date(start + dropped.windowSec * 1000).toISOString(),
        timeBasis: "receivedAt" as const,
      },
    };
  }
  app.onError((error, c) => {
    if (error instanceof HTTPException && error.status < 500)
      return error.getResponse();
    if (
      error instanceof UnsupportedQueryError ||
      error instanceof InvalidCursorError ||
      error instanceof InvalidIdentifierError
    )
      return c.json({ detail: error.message }, 400);
    if (error instanceof NotFoundError)
      return c.json({ detail: "Not found" }, 404);
    if (error instanceof VersionConflictError)
      return c.json({ detail: "Conflict, please retry" }, 409);
    if (error instanceof ConflictError)
      return c.json({ detail: "Conflict, please retry" }, 409);
    if (isKVUnavailable(error)) {
      c.header("Retry-After", String(KV_UNAVAILABLE_RETRY_AFTER_SEC));
      return c.json({ detail: "Service unavailable" }, 503);
    }
    const requestId = logUnexpected(options.logger, error, c.req.raw);
    return c.json({ detail: "Internal server error", requestId }, 500);
  });
  // The stack config supplies these origins: standalone passes them here, while on Lambda the
  // function URL's CORS block carries the policy (so the app must not duplicate it).
  if (options.cors) {
    const origins = options.cors.origins.map(corsOrigin);
    if (origins.length === 0) throw new Error("CORS origins must not be empty");
    // Registered before the auth middleware: a preflight carries no token.
    app.use(
      "/api/0/*",
      cors({
        origin: origins,
        allowMethods: ["GET", "PUT", "POST", "DELETE", "OPTIONS"],
        allowHeaders: ["Authorization", "Content-Type", "If-Match"],
        exposeHeaders: ["Link", "ETag"],
        maxAge: options.cors.maxAgeSec ?? 86400,
      }),
    );
  }
  const authenticate = createAuthenticator({
    store,
    now: () => Math.floor(Date.parse(clock.now()) / 1000),
    ...(options.auth ? { settings: parseAuthSettings(options.auth) } : {}),
    ...(options.authFetch ? { fetch: options.authFetch } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  app.use("/api/0/*", async (c, next) => {
    // Responses here are per-identity (and may carry the identity itself): never cached by a
    // shared cache, whatever the CDN behavior says. Set again after `next()` so error and
    // not-found responses built by handlers carry it too.
    const noStore = () => c.header("Cache-Control", "private, no-store");
    noStore();
    const result = await authenticate(
      c.req.raw,
      options.proxyTrusted ? { proxyTrusted: options.proxyTrusted(c.env) } : {},
    );
    if (!result.ok) return c.json({ detail: result.detail }, result.status);
    const principal = result.principal;
    const write = ["PUT", "POST", "PATCH", "DELETE"].includes(c.req.method);
    const release = isReleaseSurface(c.req.path);
    const required: readonly ApiScope[] = isProjectAdminRoute(
      c.req.method,
      c.req.path,
    )
      ? ["project:admin"]
      : write
        ? [release ? "release:write" : "event:write"]
        : release
          ? ["event:read", "release:write"]
          : readScopesFor(c.req.path);
    if (!required.some((scope) => scopeSatisfied(principal.scopes, scope)))
      return c.json({ detail: "Insufficient scope" }, 403);
    // A proxy principal rides a session cookie, so writes need the CSRF header.
    if (principal.kind === "proxy" && !csrfAllowed(c.req.raw))
      return c.json({ detail: "CSRF check failed" }, 403);
    c.set("token", principal);
    await next();
    noStore();
  });
  /** The organization a route names by slug: the one authentication read when it is that one. */
  async function orgBySlug(
    slug: string,
    token: Principal,
  ): Promise<Org | null> {
    return token.org?.slug === slug
      ? token.org
      : store.projects.getOrgBySlug(slug);
  }
  async function orgById(id: OrgId, token: Principal): Promise<Org | null> {
    return token.org?.id === id ? token.org : store.projects.getOrg(id);
  }
  async function project(
    orgSlug: string,
    slug: string,
    token: Principal,
  ): Promise<Project | null> {
    const org = await orgBySlug(orgSlug, token);
    if (!org || org.id !== token.orgId) return null;
    return store.projects.getProjectBySlug(org.id, slug);
  }
  async function scopedIssue(
    id: string,
    token: Principal,
  ): Promise<Issue | null> {
    const issues = await store.issues.getById(id as IssueId);
    const visible: Issue[] = [];
    for (const issue of issues) {
      const owner = await store.projects.get(issue.projectId);
      if (owner?.orgId === token.orgId) visible.push(issue);
    }
    if (visible.length > 1)
      throw new HTTPException(409, { message: "Ambiguous issue ID" });
    return visible[0] ?? null;
  }
  function allowed(c: import("hono").Context<Env>, valid: string[]) {
    const unexpected = Object.keys(c.req.query()).find(
      (key) => !valid.includes(key),
    );
    if (unexpected)
      throw new UnsupportedQueryError(`Unsupported filter: ${unexpected}`);
  }
  function size(value: string | undefined) {
    if (value === undefined) return 100;
    if (!/^\d+$/.test(value))
      throw new InvalidCursorError("Invalid page limit");
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1 || n > 100)
      throw new InvalidCursorError("Invalid page limit");
    return n;
  }
  /**
   * A page size for the organization routes Sentry clients call: up to 10000 is accepted (Grafana's
   * Sentry data source asks for 10000 and does not page) and at most 100 is served, as Sentry does.
   */
  function compatSize(value: string | undefined) {
    if (value === undefined) return 100;
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 10_000)
      throw new InvalidCursorError("Invalid page limit");
    return Math.min(Number(value), 100);
  }
  function link(c: import("hono").Context<Env>, next: string | null) {
    const url = publicRequestUrl(c.req.url, publicOrigin);
    if (next) url.searchParams.set("cursor", next);
    else url.searchParams.delete("cursor");
    c.header(
      "Link",
      `<${url.toString()}>; rel="previous"; results="false"; cursor="", <${url.toString()}>; rel="next"; results="${next ? "true" : "false"}"; cursor="${next ?? ""}"`,
    );
  }
  /**
   * `start` / `end` (ISO-8601, [start, end)) or `statsPeriod` (`<n>s|m|h|d|w`, the last period),
   * mutually exclusive; shared by the project and the issue events routes. Call after `allowed`.
   */
  /** The events list's filters and period, for the single-event routes' neighbours. */
  function eventScope(c: import("hono").Context<Env>): EventScope {
    const { from, to } = eventsPeriod(c);
    return {
      filter: parseEventFilter(c.req.query("query") ?? ""),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
    };
  }
  /** An ISO 8601 `start` / `end` parameter, canonical; undefined when absent. */
  function queryInstant(
    c: import("hono").Context<Env>,
    name: "start" | "end",
  ): Timestamp | undefined {
    const raw = c.req.query(name);
    if (raw === undefined || raw === "") return undefined;
    // A time without a zone is UTC, as in Sentry (Grafana's Sentry data source sends
    // `2006-01-02T15:04:05`); `Date.parse` alone would read it in the server's local zone.
    const ms = Date.parse(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)
        ? `${raw}Z`
        : raw,
    );
    if (Number.isNaN(ms))
      throw new UnsupportedQueryError(`Invalid ${name}: ${raw}`);
    return new Date(ms).toISOString() as Timestamp;
  }
  /** The issue list's `start` / `end` (ISO 8601), validated; `start` must precede `end`. */
  function lastSeenRange(c: import("hono").Context<Env>): {
    from: Timestamp | undefined;
    to: Timestamp | undefined;
  } {
    const from = queryInstant(c, "start");
    const to = queryInstant(c, "end");
    if (from && to && from >= to)
      throw new UnsupportedQueryError("start must be before end");
    return { from, to };
  }
  function eventsPeriod(c: import("hono").Context<Env>): {
    from: Timestamp | undefined;
    to: Timestamp | undefined;
  } {
    let from = queryInstant(c, "start");
    const to = queryInstant(c, "end");
    const period = c.req.query("statsPeriod");
    if (period !== undefined && period !== "") {
      if (from || to)
        throw new UnsupportedQueryError(
          "statsPeriod cannot be combined with start or end",
        );
      const match = /^([1-9]\d{0,5})([smhdw])$/.exec(period);
      const ms = match
        ? Number(match[1]) *
          (EVENTS_PERIOD_UNIT_MS[match[2] ?? ""] ?? Number.NaN)
        : Number.NaN;
      const lower = Date.parse(clock.now()) - ms;
      if (Number.isNaN(lower) || Number.isNaN(new Date(lower).getTime()))
        throw new UnsupportedQueryError(
          `Invalid statsPeriod: ${period} (use <n>s, m, h, d or w, such as 24h or 14d)`,
        );
      from = new Date(lower).toISOString() as Timestamp;
    }
    return { from, to };
  }
  /**
   * An events list's window and cursor across pages. `statsPeriod` reads "the last period" from
   * now, which moves between requests, while a cursor is bound to the exact window it was issued
   * for; so a `statsPeriod` list's cursor carries the start its first page resolved (scoped to
   * the period, so it cannot be replayed with another), and every later page reads the same
   * window. `next` wraps a page's cursor for the `Link` header.
   */
  function eventsWindow(c: import("hono").Context<Env>): {
    from: Timestamp | undefined;
    to: Timestamp | undefined;
    cursor: Cursor | undefined;
    next: (cursor: Cursor | null | undefined) => Cursor | null;
  } {
    const raw = (c.req.query("cursor") || undefined) as Cursor | undefined;
    const { from, to } = eventsPeriod(c);
    const period = c.req.query("statsPeriod");
    if (!period || !from)
      return { from, to, cursor: raw, next: (next) => next ?? null };
    const scope = `statsPeriod:${period}`;
    const pinned = decodeCursor(raw, scope);
    if (
      pinned &&
      (pinned.length !== 2 ||
        typeof pinned[0] !== "string" ||
        typeof pinned[1] !== "string" ||
        Number.isNaN(Date.parse(pinned[0])))
    )
      throw new InvalidCursorError("Invalid cursor");
    const start = (pinned?.[0] as Timestamp | undefined) ?? from;
    return {
      from: start,
      to,
      cursor: pinned?.[1] as Cursor | undefined,
      next: (next) => (next ? encodeCursor(scope, [start, next]) : null),
    };
  }
  async function listIssues(
    c: import("hono").Context<Env>,
    p: Project,
    organizationRoute = false,
  ) {
    allowed(c, [
      "status",
      "sort",
      "cursor",
      "limit",
      "per_page",
      "query",
      "statsPeriod",
      "start",
      "end",
      "expand",
      "collapse",
      "shortIdLookup",
      ...(organizationRoute ? ["project", "environment"] : []),
    ]);
    // Issues carry no environment: an environment filter could only be ignored, so it is refused.
    if ((c.req.queries("environment") ?? []).some(Boolean))
      throw new UnsupportedQueryError(
        "Issues cannot be filtered by environment",
      );
    let status = c.req.query("status");
    const query = c.req.query("query")?.trim() ?? "";
    // Terms are ANDed: `is:<status>`, and free text (a bare word or a "quoted phrase" without a
    // `key:` prefix), which matches the issue title and culprit when the store has a text index.
    const freeText: string[] = [];
    for (const term of query ? (query.match(/"[^"]*"|\S+/g) ?? []) : []) {
      const match = /^is:(unresolved|resolved|ignored)$/.exec(term);
      if (match?.[1]) {
        if (status && status !== match[1])
          throw new UnsupportedQueryError(`Conflicting status: ${term}`);
        status = match[1];
      } else if (/^"[^"]*"$/.test(term) || !term.includes(":")) {
        // Rejected, as every other filter this store cannot serve, when there is no text index.
        if (!store.capabilities.textSearch)
          throw new UnsupportedQueryError(`Unsupported query: ${term}`);
        freeText.push(term);
      } else throw new UnsupportedQueryError(`Unsupported query: ${term}`);
    }
    const requestedSort = c.req.query("sort") ?? "lastSeen";
    const sort =
      (
        { date: "lastSeen", new: "firstSeen", freq: "count" } as Record<
          string,
          string
        >
      )[requestedSort] ?? requestedSort;
    if (status && !statuses.includes(status as IssueStatus))
      throw new UnsupportedQueryError("Unsupported status");
    if (!["lastSeen", "firstSeen", "count"].includes(sort))
      throw new UnsupportedQueryError("Unsupported sort");
    const statsPeriod = listStatsPeriod(c.req.query("statsPeriod"));
    // `start` / `end` (ISO 8601) bound `lastSeen` to [start, end). Unlike the events routes,
    // `statsPeriod` here only picks the sparkline window, so it never conflicts with them. A store
    // that cannot combine the range with another sort rejects it (`lastSeenRangeOnOtherSort`).
    const { from, to } = lastSeenRange(c);
    const page = await store.issues.list({
      projectId: p.id,
      status: status as IssueStatus | undefined,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      sort: sort as "lastSeen" | "firstSeen" | "count",
      cursor: (c.req.query("cursor") || undefined) as Cursor | undefined,
      limit: organizationRoute
        ? compatSize(c.req.query("limit") ?? c.req.query("per_page"))
        : size(c.req.query("limit") ?? c.req.query("per_page")),
      ...(freeText.length ? { text: freeText.join(" ") } : {}),
    });
    link(c, page.nextCursor);
    // One batched statistics call for the whole page.
    const stats = statsPeriod
      ? await issueSeries(
          p.id,
          page.items.map((issue) => issue.id),
          [periodWindow(statsPeriod, Date.parse(clock.now()))],
        )
      : undefined;
    const org = await orgById(p.orgId, c.get("token"));
    if (!org) throw new Error("Issue project or organization missing");
    return c.json(
      await Promise.all(
        page.items.map(async (issue) => ({
          ...(await renderIssue(
            issue,
            publicRequestUrl(c.req.url, publicOrigin).origin,
            { project: p, org },
          )),
          ...(stats ? { stats: stats.get(issue.id) ?? {} } : {}),
        })),
      ),
    );
  }
  app.get("/api/0/organizations", async (c) => {
    const token = c.get("token");
    const org = token.org ?? (await store.projects.getOrg(token.orgId));
    return org ? c.json([orgJson(org)]) : c.json({ detail: "Not found" }, 404);
  });
  app.get("/api/0/organizations/:org", async (c) => {
    const org = await orgBySlug(c.req.param("org"), c.get("token"));
    return org && org.id === c.get("token").orgId
      ? c.json(orgJson(org))
      : c.json({ detail: "Not found" }, 404);
  });
  app.get("/api/0/organizations/:org/projects", async (c) => {
    allowed(c, ["cursor", "limit", "per_page"]);
    const org = await orgBySlug(c.req.param("org"), c.get("token"));
    if (!org || org.id !== c.get("token").orgId)
      return c.json({ detail: "Not found" }, 404);
    // A short or empty page may carry a cursor; it is passed through, not looped over.
    const page = await store.projects.listByOrg(
      org.id,
      (c.req.query("cursor") || undefined) as Cursor | undefined,
      size(c.req.query("limit") ?? c.req.query("per_page")),
    );
    link(c, page.nextCursor);
    return c.json(page.items.map((p) => projectJson(p, org)));
  });
  app.get("/api/0/projects/:org/:project", async (c) => {
    const p = await project(
      c.req.param("org"),
      c.req.param("project"),
      c.get("token"),
    );
    const org = p && (await orgById(p.orgId, c.get("token")));
    return p && org
      ? c.json(projectJson(p, org))
      : c.json({ detail: "Not found" }, 404);
  });
  app.delete("/api/0/projects/:org/:project", async (c) => {
    const token = c.get("token");
    const p = await project(c.req.param("org"), c.req.param("project"), token);
    if (!p) return c.json({ detail: "Not found" }, 404);
    try {
      await requestProjectDeletion(
        store,
        p,
        {
          ...(token.issuer !== undefined ? { issuer: token.issuer } : {}),
          ...(token.subject !== undefined ? { subject: token.subject } : {}),
        },
        clock.now(),
      );
    } catch (error) {
      if (error instanceof ProjectDeletionUnsupportedError)
        return c.json({ detail: error.message }, 501);
      throw error;
    }
    return c.body(null, 204);
  });
  app.get("/api/0/projects/:org/:project/keys", async (c) => {
    const p = await project(
      c.req.param("org"),
      c.req.param("project"),
      c.get("token"),
    );
    if (!p) return c.json({ detail: "Not found" }, 404);
    const keys = await store.projects.listKeys(p.id);
    return c.json(keys.map((key) => keyJson(key, options.ingestUrl)));
  });
  app.get("/api/0/projects/:org/:project/issues", async (c) => {
    const p = await project(
      c.req.param("org"),
      c.req.param("project"),
      c.get("token"),
    );
    return p ? listIssues(c, p) : c.json({ detail: "Not found" }, 404);
  });
  // Sentry has teams; Errtraq does not. Grafana's Sentry data source lists them for its project
  // picker, so the list is empty rather than missing.
  app.get("/api/0/organizations/:org/teams", async (c) => {
    allowed(c, ["cursor", "limit", "per_page"]);
    const org = await orgBySlug(c.req.param("org"), c.get("token"));
    if (!org || org.id !== c.get("token").orgId)
      return c.json({ detail: "Not found" }, 404);
    return c.json([]);
  });
  // The tag keys an Errtraq store counts (the facet allow-list), for tag pickers such as Grafana's.
  app.get("/api/0/organizations/:org/tags", async (c) => {
    allowed(c, ["cursor", "limit", "per_page", "project", "statsPeriod"]);
    const org = await orgBySlug(c.req.param("org"), c.get("token"));
    if (!org || org.id !== c.get("token").orgId)
      return c.json({ detail: "Not found" }, 404);
    return c.json(FACET_KEYS.map((key) => ({ key, name: key })));
  });
  app.get("/api/0/organizations/:org/issues", async (c) => {
    const ids = c.req.queries("project") ?? [];
    if (ids.length !== 1 || !ids[0])
      return c.json({ detail: "Exactly one project is required" }, 400);
    const org = await orgBySlug(c.req.param("org"), c.get("token"));
    if (!org || org.id !== c.get("token").orgId)
      return c.json({ detail: "Not found" }, 404);
    const p = await store.projects.get(
      ids[0] as import("@moriyoshi/errtraq-core").ProjectId,
    );
    if (!p || p.orgId !== org.id) return c.json({ detail: "Not found" }, 404);
    return listIssues(c, p, true);
  });
  // Bulk status update. Every id is validated before the first write, but the writes themselves
  // are independent per-issue CAS updates: a failure part-way returns the error and the issues
  // already written stay written. Sentry's "update everything matching the query" (no `id`) is
  // not supported.
  app.put("/api/0/projects/:org/:project/issues", async (c) => {
    const p = await project(
      c.req.param("org"),
      c.req.param("project"),
      c.get("token"),
    );
    if (!p) return c.json({ detail: "Not found" }, 404);
    allowed(c, ["id"]);
    const requested = c.req.queries("id") ?? [];
    if (requested.length < 1 || requested.length > 100)
      return c.json(
        { detail: "Between 1 and 100 id parameters required" },
        400,
      );
    const status = await statusBody(c);
    if (status instanceof Response) return status;
    const targets: Issue[] = [];
    for (const id of new Set(requested)) {
      const issue = await store.issues.get(p.id, id as IssueId);
      if (!issue) return c.json({ detail: "Not found" }, 404);
      targets.push(issue);
    }
    for (const issue of targets) await updateStatus(issue, status);
    return c.json({ status, statusDetails: {} });
  });
  app.get("/api/0/issues/:id", async (c) => {
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const rendered = await renderIssue(
      issue,
      publicRequestUrl(c.req.url, publicOrigin).origin,
    );
    if (!store.stats || !store.capabilities.issueStats) return c.json(rendered);
    const now = Date.parse(clock.now());
    const stats = await issueSeries(
      issue.projectId,
      [issue.id],
      [periodWindow("24h", now), periodWindow("30d", now)],
    );
    return c.json({
      ...rendered,
      stats: stats.get(issue.id) ?? {},
      timeBasis: "receivedAt" as const,
    });
  });
  // Tag facets over a fixed allow-list of keys (never personal data); see IssueStatsRepo.
  app.get("/api/0/issues/:id/tags", async (c) => {
    allowed(c, []);
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const facets = await statsRepo("tagFacets").tagFacets(
      issue.projectId,
      issue.id,
      { limit: MAX_FACET_TOP_VALUES },
    );
    return c.json(facets.map(facetJson));
  });
  app.get("/api/0/issues/:id/tags/:key", async (c) => {
    allowed(c, []);
    const key = c.req.param("key");
    if (!isFacetKey(key)) return c.json({ detail: "Not found" }, 404);
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const facets = await statsRepo("tagFacets").tagFacets(
      issue.projectId,
      issue.id,
      { limit: MAX_FACET_TOP_VALUES },
    );
    return c.json(facetJson(facets.find((f) => f.key === key) ?? { key }));
  });
  app.get("/api/0/issues/:id/tags/:key/values", async (c) => {
    allowed(c, ["cursor", "limit", "per_page"]);
    const key = c.req.param("key");
    if (!isFacetKey(key)) return c.json({ detail: "Not found" }, 404);
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const page = await statsRepo("tagFacets").tagValues(
      issue.projectId,
      issue.id,
      key as FacetKey,
      {
        cursor: (c.req.query("cursor") || undefined) as Cursor | undefined,
        limit: size(c.req.query("limit") ?? c.req.query("per_page")),
      },
    );
    link(c, page.nextCursor);
    return c.json(page.items.map((v) => tagValueJson(key, v)));
  });
  /** The `{ status }` body shared by the single and bulk update; a Response is the 400. */
  async function statusBody(
    c: import("hono").Context<Env>,
  ): Promise<IssueStatus | Response> {
    let input: unknown;
    try {
      input = await c.req.json();
    } catch (error) {
      if (error instanceof SyntaxError)
        return c.json({ detail: "Invalid JSON" }, 400);
      throw error;
    }
    if (
      !input ||
      typeof input !== "object" ||
      !statuses.includes((input as { status: IssueStatus }).status)
    )
      return c.json({ detail: "Invalid status" }, 400);
    return (input as { status: IssueStatus }).status;
  }
  app.put("/api/0/issues/:id", async (c) => {
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const status = await statusBody(c);
    if (status instanceof Response) return status;
    return c.json(
      await renderIssue(
        await updateStatus(issue, status),
        publicRequestUrl(c.req.url, publicOrigin).origin,
      ),
    );
  });
  /** Bounded compare-and-set retry; `update` is version-checked inside the store. */
  async function updateStatus(
    issue: Issue,
    status: IssueStatus,
  ): Promise<Issue> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const updated = await store.issues.update(issue.projectId, issue.id, {
          status,
          ...(status === "resolved"
            ? { resolvedAt: clock.now() }
            : { resolvedAt: undefined }),
        });
        if (status === "resolved" && issue.status !== "resolved")
          try {
            await options.alerts?.resolved(updated);
          } catch {
            options.logger?.error("Alert evaluation failed", {
              projectId: issue.projectId,
            });
          }
        return updated;
      } catch (error) {
        if (!(error instanceof VersionConflictError) || attempt === 2)
          throw error;
      }
    }
    throw new VersionConflictError("Conflict");
  }
  const ERASURE_STATES: readonly ErasureStatus[] = [
    "received",
    "active-purged",
    "archive-masked",
    "archive-erased",
    "done",
  ];
  /** The ledger entry as the API shows it: the selector names its kind only, never the subject. */
  function erasureJson(request: ErasureRequest) {
    const common = {
      id: request.id,
      projectId: request.projectId,
      state: request.state,
      requestedAt: request.requestedAt,
      stateChangedAt: request.stateChangedAt,
      ...(request.maskSnapshotId !== undefined
        ? { maskSnapshotId: request.maskSnapshotId }
        : {}),
      ...(request.rewriteSnapshotId !== undefined
        ? { rewriteSnapshotId: request.rewriteSnapshotId }
        : {}),
    };
    return request.state === "done"
      ? {
          ...common,
          selectorHash: request.selectorHash,
          completedAt: request.completedAt,
        }
      : {
          ...common,
          selector:
            request.selector.kind === "eventIds"
              ? {
                  kind: "eventIds",
                  count: request.selector.eventIds.length,
                }
              : { kind: request.selector.kind },
        };
  }
  const erasure = options.erasure;
  function needScope(
    c: import("hono").Context<Env>,
    scope: "erasure:read" | "erasure:write",
  ): Response | null {
    return c.get("token").scopes.includes(scope)
      ? null
      : c.json({ detail: "Insufficient scope" }, 403);
  }
  if (!erasure) {
    app.on(
      ["GET", "POST"],
      "/api/0/projects/:org/:project/erasure-requests",
      async (c) => {
        const p = await project(
          c.req.param("org"),
          c.req.param("project"),
          c.get("token"),
        );
        if (!p) return c.json({ detail: "Not found" }, 404);
        return c.json(
          { detail: "Subject erasure is unavailable until M4" },
          501,
        );
      },
    );
  } else {
    app.post("/api/0/projects/:org/:project/erasure-requests", async (c) => {
      const denied = needScope(c, "erasure:write");
      if (denied) return denied;
      const p = await project(
        c.req.param("org"),
        c.req.param("project"),
        c.get("token"),
      );
      if (!p) return c.json({ detail: "Not found" }, 404);
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ detail: "The body must be JSON" }, 400);
      }
      try {
        const request = await erasure.request(p.id, parseSubjectSelector(body));
        return c.json(erasureJson(request), 202);
      } catch (error) {
        if (error instanceof InvalidErasureRequestError)
          return c.json({ detail: error.message }, 400);
        throw error;
      }
    });
    app.get("/api/0/projects/:org/:project/erasure-requests", async (c) => {
      const denied = needScope(c, "erasure:read");
      if (denied) return denied;
      allowed(c, ["state", "cursor", "limit", "per_page"]);
      const p = await project(
        c.req.param("org"),
        c.req.param("project"),
        c.get("token"),
      );
      if (!p) return c.json({ detail: "Not found" }, 404);
      const state = c.req.query("state");
      if (state && !ERASURE_STATES.includes(state as ErasureStatus))
        throw new UnsupportedQueryError("Unsupported state filter");
      const page = await erasure.list({
        projectId: p.id,
        ...(state ? { state: state as ErasureStatus } : {}),
        cursor: (c.req.query("cursor") || undefined) as Cursor | undefined,
        limit: size(c.req.query("limit") ?? c.req.query("per_page")),
      });
      link(c, page.nextCursor);
      return c.json(page.items.map(erasureJson));
    });
    app.get("/api/0/projects/:org/:project/erasure-requests/:id", async (c) => {
      const denied = needScope(c, "erasure:read");
      if (denied) return denied;
      const p = await project(
        c.req.param("org"),
        c.req.param("project"),
        c.get("token"),
      );
      if (!p) return c.json({ detail: "Not found" }, 404);
      const request = await erasure.get(p.id, c.req.param("id") as ErasureId);
      return request
        ? c.json(erasureJson(request))
        : c.json({ detail: "Not found" }, 404);
    });
    // Operator override of the main-queue drain wait (D8): the caller asserts that no queued
    // message of the subject remains. Irreversible in effect, hence the write scope.
    app.post(
      "/api/0/projects/:org/:project/erasure-requests/:id/confirm-drain",
      async (c) => {
        const denied = needScope(c, "erasure:write");
        if (denied) return denied;
        const p = await project(
          c.req.param("org"),
          c.req.param("project"),
          c.get("token"),
        );
        if (!p) return c.json({ detail: "Not found" }, 404);
        return (await erasure.confirmDrain(
          p.id,
          c.req.param("id") as ErasureId,
        ))
          ? c.json({ confirmed: true }, 202)
          : c.json({ detail: "Not found" }, 404);
      },
    );
  }
  app.get("/api/0/issues/:id/events", async (c) => {
    allowed(c, ["cursor", "limit", "start", "end", "statsPeriod", "query"]);
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const { from, to, cursor, next } = eventsWindow(c);
    const filter = parseEventFilter(c.req.query("query") ?? "");
    const request = {
      projectId: issue.projectId,
      issueId: issue.id,
      order: "desc" as const,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      cursor,
      limit: size(c.req.query("limit")),
    };
    // A filtered page can be short, even empty, with a cursor: `link` says so (`results="true"`).
    const page = await events.listByIssueFiltered(request, filter);
    link(c, next(page.nextCursor));
    return c.json(
      await Promise.all(page.items.map((event) => renderEvent(event, issue))),
    );
  });
  // errtraq extension for the UI's trend chart: the issue's event counts per hour (`24h`) or day
  // (`7d`, `14d`, `30d`, the default) for `query=` filters, which the per-hour statistics cannot
  // answer (they have no per-tag breakdown). Counted by a bounded walk of the issue's events:
  // `complete: false` means only the newest `examined` events of the window were counted.
  app.get("/api/0/issues/:id/event-counts", async (c) => {
    allowed(c, ["statsPeriod", "query"]);
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const period = c.req.query("statsPeriod") || "30d";
    const shape = EVENT_COUNT_PERIODS[period];
    if (!shape)
      throw new UnsupportedQueryError(
        `Invalid statsPeriod: ${period} (use 24h, 7d, 14d or 30d)`,
      );
    const filter = parseEventFilter(c.req.query("query") ?? "");
    const current =
      Math.floor(Date.parse(clock.now()) / 1000 / shape.step) * shape.step;
    const start = current - (shape.points - 1) * shape.step;
    const result = await events.countByIssueFiltered(
      {
        projectId: issue.projectId,
        issueId: issue.id,
        from: new Date(start * 1000).toISOString() as Timestamp,
      },
      filter,
      { step: shape.step },
    );
    return c.json({
      step: shape.step,
      points: Array.from({ length: shape.points }, (_, i) => {
        const time = start + i * shape.step;
        return [time, result.counts.get(time) ?? 0];
      }),
      examined: result.examined,
      complete: result.complete,
    });
  });
  // The single-event routes take the events list's `query=`, `statsPeriod` / `start` / `end` (an
  // errtraq addition): `latest` and `oldest` are then the newest and oldest matching events, and
  // `previousEventID` / `nextEventID` the adjacent matching ones, so a pager stays in the list.
  app.get("/api/0/issues/:id/events/latest", async (c) => {
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const scope = eventScope(c);
    // The pointer's event can be gone (erasure, retention); fall back to the newest remaining
    // event through the federated reader and 404 only when none is left.
    const event = isScoped(scope)
      ? await firstEvent(issue, "desc", undefined, scope)
      : ((await events.getEvent(
          issue.projectId,
          issue.lastEventId,
          issue.lastEventReceivedAt,
        )) ?? (await firstEvent(issue, "desc")));
    return event
      ? c.json(await renderEventWithNeighbours(event, issue, scope))
      : c.json({ detail: "Not found" }, 404);
  });
  app.get("/api/0/issues/:id/events/oldest", async (c) => {
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const scope = eventScope(c);
    const event = await firstEvent(issue, "asc", undefined, scope);
    return event
      ? c.json(await renderEventWithNeighbours(event, issue, scope))
      : c.json({ detail: "Not found" }, 404);
  });
  app.get("/api/0/issues/:id/events/:event", async (c) => {
    const issue = await scopedIssue(c.req.param("id"), c.get("token"));
    if (!issue) return c.json({ detail: "Not found" }, 404);
    const scope = eventScope(c);
    const event = await events.getEvent(
      issue.projectId,
      c.req.param("event") as EventId,
    );
    return event && event.issueId === issue.id
      ? c.json(await renderEventWithNeighbours(event, issue, scope))
      : c.json({ detail: "Not found" }, 404);
  });
  /** Overflow payloads of a page, fetched with bounded concurrency; failures degrade to {}. */
  async function overflowPayloads(
    items: readonly StoredEvent[],
  ): Promise<Map<EventId, Record<string, unknown>>> {
    const payloads = new Map<EventId, Record<string, unknown>>();
    const overflow = items.filter((event) => event.payloadBlobKey);
    let nextOverflow = 0;
    await Promise.all(
      Array.from(
        { length: Math.min(EVENTS_PAYLOAD_CONCURRENCY, overflow.length) },
        async () => {
          for (let event = overflow[nextOverflow++]; event; ) {
            try {
              payloads.set(event.eventId, await payloadOf(event));
            } catch (error) {
              options.logger?.warn?.("Event payload unavailable for list", {
                projectId: event.projectId,
                eventId: event.eventId,
                reason: error instanceof Error ? error.message : String(error),
              });
            }
            event = overflow[nextOverflow++];
          }
        },
      ),
    );
    return payloads;
  }
  // Sentry's Discover table (`GET /organizations/{org}/events/`), as far as Errtraq can answer it
  // exactly, for Grafana's Sentry data source "Events" query (GRAFANA_PLAN.md GF-b): one project,
  // newest first (or oldest with `sort=timestamp`), the events list's `query=` grammar plus
  // `issue:<id>` and repeated `environment`, and `field` columns from a fixed set or tags. An
  // aggregate, an unknown column or another sort is refused. The answer is one page; a filter that
  // matches too few of the events the walk may examine is refused rather than shown short.
  app.get("/api/0/organizations/:org/events", async (c) => {
    allowed(c, [
      "field",
      "query",
      "start",
      "end",
      "statsPeriod",
      "sort",
      "per_page",
      "limit",
      "project",
      "environment",
    ]);
    const org = await orgBySlug(c.req.param("org"), c.get("token"));
    if (!org || org.id !== c.get("token").orgId)
      return c.json({ detail: "Not found" }, 404);
    const ids = c.req.queries("project") ?? [];
    if (ids.length !== 1 || !ids[0])
      return c.json({ detail: "Exactly one project is required" }, 400);
    const p = await store.projects.get(ids[0] as ProjectId);
    if (!p || p.orgId !== org.id) return c.json({ detail: "Not found" }, 404);
    const fields = c.req.queries("field")?.filter(Boolean) ?? [];
    const columns = fields.length ? fields : ["id", "title", "timestamp"];
    if (columns.length > DISCOVER_MAX_FIELDS)
      throw new UnsupportedQueryError(
        `At most ${DISCOVER_MAX_FIELDS} fields are supported`,
      );
    for (const field of columns)
      if (
        !(DISCOVER_FIELDS as readonly string[]).includes(field) &&
        !DISCOVER_TAG_FIELD.test(field)
      )
        throw new UnsupportedQueryError(
          field.includes("(")
            ? `Unsupported field: ${field} (aggregates are not supported; use the events-stats query for counts)`
            : `Unsupported field: ${field}`,
        );
    const sort = c.req.query("sort") || "-timestamp";
    if (sort !== "-timestamp" && sort !== "timestamp")
      throw new UnsupportedQueryError(
        `Unsupported sort: ${sort} (use timestamp or -timestamp)`,
      );
    // `issue:<id>` narrows to one issue's own index; the rest is the events list's grammar.
    let issueId: IssueId | undefined;
    const rest = (c.req.query("query") ?? "").replace(
      /(^|\s)issue(?:\.id)?:(\S+)/g,
      (_match, space: string, id: string) => {
        if (issueId && issueId !== id)
          throw new UnsupportedQueryError("At most one issue is supported");
        issueId = id as IssueId;
        return space;
      },
    );
    const filter = parseEventFilter(rest);
    const environments = (c.req.queries("environment") ?? []).filter(Boolean);
    if (environments.length)
      filter.push({
        key: "environment",
        value: environments.map((e) =>
          e.replaceAll("\\", "\\\\").replaceAll("*", "\\*"),
        ),
      });
    const { from, to } = eventsPeriod(c);
    const limit = Math.min(
      compatSize(c.req.query("per_page") ?? c.req.query("limit")),
      100,
    );
    const items: StoredEvent[] = [];
    let cursor: Cursor | undefined;
    for (let walks = 0; ; walks++) {
      const page = await events.listByIssueFiltered(
        {
          projectId: p.id,
          ...(issueId ? { issueId } : {}),
          order: sort === "timestamp" ? "asc" : "desc",
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
          ...(cursor ? { cursor } : {}),
          limit: limit - items.length,
        },
        filter,
      );
      items.push(...page.items);
      cursor = page.nextCursor ?? undefined;
      if (items.length >= limit || !cursor) break;
      if (walks + 1 >= DISCOVER_MAX_WALKS)
        throw new UnsupportedQueryError(
          "The filter matched too few of the events it may examine; narrow the time range",
        );
    }
    const payloads = fields.some((f) => f === "message")
      ? await overflowPayloads(items)
      : new Map<EventId, Record<string, unknown>>();
    const issues = new Map<IssueId, Promise<Issue | null>>();
    const issueOf = (id: IssueId) => {
      let issue = issues.get(id);
      if (!issue) {
        issue = store.issues.get(p.id, id);
        issues.set(id, issue);
      }
      return issue;
    };
    const data = await Promise.all(
      items.map(async (event) => {
        const issue = await issueOf(event.issueId);
        const payload = payloads.get(event.eventId) ?? event.payload;
        const value = (field: string): unknown => {
          switch (field) {
            case "id":
              return event.eventId;
            case "title":
              return issue?.title ?? "";
            case "message":
              return (
                (payload.message as string | undefined) ??
                ((payload.logentry as Record<string, unknown> | undefined)
                  ?.formatted as string | undefined) ??
                ""
              );
            case "timestamp":
              return event.timestamp;
            case "level":
              return event.level;
            case "environment":
              return event.environment ?? null;
            case "release":
              return event.release ?? null;
            case "issue":
            case "issue.id":
              return event.issueId;
            case "project":
              return p.slug;
            case "project.id":
              return p.id;
            case "culprit":
              return issue?.culprit ?? null;
            case "platform":
              return (payload.platform as string | undefined) ?? null;
            case "event.type":
              return issue?.type ?? "error";
            default: {
              const key = /^tags\[(.+)\]$/.exec(field)?.[1] ?? field;
              return event.tags[key] ?? null;
            }
          }
        };
        return Object.fromEntries(columns.map((f) => [f, value(f)]));
      }),
    );
    return c.json({
      data,
      meta: {
        fields: Object.fromEntries(
          columns.map((f) => [f, f === "timestamp" ? "date" : "string"]),
        ),
      },
    });
  });
  // Sentry's events-stats (`GET /organizations/{org}/events-stats/`), for Grafana's Sentry data
  // source "Events Stats" query (GRAFANA_PLAN.md GF-c, owner decision Q2): `count()` per issue
  // only, from the per-issue hourly counters (capability `issueStats`). Grouped by `issue` (or
  // `title`), the top `topEvents` issues by count in the range, among those last seen since its
  // start; or one issue's series with `query=issue:<id>`. Buckets are whole hours or longer (a
  // shorter `interval` is widened), at most 31 days. With no group-by and no query it is the
  // project-wide total (the sharded project counters; events before a store gained them are not
  // counted), answered as one series like a single issue. Another `yAxis`, any other filter or
  // group-by is refused. The answer is Sentry's shape: per series
  // `{ data: [[unixSeconds, [{ count }]], ...], order }`, every series on the same timestamps.
  app.get("/api/0/organizations/:org/events-stats", async (c) => {
    allowed(c, [
      "field",
      "yAxis",
      "query",
      "start",
      "end",
      "statsPeriod",
      "interval",
      "partial",
      "excludeOther",
      "sort",
      "topEvents",
      "project",
      "environment",
    ]);
    const org = await orgBySlug(c.req.param("org"), c.get("token"));
    if (!org || org.id !== c.get("token").orgId)
      return c.json({ detail: "Not found" }, 404);
    const ids = c.req.queries("project") ?? [];
    if (ids.length !== 1 || !ids[0])
      return c.json({ detail: "Exactly one project is required" }, 400);
    const p = await store.projects.get(ids[0] as ProjectId);
    if (!p || p.orgId !== org.id) return c.json({ detail: "Not found" }, 404);
    const stats = statsRepo("issueStats");
    const yAxis = (c.req.queries("yAxis") ?? []).filter(Boolean);
    if (yAxis.some((y) => y !== "count()") || yAxis.length > 1)
      throw new UnsupportedQueryError("Only yAxis=count() is supported");
    const groupBy = (c.req.queries("field") ?? []).filter(
      (f) => f && f !== "count()",
    );
    if (
      groupBy.length > 1 ||
      (groupBy[0] && !["issue", "title"].includes(groupBy[0]))
    )
      throw new UnsupportedQueryError(
        "Event counts can be grouped by issue (or title) only",
      );
    if ((c.req.queries("environment") ?? []).some(Boolean))
      throw new UnsupportedQueryError(
        "Event counts cannot be filtered by environment",
      );
    const query = (c.req.query("query") ?? "").trim();
    const single = /^issue(?:\.id)?:(\S+)$/.exec(query)?.[1] as
      | IssueId
      | undefined;
    if (query && !single)
      throw new UnsupportedQueryError(
        "Event counts take no filter but issue:<id>",
      );
    // No group-by and no issue filter: the project-wide total (sharded project counters).
    const projectWide = !single && !groupBy[0];
    // The range: start (required, directly or through statsPeriod) to end (default now).
    const period = eventsPeriod(c);
    const nowMs = Date.parse(clock.now());
    if (!period.from)
      throw new UnsupportedQueryError("start or statsPeriod is required");
    const fromMs = Date.parse(period.from);
    const toMs = period.to ? Date.parse(period.to) : nowMs;
    if (toMs <= fromMs)
      throw new UnsupportedQueryError("start must be before end");
    if (toMs - fromMs > STATS_MAX_RANGE_MS)
      throw new UnsupportedQueryError("The range is limited to 31 days");
    // The bucket width: the requested interval rounded up to whole hours, at least one hour.
    const interval = c.req.query("interval") || "1h";
    const match = /^([1-9]\d{0,6})([smhdw])$/.exec(interval);
    const intervalMs = match
      ? Number(match[1]) * (EVENTS_PERIOD_UNIT_MS[match[2] ?? ""] ?? Number.NaN)
      : Number.NaN;
    if (!Number.isFinite(intervalMs))
      throw new UnsupportedQueryError(`Invalid interval: ${interval}`);
    const step = Math.max(HOUR_MS, Math.ceil(intervalMs / HOUR_MS) * HOUR_MS);
    const first = Math.floor(fromMs / step) * step;
    const times: number[] = [];
    for (let t = first; t < toMs; t += step) times.push(t);
    const top = Number(c.req.query("topEvents") || "10");
    if (!Number.isInteger(top) || top < 1 || top > 10)
      throw new UnsupportedQueryError("topEvents must be 1 to 10");
    // Candidates: the one issue, or every issue last seen since the range began (bounded).
    let candidates: Issue[];
    if (projectWide) {
      candidates = [];
    } else if (single) {
      const issue = await store.issues.get(p.id, single);
      if (!issue) return c.json({ detail: "Not found" }, 404);
      candidates = [issue];
    } else {
      candidates = [];
      let cursor: Cursor | undefined;
      for (let pages = 0; ; pages++) {
        const page = await store.issues.list({
          projectId: p.id,
          sort: "lastSeen",
          from: new Date(fromMs).toISOString() as Timestamp,
          ...(cursor ? { cursor } : {}),
          limit: 100,
        });
        candidates.push(...page.items);
        cursor = page.nextCursor ?? undefined;
        if (!cursor) break;
        if (pages + 1 >= STATS_MAX_ISSUE_PAGES)
          throw new UnsupportedQueryError(
            `More than ${STATS_MAX_ISSUE_PAGES * 100} issues were seen in the range; narrow it`,
          );
      }
    }
    const range = {
      from: new Date(
        Math.floor(fromMs / HOUR_MS) * HOUR_MS,
      ).toISOString() as Timestamp,
      to: new Date(toMs).toISOString() as Timestamp,
    };
    const counts = new Map<IssueId, number[]>();
    const bucketed = (rows: Array<{ hour: string; count: number }>) => {
      const buckets = times.map(() => 0);
      for (const { hour, count } of rows) {
        const at = Date.parse(hour);
        if (at < fromMs - (fromMs % HOUR_MS) || at >= toMs) continue;
        const index = Math.floor((at - first) / step);
        if (index >= 0 && index < buckets.length)
          buckets[index] = (buckets[index] ?? 0) + count;
      }
      return buckets;
    };
    if (projectWide) {
      // One series, the shape of a single-issue answer.
      const buckets = bucketed(await stats.projectSeries(p.id, range));
      return c.json({
        data: times.map((t, i) => [t / 1000, [{ count: buckets[i] ?? 0 }]]),
      });
    }
    for (let i = 0; i < candidates.length; i += 100) {
      const rows = await stats.series(
        p.id,
        candidates.slice(i, i + 100).map((issue) => issue.id),
        range,
      );
      for (const row of rows) {
        counts.set(row.issueId, bucketed(row.buckets));
      }
    }
    const series = (issueId: IssueId) => {
      const buckets = counts.get(issueId) ?? times.map(() => 0);
      return times.map((t, i) => [t / 1000, [{ count: buckets[i] ?? 0 }]]);
    };
    if (single && !groupBy[0]) return c.json({ data: series(single) });
    const total = (issue: Issue) =>
      (counts.get(issue.id) ?? []).reduce((sum, n) => sum + n, 0);
    const ranked = candidates
      .map((issue) => ({ issue, total: total(issue) }))
      .filter((row) => row.total > 0)
      .sort(
        (a, b) =>
          b.total - a.total ||
          (a.issue.id < b.issue.id ? -1 : a.issue.id > b.issue.id ? 1 : 0),
      )
      .slice(0, top);
    const body: Record<string, unknown> = {};
    ranked.forEach(({ issue }, order) => {
      // The series name is the group value; titles can repeat, so a repeated one takes its id.
      let label: string =
        groupBy[0] === "title" ? issue.title || issue.id : issue.id;
      if (label in body || label === "data" || label === "order")
        label = `${label} (${issue.id})`;
      body[label] = { data: series(issue.id), order };
    });
    return c.json(body);
  });
  // Sentry's "List a Project's Error Events" (docs.sentry.io/api/events/list-a-projects-error-events/,
  // read 2026-11-29): newest first by receivedAt, Link-paged. `start` / `end` (ISO-8601, [start, end))
  // and `statsPeriod` (`<n>s|m|h|d|w`, meaning the last period) are supported; as in Sentry the two
  // forms are mutually exclusive (400). `full` and `sample` are rejected. `message` comes from the
  // payload: an overflow payload blob is fetched for the rows of the page that need it (bounded
  // concurrency; a missing or unreadable blob leaves `message` empty and logs a warning). `level` is
  // an errtraq addition. Covers the archive too through the federated read path.
  app.get("/api/0/projects/:org/:project/events", async (c) => {
    const p = await project(
      c.req.param("org"),
      c.req.param("project"),
      c.get("token"),
    );
    if (!p) return c.json({ detail: "Not found" }, 404);
    allowed(c, ["cursor", "limit", "per_page", "start", "end", "statsPeriod"]);
    const { from, to, cursor, next } = eventsWindow(c);
    const page = await events.listByIssue({
      projectId: p.id,
      order: "desc",
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      cursor,
      limit: size(c.req.query("limit") ?? c.req.query("per_page")),
    });
    const payloads = await overflowPayloads(page.items);
    link(c, next(page.nextCursor));
    const issues = new Map<IssueId, Promise<Issue | null>>();
    return c.json(
      await Promise.all(
        page.items.map(async (event) => {
          let issue = issues.get(event.issueId);
          if (!issue) {
            issue = store.issues.get(p.id, event.issueId);
            issues.set(event.issueId, issue);
          }
          const owner = await issue;
          const payload = payloads.get(event.eventId) ?? event.payload;
          return {
            id: event.eventId,
            eventID: event.eventId,
            groupID: event.issueId,
            projectID: event.projectId,
            title: owner?.title ?? "",
            message:
              (payload.message as string | undefined) ??
              ((payload.logentry as Record<string, unknown> | undefined)
                ?.formatted as string | undefined) ??
              "",
            culprit: owner?.culprit ?? null,
            metadata: owner?.metadata ?? {},
            platform: (payload.platform as string | undefined) ?? null,
            "event.type": owner?.type ?? "error",
            location: null,
            crashFile: null,
            dateCreated: event.timestamp,
            dateReceived: event.receivedAt,
            tags: Object.entries(event.tags).map(([key, value]) => ({
              key,
              value,
            })),
            user: event.user
              ? {
                  id: event.user.id,
                  email: event.user.email,
                  username: event.user.username,
                  ip_address: event.user.ipAddress,
                }
              : null,
            level: event.level,
            release: event.release ?? null,
            environment: event.environment ?? null,
          };
        }),
      ),
    );
  });
  app.get("/api/0/projects/:org/:project/events/:event", async (c) => {
    const p = await project(
      c.req.param("org"),
      c.req.param("project"),
      c.get("token"),
    );
    if (!p) return c.json({ detail: "Not found" }, 404);
    const event = await events.getEvent(p.id, c.req.param("event") as EventId);
    if (!event) return c.json({ detail: "Not found" }, 404);
    const issue = await store.issues.get(p.id, event.issueId);
    return issue
      ? c.json(await renderEventWithNeighbours(event, issue))
      : c.json({ detail: "Not found" }, 404);
  });
  const ids = options.ids ?? new WebCryptoIdGen();
  addAlertRoutes(app, {
    store,
    ids,
    ...(options.alertChannels ? { channels: options.alertChannels } : {}),
    ...(options.alertLastKv ? { kv: options.alertLastKv } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    project: (c) =>
      project(
        c.req.param("org") ?? "",
        c.req.param("project") ?? "",
        c.get("token"),
      ),
  });
  addReleaseRoutes(app, {
    publicOrigin,
    store,
    clock,
    ids,
    blobs: options.blobs,
    archiveConfigured: options.archive !== undefined,
    bundles: options.blobs
      ? new ArtifactBundleService({
          releases: store.releases,
          blobs: options.blobs,
          clock,
          ids,
          limits: options.chunkUpload,
        })
      : undefined,
  });
  return app;
}
