import { useQueryClient } from "@tanstack/solid-query";
import { createRoute, redirect, useNavigate } from "@tanstack/solid-router";
import { createResource, createSignal, For, Show } from "solid-js";
import { isApiError } from "../api/errors";
import { api } from "../api/instance";
import { whoamiSchema } from "../api/schemas";
// Loaded as an image, not inlined: the SVG carries its own <style>, which the CSP would block inline.
import mascot from "../assets/mascot.svg";
import { browserOidcDeps } from "../auth/app";
import { authMode, oidcConfig } from "../auth/config";
import { beginSignIn, discover } from "../auth/oidc";
import { isSignedIn, saveToken } from "../auth/session";
import { ProviderIcon } from "../components/ProviderIcon";
import { rootRoute } from "./root";

function Login() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [value, setValue] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  // Errtraq's token issuer lists its providers (GitHub, Google): one button each. Any other
  // OpenID provider, or a discovery that fails here, keeps the single button (a failure is
  // reported when it is pressed).
  const [providers] = createResource(async () => {
    if (!oidcConfig) return undefined;
    try {
      return (await discover(oidcConfig, browserOidcDeps().fetch)).providers;
    } catch {
      return undefined;
    }
  });
  const sso = async (provider?: string) => {
    if (!oidcConfig) return;
    setBusy(true);
    setError(null);
    try {
      location.assign(
        await beginSignIn(oidcConfig, browserOidcDeps(), provider),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the sign-in.");
      setBusy(false);
    }
  };
  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const candidate = value().trim();
    if (!candidate) return;
    setBusy(true);
    setError(null);
    try {
      // `whoami` is the cheapest authenticated route; a 401 here means a bad token.
      await api.get("/api/0/", whoamiSchema, {
        token: candidate,
        quiet401: true,
      });
      qc.clear();
      saveToken(candidate);
      await navigate({ to: "/organizations" });
    } catch (e) {
      setError(
        isApiError(e, "unauthorized")
          ? "That JWT was not accepted."
          : e instanceof Error
            ? e.message
            : "Login failed.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <form class="card login" onSubmit={submit}>
      <img
        class="login-mascot"
        src={mascot}
        alt="The Errtraq mascot, a bug holding up a sign with a cross"
      />
      <h1>Sign in</h1>
      <Show when={oidcConfig}>
        <Show
          when={providers()}
          fallback={
            <button
              type="button"
              class="primary"
              disabled={busy() || providers.loading}
              onClick={() => sso()}
            >
              Sign in with single sign-on
            </button>
          }
        >
          {(choices) => (
            <For each={choices()}>
              {(choice) => (
                <button
                  type="button"
                  class="provider-signin"
                  disabled={busy()}
                  onClick={() => sso(choice.id)}
                >
                  <ProviderIcon id={choice.id} />
                  Sign in with {choice.label}
                </button>
              )}
            </For>
          )}
        </Show>
        <p class="muted">Or paste a JWT.</p>
      </Show>
      <p class="muted">
        Paste a JWT (one minted with <code>errtraq token mint</code>, or one
        from your identity provider). It stays in this tab's session storage and
        is sent as a Bearer token.
      </p>
      <label for="token">JWT</label>
      <input
        id="token"
        name="token"
        type="password"
        autocomplete="off"
        spellcheck={false}
        value={value()}
        onInput={(e) => setValue(e.currentTarget.value)}
      />
      <Show when={error()}>
        <p class="notice error" role="alert">
          {error()}
        </p>
      </Show>
      <button
        type="submit"
        class="primary"
        disabled={busy() || !value().trim()}
      >
        {busy() ? "Checking…" : "Sign in"}
      </button>
    </form>
  );
}

export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  beforeLoad: () => {
    if (authMode === "proxy" || isSignedIn())
      throw redirect({ to: "/organizations" });
  },
  component: Login,
});
