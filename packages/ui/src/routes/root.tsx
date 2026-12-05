import {
  createRootRoute,
  createRoute,
  Link,
  Outlet,
  redirect,
} from "@tanstack/solid-router";
import { Show } from "solid-js";
import { useWhoami } from "../api/queries";
import { proxyFailure } from "../auth/app";
import { isSignedIn } from "../auth/session";
import { ErrorNotice, Loading } from "../components/common";
import { HeaderTools } from "../components/HeaderTools";
import { Identity } from "../components/Identity";
import { Wordmark } from "../components/Wordmark";

function RootLayout() {
  return (
    <>
      <header class="topbar">
        <Link to="/organizations" class="brand">
          <Wordmark />
        </Link>
        <HeaderTools />
        <Identity />
      </header>
      <Show when={proxyFailure()}>
        <p class="notice error" role="alert">
          {proxyFailure()}
        </p>
      </Show>
      <main class="page">
        <Outlet />
      </main>
    </>
  );
}

export const rootRoute = createRootRoute({
  component: RootLayout,
  notFoundComponent: () => (
    <div class="notice">
      Nothing here. <Link to="/organizations">Go to your organizations</Link>.
    </div>
  ),
});

export const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: isSignedIn() ? "/organizations" : "/login" });
  },
});

function Authed() {
  const whoami = useWhoami();
  return (
    <Show
      when={whoami.data}
      fallback={
        <Show
          when={whoami.isError}
          fallback={<Loading label="Checking your sign-in…" />}
        >
          <ErrorNotice error={whoami.error} retry={() => whoami.refetch()} />
        </Show>
      }
    >
      <Outlet />
    </Show>
  );
}

/** Layout route that sends visitors without a token to the login page. */
export const authedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "authed",
  beforeLoad: () => {
    if (!isSignedIn()) throw redirect({ to: "/login" });
  },
  component: Authed,
});
