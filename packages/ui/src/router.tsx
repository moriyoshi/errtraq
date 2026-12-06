import { createRouter } from "@tanstack/solid-router";
import { appBase } from "./lib/base";
import { parseSearch, stringifySearch } from "./lib/search";
import { callbackRoute } from "./routes/callback";
import { eventsRoute } from "./routes/events";
import {
  issueEventRoute,
  issueEventsRoute,
  issueRoute,
  issueTagRoute,
} from "./routes/issue";
import { issuesRoute } from "./routes/issues";
import { loginRoute } from "./routes/login";
import { organizationsRoute, projectsRoute } from "./routes/organizations";
import { releaseRoute, releasesRoute } from "./routes/releases";
import { authedRoute, indexRoute, rootRoute } from "./routes/root";
import { settingsRoute } from "./routes/settings";

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  callbackRoute,
  authedRoute.addChildren([
    organizationsRoute,
    projectsRoute,
    issuesRoute,
    eventsRoute,
    releasesRoute,
    releaseRoute,
    settingsRoute,
    issueRoute.addChildren([issueEventRoute, issueEventsRoute, issueTagRoute]),
  ]),
]);

export const router = createRouter({
  routeTree,
  // Vite's `base`: the app may be served under a sub-path (the in-browser demo).
  ...(appBase ? { basepath: appBase } : {}),
  parseSearch,
  stringifySearch,
  defaultPreload: "intent",
});

declare module "@tanstack/solid-router" {
  interface Register {
    router: typeof router;
  }
}
