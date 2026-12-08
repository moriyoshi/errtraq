import { useMutation, useQueryClient } from "@tanstack/solid-query";
import {
  createRoute,
  Link,
  Outlet,
  redirect,
  useLocation,
  useNavigate,
  useParams,
  useSearch,
} from "@tanstack/solid-router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
} from "solid-js";
import {
  flatten,
  type IssueEventsFilter,
  invalidateIssues,
  keys,
  updateIssueStatus,
  useEvent,
  useEventCounts,
  useEvents,
  useIssue,
  usePermissions,
  useTags,
} from "../api/queries";
import type { ErrtraqEvent, Issue, IssueStatus } from "../api/schemas";
import { IssueTrend } from "../components/Charts";
import { ErrorNotice, Level, Loading, Time } from "../components/common";
import { EventFilterBar } from "../components/EventFilterBar";
import { EventView } from "../components/EventView";
import { Icon, type IconName } from "../components/Icons";
import { TagsPanel } from "../components/TagsPanel";
import {
  type EventTerm,
  formatEventTerms,
  type IssueEventsSearch,
  parseEventTerms,
  sameEventTerm,
  validateIssueEventsSearch,
  withEventTerm,
  withoutEventTerm,
} from "../lib/search";
import { useShortcuts } from "../lib/use-shortcuts";
import { nearEnd, virtualWindow } from "../lib/virtual";
import { authedRoute } from "./root";

const ACTIONS: Record<string, { label: string; to: IssueStatus }[]> = {
  unresolved: [
    { label: "Resolve", to: "resolved" },
    { label: "Ignore", to: "ignored" },
  ],
  resolved: [{ label: "Unresolve", to: "unresolved" }],
  ignored: [{ label: "Unresolve", to: "unresolved" }],
};

function IssueHeader(props: { issue: Issue; org: string; project: string }) {
  const qc = useQueryClient();
  const permissions = usePermissions();
  const [failure, setFailure] = createSignal<string | null>(null);
  const mutation = useMutation(() => ({
    mutationFn: (status: IssueStatus) =>
      updateIssueStatus(props.issue.id, status),
    // Optimistic: show the new status at once, restore the snapshot if the server refuses.
    onMutate: async (status: IssueStatus) => {
      setFailure(null);
      const key = keys.issue(props.issue.id);
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<Issue>(key);
      qc.setQueryData<Issue>(key, (old) => (old ? { ...old, status } : old));
      return { previous };
    },
    onError: (error: Error, _status, context) => {
      if (context?.previous)
        qc.setQueryData(keys.issue(props.issue.id), context.previous);
      setFailure(`Could not update the issue: ${error.message}`);
    },
    onSettled: () => invalidateIssues(qc, props.issue.id),
  }));
  // r / i / u act on this issue, limited to the transitions its buttons offer.
  useShortcuts((shortcut) => {
    const to: IssueStatus | undefined =
      shortcut === "resolve"
        ? "resolved"
        : shortcut === "ignore"
          ? "ignored"
          : shortcut === "unresolve"
            ? "unresolved"
            : undefined;
    if (!to || !permissions.canWrite() || mutation.isPending) return false;
    if (!(ACTIONS[props.issue.status] ?? []).some((a) => a.to === to))
      return false;
    mutation.mutate(to);
    return true;
  });
  return (
    <header class="issue-head">
      <nav class="crumbs">
        <Link to="/organizations">Organizations</Link>
        <Link to="/organizations/$org/projects" params={{ org: props.org }}>
          {props.org}
        </Link>
        <Link
          to="/$org/$project/issues"
          params={{ org: props.org, project: props.project }}
        >
          {props.project}
        </Link>
        <span>Issue</span>
      </nav>
      {/* Title and culprit on the left; status and actions beside them when there is room. */}
      <div class="issue-head-main">
        <div class="issue-head-title">
          <div class="issue-title-row">
            <Level level={props.issue.level} />
            <h1 class="issue-title-full">{props.issue.title}</h1>
          </div>
          <p class="muted">{props.issue.culprit ?? ""}</p>
        </div>
        <div class="issue-facts">
          <span class="status" data-status={props.issue.status}>
            {props.issue.status}
          </span>
          <Show when={permissions.canWrite()}>
            <span class="actions">
              <For each={ACTIONS[props.issue.status] ?? []}>
                {(action) => (
                  <button
                    type="button"
                    disabled={mutation.isPending}
                    onClick={() => mutation.mutate(action.to)}
                  >
                    {action.label}
                  </button>
                )}
              </For>
            </span>
          </Show>
        </div>
      </div>
      <Show when={failure()}>
        <p class="notice error" role="alert">
          {failure()}
        </p>
      </Show>
    </header>
  );
}

/** The Facets panel, shown only when the store serves tag facets. */
function IssueFacets(props: { issue: Issue; org: string; project: string }) {
  const permissions = usePermissions();
  const tags = useTags(
    () => props.issue.id,
    () => permissions.capabilities().tagFacets,
  );
  const rawSearch = useSearch({ strict: false }) as () => Record<
    string,
    unknown
  >;
  const navigate = useNavigate();
  const search = () => validateIssueEventsSearch(rawSearch());
  const activeTerms = () => {
    const q = search().q;
    return (q ? parseEventTerms(q) : undefined) ?? [];
  };
  // Clicking a tag value filters the events list by it, leaving the page where it is.
  const go = (next: IssueEventsSearch) =>
    void navigate({
      to: "/$org/$project/issues/$id",
      params: {
        org: props.org,
        project: props.project,
        id: props.issue.id,
      },
      search: next,
      resetScroll: false,
    });
  return (
    <Show when={permissions.capabilities().tagFacets}>
      <Show when={tags.isError}>
        <ErrorNotice error={tags.error} retry={() => tags.refetch()} />
      </Show>
      <Show when={tags.data}>
        {(data) => (
          <TagsPanel
            active={activeTerms()}
            onFilter={(term) =>
              go(
                activeTerms().some((t) => sameEventTerm(t, term))
                  ? withoutEventTerm(search(), term)
                  : withEventTerm(search(), term),
              )
            }
            tags={data()}
          />
        )}
      </Show>
    </Show>
  );
}

/**
 * Scrolls to the URL's `#events` pane once the page has rendered. On a fresh load (or the old
 * `/events` URL) the router looks for the target before the issue arrives and finds none.
 */
function ScrollToPane() {
  const location = useLocation();
  onMount(() => {
    const id = location().hash;
    if (id === "events")
      document.getElementById(id)?.scrollIntoView({ block: "start" });
  });
  return null;
}

function IssueLayout() {
  const params = useParams({ from: "/authed/$org/$project/issues/$id" });
  const issue = useIssue(() => params().id);
  return (
    <>
      <Show when={issue.isError}>
        <ErrorNotice error={issue.error} retry={() => issue.refetch()} />
      </Show>
      <Show when={issue.isPending}>
        <Loading />
      </Show>
      <Show when={issue.data}>
        {(data) => (
          <>
            <IssueHeader
              issue={data()}
              org={params().org}
              project={params().project}
            />
            {/* One Events panel (the trend, the filters and a scrolling list) beside the facets,
                then the selected event (or a tag's values) below. */}
            <div class="issue-overview">
              <section
                id="events"
                class="panel issue-events"
                aria-labelledby="issue-events-heading"
              >
                <header class="panel-head">
                  <h3 id="issue-events-heading">Events</h3>
                  {/* The issue's totals beside the pane title. */}
                  <span class="muted small issue-events-summary">
                    {data().count} events · first{" "}
                    <Time value={data().firstSeen} />, last{" "}
                    <Time value={data().lastSeen} />
                  </span>
                </header>
                <div class="panel-body">
                  <IssueEvents stats={data().stats} />
                </div>
              </section>
              <IssueFacets
                issue={data()}
                org={params().org}
                project={params().project}
              />
            </div>
            {/* The event modal (index route) or a tag's values, below the overview. */}
            <Outlet />
            <ScrollToPane />
          </>
        )}
      </Show>
    </>
  );
}

export const issueRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/$org/$project/issues/$id",
  component: IssueLayout,
});

function EventNav(props: {
  base: { org: string; project: string; id: string };
  previous: string | null | undefined;
  next: string | null | undefined;
  oldest: string | undefined;
  latest: string | undefined;
  current: string;
  /** The URL search for showing another event, keeping the list's filters. */
  searchFor: (event: string) => IssueEventsSearch;
}) {
  // Icon buttons; the label stays the accessible name and the tooltip.
  const link = (
    label: string,
    icon: IconName,
    event: string | null | undefined,
    rel: string,
  ) => (
    <Show
      when={event && event !== props.current}
      fallback={
        <span
          class="btn icon-btn disabled"
          aria-disabled="true"
          role="img"
          aria-label={label}
          title={label}
        >
          <Icon name={icon} />
        </span>
      }
    >
      <Link
        to="/$org/$project/issues/$id"
        params={props.base}
        search={props.searchFor(event ?? "")}
        resetScroll={false}
        class="btn icon-btn"
        rel={rel}
        aria-label={label}
        title={label}
      >
        <Icon name={icon} />
      </Link>
    </Show>
  );
  return (
    <nav class="event-nav" aria-label="Event navigation">
      {link("Oldest", "firstPage", props.oldest, "first")}
      {link("Older", "arrowBack2", props.previous, "prev")}
      {link("Newer", "playArrow", props.next, "next")}
      {link("Latest", "lastPage", props.latest, "last")}
    </nav>
  );
}

/**
 * The selected event in a large modal. `?event=` is the single source of truth: it opens the
 * dialog (a deep link or a reload too) and the Back button closes it. Paging only changes
 * `?event=`, so the dialog stays open and does not animate again.
 */
function IssueEvent() {
  const params = useParams({ from: "/authed/$org/$project/issues/$id/" });
  const search = useSearch({ from: "/authed/$org/$project/issues/$id/" });
  const navigate = useNavigate();
  const open = () => search().event !== undefined;
  // The last event shown: the content keeps reading it while the dialog closes.
  const shown = createMemo<string | undefined>(
    (prev) => search().event ?? prev,
  );
  const searchFor = (event: string) =>
    validateIssueEventsSearch({ ...search(), event });
  const close = () => {
    const { event: _event, ...rest } = search();
    void navigate({
      to: "/$org/$project/issues/$id",
      params: params(),
      search: validateIssueEventsSearch(rest),
      resetScroll: false,
    });
  };
  let dialog!: HTMLDialogElement;
  createEffect(() => {
    if (open()) {
      if (!dialog.open) dialog.showModal();
      return;
    }
    if (!dialog.open) return;
    const id = untrack(shown);
    dialog.close();
    // Back to the row of the event just shown, or to the list when it is not rendered.
    const row = [
      ...document.querySelectorAll<HTMLElement>(".events-table tr[data-event]"),
    ].find((r) => r.dataset.event === id);
    (
      row ??
      document.querySelector<HTMLElement>(".issue-events .events-scroller")
    )?.focus({
      preventScroll: true,
    });
  });
  onCleanup(() => {
    if (dialog?.open) dialog.close();
  });
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the backdrop click is a mouse shortcut; Esc and the Close button are the keyboard ways.
    <dialog
      ref={dialog}
      class="event-modal"
      aria-label="Event details"
      onCancel={(e) => {
        // Esc: let the URL close it, so the dialog and the address never disagree.
        e.preventDefault();
        close();
      }}
      onClose={() => {
        // The browser may close it without a `cancel` (a second Esc): the URL follows.
        if (open()) close();
      }}
      onClick={(e) => {
        // The body fills the dialog, so a click on the dialog itself is a click on the backdrop.
        if (e.target === e.currentTarget) close();
      }}
    >
      <Show when={shown() !== undefined}>
        <EventModalContent
          eventId={shown() as string}
          base={params()}
          searchFor={searchFor}
          filter={listFilter(search())}
          onClose={close}
          active={open()}
        />
      </Show>
    </dialog>
  );
}

/** The events list's filter as the queries take it: its window and its terms. */
const listFilter = (search: IssueEventsSearch): IssueEventsFilter => ({
  range: search.range,
  start: search.start,
  end: search.end,
  q: search.q,
});

function EventModalContent(props: {
  eventId: string;
  base: { org: string; project: string; id: string };
  searchFor: (event: string) => IssueEventsSearch;
  /** The events list's filter: the pager pages within it. */
  filter: IssueEventsFilter;
  onClose: () => void;
  active: boolean;
}) {
  const event = useEvent(
    () => props.base.id,
    () => props.eventId,
    () => props.filter,
  );
  const oldest = useEvent(
    () => props.base.id,
    () => "oldest",
    () => props.filter,
  );
  const latest = useEvent(
    () => props.base.id,
    () => "latest",
    () => props.filter,
  );
  const navigate = useNavigate();
  // [ and ] go to the older and newer event, as the Older / Newer buttons do.
  const go = (shortcut: "previousEvent" | "nextEvent") => {
    const target =
      shortcut === "previousEvent"
        ? event.data?.previousEventID
        : event.data?.nextEventID;
    if (!target || target === event.data?.eventID) return;
    void navigate({
      to: "/$org/$project/issues/$id",
      params: props.base,
      search: props.searchFor(target),
      resetScroll: false,
    });
  };
  // While the event loads, the modal shows the previous one as a placeholder, whose neighbours
  // are the wrong ones: a key pressed then waits for the event (the last press wins).
  const [queued, setQueued] = createSignal<"previousEvent" | "nextEvent">();
  const loading = () => !event.data || event.isPlaceholderData;
  useShortcuts((shortcut) => {
    if (!props.active) return false;
    if (shortcut !== "previousEvent" && shortcut !== "nextEvent") return false;
    if (loading() && !event.isError) setQueued(shortcut);
    else go(shortcut);
    return true;
  });
  createEffect(() => {
    const shortcut = queued();
    if (!shortcut) return;
    if (event.isError || !props.active) setQueued(undefined);
    else if (!loading()) {
      setQueued(undefined);
      untrack(() => go(shortcut));
    }
  });
  let body!: HTMLDivElement;
  // Another event starts at the top of the modal.
  createEffect(
    on(
      () => props.eventId,
      () => {
        body.scrollTop = 0;
      },
      { defer: true },
    ),
  );
  return (
    <div class="event-modal-body" ref={body}>
      <header class="event-modal-head">
        <h2 class="mono event-modal-title">{props.eventId.slice(0, 12)}</h2>
        <Show when={event.data} keyed>
          {(data) => (
            <EventNav
              base={props.base}
              previous={data.previousEventID}
              next={data.nextEventID}
              oldest={oldest.data?.eventID}
              latest={latest.data?.eventID}
              current={data.eventID}
              searchFor={props.searchFor}
            />
          )}
        </Show>
        <button
          type="button"
          class="btn event-modal-close"
          onClick={props.onClose}
        >
          Close
        </button>
      </header>
      <div class="event-modal-content">
        <Show when={event.isError}>
          <ErrorNotice error={event.error} retry={() => event.refetch()} />
        </Show>
        <Show when={event.isPending}>
          <Loading />
        </Show>
        <Show when={event.data} keyed>
          {(data) => <EventView event={data} />}
        </Show>
      </div>
    </div>
  );
}

export const issueEventRoute = createRoute({
  getParentRoute: () => issueRoute,
  path: "/",
  validateSearch: validateIssueEventsSearch,
  component: IssueEvent,
});

/**
 * An event's tags for the events list, as the filters name them: the environment and release
 * first, then the event's own tags in order.
 */
function eventTags(
  event: ErrtraqEvent,
): { key: string; label: string; value: string }[] {
  const out: { key: string; label: string; value: string }[] = [];
  if (event.environment)
    out.push({
      key: "environment",
      label: "Environment",
      value: event.environment,
    });
  if (event.release)
    out.push({ key: "release", label: "Release", value: event.release });
  for (const tag of event.tags)
    if (tag.key !== "environment" && tag.key !== "release" && tag.value)
      out.push({ key: tag.key, label: tag.key, value: tag.value });
  return out;
}

/** A tag pill in the events list, its key in the tooltip; `collapsed` shows only an ellipsis. */
function EventTag(props: { label: string; value: string; collapsed: boolean }) {
  return (
    <span
      class="event-tag"
      classList={{ collapsed: props.collapsed }}
      title={
        props.collapsed
          ? `${props.label}: ${props.value} (the same on every event listed)`
          : props.label
      }
    >
      <Show when={props.collapsed} fallback={props.value}>
        <span aria-hidden="true">…</span>
        <span class="sr-only">{props.value}</span>
      </Show>
    </span>
  );
}

/** Height of one row of the events list, in px; the windowing relies on it being fixed. */
const EVENT_ROW_HEIGHT = 32;
/** Automatic page fetches in a row, before the list asks the user to "Keep searching". */
const AUTO_FETCH_CHAIN = 10;

/**
 * The issue's events, the upper pane of the issue page: a filterable, virtualized list that
 * scrolls on its own. Choosing a row opens that event in a modal without moving the page.
 * Only the rows near the viewport are in the DOM; spacer rows stand in for the rest.
 */
function IssueEvents(props: { stats?: Issue["stats"] }) {
  const params = useParams({ from: "/authed/$org/$project/issues/$id" });
  const rawSearch = useSearch({ strict: false }) as () => Record<
    string,
    unknown
  >;
  const search = createMemo(() => validateIssueEventsSearch(rawSearch()));
  const terms = createMemo(
    () => (search().q ? parseEventTerms(search().q ?? "") : undefined) ?? [],
  );
  const permissions = usePermissions();
  const tags = useTags(
    () => params().id,
    () => permissions.capabilities().tagFacets,
  );
  const events = useEvents(
    () => params().id,
    () => listFilter(search()),
  );
  // With filters on, the trend is counted by the server (the statistics have no tag breakdown).
  const counts = useEventCounts(
    () => params().id,
    () => ({ range: search().range, q: search().q }),
    () => terms().length > 0,
  );
  const rows = () => flatten(events.data);
  // A tag the filters pin to one value, shared by every row listed, adds nothing per row: its
  // pills collapse to an ellipsis (the value stays in the tooltip and for screen readers).
  const collapsed = createMemo(() => {
    const keys = new Set<string>();
    for (const term of terms()) {
      if (term.negate || keys.has(term.key)) continue;
      const values = new Set(
        rows().map(
          (r) => eventTags(r).find((t) => t.key === term.key)?.value ?? "",
        ),
      );
      if (values.size === 1 && !values.has("")) keys.add(term.key);
    }
    return keys;
  });
  const navigate = useNavigate();
  const go = (next: IssueEventsSearch) =>
    void navigate({
      to: "/$org/$project/issues/$id",
      params: params(),
      search: validateIssueEventsSearch({ ...next }),
      resetScroll: false,
    });
  // Filters change the list, never the selection: `event` stays in the URL.
  const setTerms = (next: EventTerm[]) => {
    const { q: _q, ...rest } = search();
    go({ ...rest, ...(next.length ? { q: formatEventTerms(next) } : {}) });
  };
  const filtered = () =>
    terms().length > 0 ||
    search().range !== undefined ||
    search().start !== undefined ||
    search().end !== undefined;
  const selected = () => search().event;
  const choose = (eventID: string) => go({ ...search(), event: eventID });

  let scroller!: HTMLDivElement;
  let head!: HTMLTableSectionElement;
  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewport, setViewport] = createSignal(256);
  const [headHeight, setHeadHeight] = createSignal(EVENT_ROW_HEIGHT);
  const measure = () => {
    setViewport(scroller.clientHeight);
    setHeadHeight(head.offsetHeight);
  };
  onMount(() => {
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    onCleanup(() => observer.disconnect());
  });
  const win = createMemo(() =>
    virtualWindow({
      count: rows().length,
      rowHeight: EVENT_ROW_HEIGHT,
      scrollTop: scrollTop(),
      viewport: viewport(),
      headerHeight: headHeight(),
    }),
  );
  const shown = createMemo(() => rows().slice(win().start, win().end));

  // The Tags column is as wide as the widest loaded row's pills, so none is cut off; the list
  // scrolls sideways when the panel is narrower. The text is measured rather than the rendered
  // rows, so the width does not change as rows scroll in and out of the window.
  const [pill, setPill] = createSignal<{
    font: string;
    /** Padding and border of a pill. */
    inset: number;
    /** A short value's pill is drawn at this width (a collapsed one is not). */
    min: number;
    gap: number;
    /** Horizontal padding of the cell. */
    cell: number;
  }>();
  const measurePill = () => {
    const tag = scroller.querySelector(
      ".event-tags .event-tag:not(.collapsed)",
    );
    const cell = tag?.closest("td");
    if (!tag?.parentElement || !cell) return;
    const style = getComputedStyle(tag);
    const px = (v: string) => Number.parseFloat(v) || 0;
    const cellStyle = getComputedStyle(cell);
    setPill({
      font: `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`,
      inset:
        px(style.paddingLeft) +
        px(style.paddingRight) +
        px(style.borderLeftWidth) +
        px(style.borderRightWidth),
      min: px(style.minWidth),
      gap: px(getComputedStyle(tag.parentElement).columnGap),
      cell: px(cellStyle.paddingLeft) + px(cellStyle.paddingRight),
    });
  };
  createEffect(() => {
    if (shown().length && !pill()) measurePill();
  });
  // A web font that loads after the first measure changes the text widths.
  onMount(() => void document.fonts?.ready.then(measurePill));
  const tagsWidth = createMemo(() => {
    const metrics = pill();
    if (!metrics) return undefined;
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return undefined;
    context.font = metrics.font;
    const widths = new Map<string, number>();
    const textWidth = (text: string) => {
      let width = widths.get(text);
      if (width === undefined) {
        width = context.measureText(text).width;
        widths.set(text, width);
      }
      return width;
    };
    let widest = 0;
    for (const row of rows()) {
      const tags = eventTags(row);
      let width = Math.max(0, tags.length - 1) * metrics.gap;
      for (const tag of tags)
        width += collapsed().has(tag.key)
          ? metrics.inset + textWidth("…")
          : Math.max(metrics.min, metrics.inset + textWidth(tag.value));
      widest = Math.max(widest, width);
    }
    // Rounding up, with a pixel to spare for subpixel text.
    return Math.ceil(widest + metrics.cell) + 1;
  });

  // Fetch the next page when the window nears the end of the loaded rows. A filter can make a
  // page short or empty with a cursor that continues, so this keeps going on its own until the
  // viewport fills or the cursor ends; a user scroll (or "Keep searching") restarts the count.
  const [chain, setChain] = createSignal(0);
  createEffect(() => {
    void events.data;
    if (!events.hasNextPage || events.isFetching || events.isError) return;
    if (!nearEnd(win(), rows().length)) return;
    if (untrack(chain) >= AUTO_FETCH_CHAIN) return;
    setChain((n) => n + 1);
    void events.fetchNextPage();
  });
  const exhausted = () =>
    events.hasNextPage &&
    !events.isFetching &&
    !events.isError &&
    chain() >= AUTO_FETCH_CHAIN &&
    nearEnd(win(), rows().length);
  // A different filter is a different list: back to the top, with a fresh chain.
  const filterKey = createMemo(
    () =>
      `${search().range ?? ""}|${search().start ?? ""}|${search().end ?? ""}|${search().q ?? ""}`,
  );
  createEffect(
    on(
      filterKey,
      () => {
        setChain(0);
        setScrollTop(0);
        if (scroller) scroller.scrollTop = 0;
      },
      { defer: true },
    ),
  );
  const empty = () =>
    events.isSuccess &&
    rows().length === 0 &&
    !events.hasNextPage &&
    !events.isFetching;
  return (
    <>
      {/* The filters drive both the trend and the list below them. */}
      <EventFilterBar
        period={search()}
        terms={terms()}
        tags={tags.data}
        onPeriod={(period) => {
          const { range: _r, start: _s, end: _e, ...rest } = search();
          go({ ...rest, ...period });
        }}
        onAdd={(term) => go(withEventTerm(search(), term))}
        onRemove={(term) =>
          setTerms(
            terms().filter((t) => t.key !== term.key || t.value !== term.value),
          )
        }
        onClear={() => setTerms([])}
      />
      <Show when={props.stats}>
        {(stats) => (
          <IssueTrend
            stats={stats()}
            range={search().range}
            {...(terms().length > 0
              ? {
                  filtered: {
                    counts: counts.data,
                    loading: counts.isPending,
                  },
                }
              : {})}
          />
        )}
      </Show>
      <Show when={events.isError}>
        <ErrorNotice error={events.error} retry={() => events.refetch()} />
      </Show>
      <Show when={events.isPending}>
        <Loading />
      </Show>
      <Show when={empty()}>
        <p class="muted empty">
          {filtered() ? "No matching events." : "No events."}
        </p>
      </Show>
      <div
        class="events-scroller"
        tabIndex={-1}
        ref={scroller}
        onScroll={(e) => {
          setScrollTop(e.currentTarget.scrollTop);
          setChain(0);
        }}
      >
        <table
          class="table events-table issue-events-table"
          style={
            tagsWidth() === undefined
              ? undefined
              : { "--tags-width": `${tagsWidth()}px` }
          }
          aria-rowcount={events.hasNextPage ? -1 : rows().length + 1}
        >
          <thead ref={head}>
            <tr aria-rowindex={1}>
              <th>Event</th>
              <th>Received</th>
              <th>Tags</th>
            </tr>
          </thead>
          <tbody>
            <Show when={win().before > 0}>
              <tr class="spacer" style={{ height: `${win().before}px` }}>
                <td colSpan={3} aria-hidden="true" />
              </tr>
            </Show>
            <For each={shown()}>
              {(event, index) => (
                <tr
                  aria-rowindex={win().start + index() + 2}
                  data-event={event.eventID}
                  tabIndex={-1}
                  classList={{ selected: event.eventID === selected() }}
                  aria-current={
                    event.eventID === selected() ? "true" : undefined
                  }
                  onClick={(e) => {
                    // The link handles its own clicks; the rest of the row selects too.
                    if (!(e.target as Element).closest("a"))
                      choose(event.eventID);
                  }}
                >
                  <td class="mono">
                    <Link
                      to="/$org/$project/issues/$id"
                      params={{
                        org: params().org,
                        project: params().project,
                        id: params().id,
                      }}
                      search={validateIssueEventsSearch({
                        ...search(),
                        event: event.eventID,
                      })}
                      resetScroll={false}
                    >
                      {event.eventID.slice(0, 12)}
                    </Link>
                  </td>
                  <td>
                    <Time value={event.dateCreated} />
                  </td>
                  <td>
                    <div class="event-tags">
                      <For each={eventTags(event)}>
                        {(tag) => (
                          <EventTag
                            label={tag.label}
                            value={tag.value}
                            collapsed={collapsed().has(tag.key)}
                          />
                        )}
                      </For>
                    </div>
                  </td>
                </tr>
              )}
            </For>
            <Show when={win().after > 0}>
              <tr class="spacer" style={{ height: `${win().after}px` }}>
                <td colSpan={3} aria-hidden="true" />
              </tr>
            </Show>
          </tbody>
        </table>
      </div>
      <Show when={events.isFetching && !events.isPending}>
        <Loading label={filtered() ? "Searching…" : "Loading more…"} />
      </Show>
      <Show when={exhausted()}>
        <p class="muted small">
          No match in the events searched so far.{" "}
          <button
            type="button"
            class="link"
            onClick={() => {
              setChain(0);
              void events.fetchNextPage();
            }}
          >
            Keep searching
          </button>
        </p>
      </Show>
    </>
  );
}

/** The former Events tab: its URL now lands on the events pane of the issue page. */
export const issueEventsRoute = createRoute({
  getParentRoute: () => issueRoute,
  path: "/events",
  beforeLoad: ({ params }) => {
    throw redirect({
      to: "/$org/$project/issues/$id",
      params,
      hash: "events",
      replace: true,
    });
  },
});
