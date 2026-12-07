import { useQueryClient } from "@tanstack/solid-query";
import {
  createRoute,
  Link,
  useNavigate,
  useParams,
  useSearch,
} from "@tanstack/solid-router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  flatten,
  refreshProjectEvents,
  useProjectEvents,
} from "../api/queries";
import {
  ErrorNotice,
  Level,
  Loading,
  RefreshButton,
  Time,
} from "../components/common";
import { PeriodFilter } from "../components/PeriodFilter";
import { ProjectTabs } from "../components/ProjectTabs";
import { validateEventsSearch } from "../lib/search";
import { nearEnd, virtualWindow } from "../lib/virtual";
import { authedRoute } from "./root";

/** Height of one row, in px; the windowing relies on it being fixed (as on the issue page). */
const EVENT_ROW_HEIGHT = 32;

/**
 * Every event of the project across issues, newest received first. The page scrolls as a whole,
 * so the list is windowed against the browser viewport: only the rows near it are in the DOM,
 * spacer rows stand in for the rest, and the next page loads as the window nears the end.
 */
function ProjectEvents() {
  const params = useParams({ from: "/authed/$org/$project/events" });
  const search = useSearch({ from: "/authed/$org/$project/events" });
  const navigate = useNavigate();
  const qc = useQueryClient();
  const events = useProjectEvents(
    () => params().org,
    () => params().project,
    search,
  );
  const rows = () => flatten(events.data);

  let body: HTMLTableSectionElement | undefined;
  // How far the viewport's top is past the first row, and the viewport's height.
  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewport, setViewport] = createSignal(800);
  const measure = () => {
    if (!body) return;
    setScrollTop(-body.getBoundingClientRect().top);
    setViewport(window.innerHeight);
  };
  onMount(() => {
    measure();
    window.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    onCleanup(() => {
      window.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    });
  });
  // The table body appears once the first page arrives, and moves when the content above it does.
  createEffect(() => {
    void rows().length;
    queueMicrotask(measure);
  });
  const win = createMemo(() =>
    virtualWindow({
      count: rows().length,
      rowHeight: EVENT_ROW_HEIGHT,
      scrollTop: scrollTop(),
      viewport: viewport(),
    }),
  );
  const shown = createMemo(() => rows().slice(win().start, win().end));
  createEffect(() => {
    void events.data;
    if (!events.hasNextPage || events.isFetching || events.isError) return;
    if (nearEnd(win(), rows().length)) void events.fetchNextPage();
  });
  return (
    <>
      <nav class="crumbs">
        <Link to="/organizations">Organizations</Link>
        <Link to="/organizations/$org/projects" params={{ org: params().org }}>
          {params().org}
        </Link>
        <span>{params().project}</span>
      </nav>
      <ProjectTabs
        org={params().org}
        project={params().project}
        current="events"
      />
      <div class="page-head">
        <h1>Events</h1>
        <RefreshButton
          fetching={events.isFetching}
          refreshing={events.isRefetching}
          onRefresh={() =>
            void refreshProjectEvents(
              qc,
              params().org,
              params().project,
              search(),
            )
          }
        />
      </div>
      <PeriodFilter
        label="Time range"
        period={search()}
        onChange={(period) =>
          void navigate({
            to: "/$org/$project/events",
            params: params(),
            search: validateEventsSearch({ ...period }),
          })
        }
      />
      <Show when={events.isError}>
        <ErrorNotice error={events.error} retry={() => events.refetch()} />
      </Show>
      <Show when={events.isPending}>
        <Loading />
      </Show>
      <Show
        when={
          events.isSuccess &&
          rows().length === 0 &&
          !events.hasNextPage &&
          !events.isFetching
        }
      >
        <p class="muted empty">No events.</p>
      </Show>
      <Show when={rows().length > 0}>
        <div class="scroll-x">
          <table
            class="table events-table project-events-table"
            aria-rowcount={events.hasNextPage ? -1 : rows().length + 1}
          >
            <thead>
              <tr aria-rowindex={1}>
                <th scope="col">Received</th>
                <th scope="col">Event</th>
                <th scope="col">Level</th>
                <th scope="col">Issue</th>
              </tr>
            </thead>
            <tbody ref={body}>
              <Show when={win().before > 0}>
                <tr class="spacer" style={{ height: `${win().before}px` }}>
                  <td colSpan={4} aria-hidden="true" />
                </tr>
              </Show>
              <For each={shown()}>
                {(event, index) => (
                  <tr aria-rowindex={win().start + index() + 2}>
                    <td>
                      <Time value={event.dateReceived ?? event.dateCreated} />
                    </td>
                    <td class="mono">
                      <Show
                        when={event.groupID}
                        fallback={event.eventID.slice(0, 12)}
                      >
                        {(id) => (
                          <Link
                            to="/$org/$project/issues/$id"
                            params={{ ...params(), id: id() }}
                            search={{ event: event.eventID }}
                          >
                            {event.eventID.slice(0, 12)}
                          </Link>
                        )}
                      </Show>
                    </td>
                    <td>
                      <Level level={event.level} />
                    </td>
                    <td>
                      <div class="event-title-cell">
                        <span
                          class="event-title"
                          title={event.title || event.message || ""}
                        >
                          <Show
                            when={event.groupID}
                            fallback={event.title ?? event.message ?? ""}
                          >
                            {(id) => (
                              <Link
                                to="/$org/$project/issues/$id"
                                params={{ ...params(), id: id() }}
                              >
                                {event.title || event.message || id()}
                              </Link>
                            )}
                          </Show>
                        </span>
                        <Show when={event.environment}>
                          {(env) => (
                            <span class="event-tag" title="Environment">
                              {env()}
                            </span>
                          )}
                        </Show>
                        <Show when={event.release}>
                          {(release) => (
                            <span class="event-tag" title="Release">
                              {release()}
                            </span>
                          )}
                        </Show>
                      </div>
                    </td>
                  </tr>
                )}
              </For>
              <Show when={win().after > 0}>
                <tr class="spacer" style={{ height: `${win().after}px` }}>
                  <td colSpan={4} aria-hidden="true" />
                </tr>
              </Show>
            </tbody>
          </table>
        </div>
      </Show>
      <Show when={events.isFetchingNextPage}>
        <Loading label="Loading more…" />
      </Show>
      <Show when={events.hasNextPage && !events.isFetching}>
        <button
          type="button"
          class="link"
          onClick={() => events.fetchNextPage()}
        >
          Load more
        </button>
      </Show>
    </>
  );
}

export const eventsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/$org/$project/events",
  validateSearch: validateEventsSearch,
  component: ProjectEvents,
});
