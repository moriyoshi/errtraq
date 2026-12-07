import {
  type InfiniteData,
  type QueryClient,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/solid-query";
import { type Accessor, createEffect, createSignal, onCleanup } from "solid-js";
import { token } from "../auth/session";
import { type EventRange, rangeStart } from "../lib/search";
import { api } from "./instance";
import { pendingWrite } from "./pending-write";
import {
  type Capabilities,
  capabilitiesSchema,
  eventCountsSchema,
  eventSchema,
  eventsSchema,
  type IssueStatus,
  issueSchema,
  issuesSchema,
  organizationsSchema,
  projectsSchema,
  tagSchema,
  tagsSchema,
  tagValuesSchema,
  whoamiSchema,
} from "./schemas";

export const PAGE_SIZE = 25;

export const keys = {
  whoami: ["whoami"] as const,
  orgs: ["organizations"] as const,
  projects: (org: string) => ["projects", org] as const,
  issues: (
    org: string,
    project: string,
    filter: IssueFilter,
    statsPeriod?: string,
  ) => ["issues", org, project, filter, statsPeriod ?? ""] as const,
  issue: (id: string) => ["issue", id] as const,
  event: (issueId: string, which: string, range = "", q = "") =>
    ["event", issueId, which, range, q] as const,
  events: (issueId: string, range = "", q = "") =>
    ["events", issueId, range, q] as const,
  projectEvents: (org: string, project: string, range: string) =>
    ["project-events", org, project, range] as const,
  tags: (issueId: string) => ["tags", issueId] as const,
  tagValues: (issueId: string, key: string) =>
    ["tag-values", issueId, key] as const,
};

export interface IssueFilter {
  status: IssueStatus;
  sort: "date" | "new" | "freq";
  q: string;
  /** Last seen within a period ending now; never together with `start` / `end`. */
  range?: Exclude<EventRange, "all"> | undefined;
  /** Last seen in [start, end); ISO 8601. */
  start?: string | undefined;
  end?: string | undefined;
}

/** A list's time window: a period ending now (`statsPeriod`) or absolute bounds, never both. */
export interface ListPeriod {
  range?: string | undefined;
  start?: string | undefined;
  end?: string | undefined;
}

/** The window as query parameters (absent ones are left out of the URL). */
function periodQuery(period: ListPeriod) {
  return {
    statsPeriod: period.range,
    start: period.start,
    end: period.end,
  };
}

/** The window in a query key. */
function periodKey(period: ListPeriod): string {
  return period.range ?? `${period.start ?? ""}..${period.end ?? ""}`;
}

const enc = encodeURIComponent;

export function useWhoami() {
  return useQuery(() => ({
    queryKey: [...keys.whoami, token()],
    queryFn: ({ signal }) => api.get("/api/0/", whoamiSchema, { signal }),
    staleTime: 5 * 60_000,
  }));
}

const NO_CAPABILITIES: Capabilities = capabilitiesSchema.parse({});

/** What the token may do and what the store can serve, defaulting to the most restrictive. */
export function usePermissions() {
  const whoami = useWhoami();
  return {
    /** Unknown scopes (servers that do not report them) allow the action; the server decides. */
    canWrite: (): boolean => {
      const scopes = whoami.data?.auth?.scopes;
      return scopes === undefined ? true : scopes.includes("event:write");
    },
    /** The alert rules need `alerts:read` / `alerts:write`, which no event scope implies. */
    canReadAlerts: (): boolean => {
      const scopes = whoami.data?.auth?.scopes;
      return scopes === undefined ? true : scopes.includes("alerts:read");
    },
    canWriteAlerts: (): boolean => {
      const scopes = whoami.data?.auth?.scopes;
      return scopes === undefined ? true : scopes.includes("alerts:write");
    },
    capabilities: (): Capabilities => ({
      ...NO_CAPABILITIES,
      ...whoami.data?.errtraq?.capabilities,
    }),
  };
}

export function useOrganizations() {
  return useQuery(() => ({
    queryKey: keys.orgs,
    queryFn: ({ signal }) =>
      api.get("/api/0/organizations/", organizationsSchema, { signal }),
  }));
}

export function useProjects(org: Accessor<string>) {
  return useInfiniteQuery(() => ({
    queryKey: keys.projects(org()),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) =>
      api.page(`/api/0/organizations/${enc(org())}/projects/`, projectsSchema, {
        query: { cursor: pageParam, per_page: 100 },
        signal,
      }),
    getNextPageParam: (last) => last.next,
  }));
}

interface IssuePageParam {
  cursor: string;
  /** The start a period resolved to on the first page. */
  start?: string | undefined;
}

export function useIssues(
  org: Accessor<string>,
  project: Accessor<string>,
  filter: Accessor<IssueFilter>,
  /** `"24h"` asks for hourly sparkline points; only for stores that report `issueStats`. */
  statsPeriod: Accessor<"24h" | undefined> = () => undefined,
) {
  return useInfiniteQuery(() => ({
    queryKey: keys.issues(org(), project(), filter(), statsPeriod()),
    // A period resolves to a start when the first page loads, and the pages after it keep that
    // start: the server binds a cursor to the range it was issued for.
    initialPageParam: { cursor: "" } as IssuePageParam,
    queryFn: async ({ pageParam, signal }) => {
      const f = filter();
      const start =
        f.start ??
        pageParam.start ??
        (f.range ? rangeStart(f.range, new Date()) : undefined);
      const page = await api.page(
        `/api/0/projects/${enc(org())}/${enc(project())}/issues/`,
        issuesSchema,
        {
          query: {
            query: `is:${f.status}${f.q ? ` ${f.q}` : ""}`,
            sort: f.sort,
            limit: PAGE_SIZE,
            cursor: pageParam.cursor,
            statsPeriod: statsPeriod(),
            start,
            end: f.end,
          },
          signal,
        },
      );
      return { ...page, start };
    },
    getNextPageParam: (last): IssuePageParam | undefined =>
      last.next ? { cursor: last.next, start: last.start } : undefined,
  }));
}

export function useIssue(id: Accessor<string>) {
  return useQuery(() => ({
    queryKey: keys.issue(id()),
    queryFn: ({ signal }) =>
      api.get(`/api/0/issues/${enc(id())}/`, issueSchema, { signal }),
  }));
}

/** Tag facets of one issue (top values per allow-listed key). */
export function useTags(issueId: Accessor<string>, enabled: Accessor<boolean>) {
  return useQuery(() => ({
    queryKey: keys.tags(issueId()),
    enabled: enabled(),
    queryFn: ({ signal }) =>
      api.get(`/api/0/issues/${enc(issueId())}/tags/`, tagsSchema, { signal }),
  }));
}

export function useTag(issueId: Accessor<string>, key: Accessor<string>) {
  return useQuery(() => ({
    queryKey: [...keys.tags(issueId()), key()] as const,
    queryFn: ({ signal }) =>
      api.get(
        `/api/0/issues/${enc(issueId())}/tags/${enc(key())}/`,
        tagSchema,
        { signal },
      ),
  }));
}

/** All values of one tag key, paged by cursor. */
export function useTagValues(issueId: Accessor<string>, key: Accessor<string>) {
  return useInfiniteQuery(() => ({
    queryKey: keys.tagValues(issueId(), key()),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) =>
      api.page(
        `/api/0/issues/${enc(issueId())}/tags/${enc(key())}/values/`,
        tagValuesSchema,
        { query: { limit: PAGE_SIZE, cursor: pageParam }, signal },
      ),
    getNextPageParam: (last) => last.next,
  }));
}

/** `which` is an event id, `"latest"` or `"oldest"`. */
/**
 * One event of an issue (an id, `latest` or `oldest`). With the events list's filter, `latest`,
 * `oldest` and the previous / next neighbours stay inside what the list shows.
 */
export function useEvent(
  issueId: Accessor<string>,
  which: Accessor<string>,
  filter: Accessor<IssueEventsFilter> = () => ({}),
) {
  return useQuery(() => ({
    queryKey: keys.event(issueId(), which(), periodKey(filter()), filter().q),
    queryFn: ({ signal }) =>
      api.get(
        `/api/0/issues/${enc(issueId())}/events/${enc(which())}/`,
        // Loose: fields this UI does not know stay in the object, so the raw view and the JSON
        // download show what the server sent (entry payloads are never stripped either way).
        eventSchema.loose(),
        {
          query: { ...periodQuery(filter()), query: filter().q },
          signal,
        },
      ),
    // Paging keeps the shown event until the next one arrives, so the modal does not flicker.
    placeholderData: (previous) => previous,
  }));
}

/** The filters of an issue's events list: its window and `key:value` terms. */
export interface IssueEventsFilter extends ListPeriod {
  q?: string | undefined;
}

export function useEvents(
  issueId: Accessor<string>,
  filter: Accessor<IssueEventsFilter> = () => ({}),
) {
  return useInfiniteQuery(() => {
    // Read once, with the key: a page fetched for this key must not see a newer filter, or a
    // cursor from the old list would be sent with the new query.
    const id = issueId();
    const f = filter();
    return {
      queryKey: keys.events(id, periodKey(f), f.q),
      initialPageParam: "",
      queryFn: ({ pageParam, signal }) =>
        api.page(`/api/0/issues/${enc(id)}/events/`, eventsSchema, {
          query: {
            limit: PAGE_SIZE,
            cursor: pageParam,
            ...periodQuery(f),
            query: f.q,
          },
          signal,
        }),
      getNextPageParam: (last) => last.next,
    };
  });
}

/** The trend chart's window for a list period: a day hourly, else the last 7, 14 or 30 days. */
export function trendPeriod(
  range: string | undefined,
): "24h" | "7d" | "14d" | "30d" {
  if (range === "1h" || range === "24h") return "24h";
  if (range === "7d" || range === "14d") return range;
  return "30d";
}

/** The issue's filtered event counts for the trend chart; only fetched while filters apply. */
export function useEventCounts(
  issueId: Accessor<string>,
  filter: Accessor<IssueEventsFilter>,
  enabled: Accessor<boolean>,
) {
  return useQuery(() => ({
    queryKey: [
      "event-counts",
      issueId(),
      trendPeriod(filter().range),
      filter().q ?? "",
    ] as const,
    enabled: enabled(),
    queryFn: ({ signal }) =>
      api.get(
        `/api/0/issues/${enc(issueId())}/event-counts/`,
        eventCountsSchema,
        {
          query: {
            statsPeriod: trendPeriod(filter().range),
            query: filter().q,
          },
          signal,
        },
      ),
  }));
}

/** Every event of a project, newest first (the project Events tab). */
export function useProjectEvents(
  org: Accessor<string>,
  project: Accessor<string>,
  /** A period such as `24h`, or absolute bounds; empty means every event. */
  period: Accessor<ListPeriod> = () => ({}),
) {
  return useInfiniteQuery(() => ({
    queryKey: keys.projectEvents(org(), project(), periodKey(period())),
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) =>
      api.page(
        `/api/0/projects/${enc(org())}/${enc(project())}/events/`,
        eventsSchema,
        {
          query: {
            limit: PAGE_SIZE,
            cursor: pageParam,
            ...periodQuery(period()),
          },
          signal,
        },
      ),
    getNextPageParam: (last) => last.next,
  }));
}

export function updateIssueStatus(id: string, status: IssueStatus) {
  return pendingWrite(() =>
    api.get(`/api/0/issues/${encodeURIComponent(id)}/`, issueSchema, {
      method: "PUT",
      body: { status },
      keepalive: true,
    }),
  );
}

/** Flatten the pages of an infinite query. */
export function flatten<T>(
  data: InfiniteData<{ items: T[] }> | undefined,
): T[] {
  return data?.pages.flatMap((p) => p.items) ?? [];
}

interface Pager {
  hasNextPage: boolean;
  isFetching: boolean;
  isError: boolean;
  fetchNextPage: () => unknown;
  data: unknown;
}

/**
 * Infinite scroll on cursors. Returns a ref for the sentinel element below the list. A page can
 * be short or empty and still carry a next cursor, so the sentinel is re-evaluated after every
 * fetch (the effect depends on `data`), not only when it scrolls into view.
 */
export function createSentinel(query: Pager) {
  const [visible, setVisible] = createSignal(false);
  let observer: IntersectionObserver | undefined;
  createEffect(() => {
    void query.data;
    if (visible() && query.hasNextPage && !query.isFetching && !query.isError)
      void query.fetchNextPage();
  });
  onCleanup(() => observer?.disconnect());
  return (element: HTMLElement) => {
    if (typeof IntersectionObserver === "undefined") return;
    observer = new IntersectionObserver(
      (entries) => setVisible(entries.some((e) => e.isIntersecting)),
      { rootMargin: "200px" },
    );
    observer.observe(element);
  };
}

/**
 * Load a list again from its first page, for a Refresh button: new rows come in at the top, and
 * the pages loaded below it are dropped (scrolling loads them again) instead of refetched one by
 * one, which could take as long as the reader scrolled. The rows shown stay until the page lands.
 */
export function refreshFirstPage(
  qc: QueryClient,
  queryKey: readonly unknown[],
) {
  qc.setQueryData<InfiniteData<unknown, unknown>>(queryKey, (data) =>
    data && data.pages.length > 1
      ? {
          pages: data.pages.slice(0, 1),
          pageParams: data.pageParams.slice(0, 1),
        }
      : data,
  );
  return qc.refetchQueries({ queryKey, exact: true });
}

export function refreshIssues(
  qc: QueryClient,
  org: string,
  project: string,
  filter: IssueFilter,
  statsPeriod?: string,
) {
  return refreshFirstPage(qc, keys.issues(org, project, filter, statsPeriod));
}

export function refreshProjectEvents(
  qc: QueryClient,
  org: string,
  project: string,
  period: ListPeriod = {},
) {
  return refreshFirstPage(
    qc,
    keys.projectEvents(org, project, periodKey(period)),
  );
}

export function invalidateIssues(qc: QueryClient, id?: string) {
  void qc.invalidateQueries({ queryKey: ["issues"] });
  if (id) void qc.invalidateQueries({ queryKey: keys.issue(id) });
}
