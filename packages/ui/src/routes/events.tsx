import {
  createRoute,
  Link,
  useNavigate,
  useParams,
  useSearch,
} from "@tanstack/solid-router";
import { For, Show } from "solid-js";
import { createSentinel, flatten, useProjectEvents } from "../api/queries";
import { ErrorNotice, Level, Loading, Time } from "../components/common";
import { ProjectTabs } from "../components/ProjectTabs";
import {
  EVENT_RANGES,
  type EventRange,
  validateEventsSearch,
} from "../lib/search";
import { authedRoute } from "./root";

/** Every event of the project across issues, newest received first. */
function ProjectEvents() {
  const params = useParams({ from: "/authed/$org/$project/events" });
  const search = useSearch({ from: "/authed/$org/$project/events" });
  const navigate = useNavigate();
  const range = (): EventRange => search().range ?? "all";
  const events = useProjectEvents(
    () => params().org,
    () => params().project,
    () => (range() === "all" ? undefined : range()),
  );
  const rows = () => flatten(events.data);
  const sentinel = createSentinel(events);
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
      <h1>Events</h1>
      <label class="sort">
        Time range
        <select
          value={range()}
          onChange={(e) =>
            void navigate({
              to: "/$org/$project/events",
              params: params(),
              search: validateEventsSearch({ range: e.currentTarget.value }),
            })
          }
        >
          <For each={EVENT_RANGES}>
            {(r) => <option value={r}>{r === "all" ? "All time" : r}</option>}
          </For>
        </select>
      </label>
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
          <table class="table events-table project-events-table">
            <thead>
              <tr>
                <th scope="col">Received</th>
                <th scope="col">Level</th>
                <th scope="col">Event</th>
                <th scope="col">Issue</th>
                <th scope="col">Environment</th>
                <th scope="col">Release</th>
              </tr>
            </thead>
            <tbody>
              <For each={rows()}>
                {(event) => (
                  <tr>
                    <td>
                      <Time value={event.dateReceived ?? event.dateCreated} />
                    </td>
                    <td>
                      <Level level={event.level} />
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
                    <td class="wrap">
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
                    </td>
                    <td>{event.environment ?? ""}</td>
                    <td>{event.release ?? ""}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
      </Show>
      <div ref={sentinel} class="sentinel" aria-hidden="true" />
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
