import { useQueryClient } from "@tanstack/solid-query";
import { useNavigate } from "@tanstack/solid-router";
import { Show } from "solid-js";
import { useWhoami } from "../api/queries";
import { browserOidcDeps } from "../auth/app";
import { authMode, oidcConfig, proxyLogoutUrl } from "../auth/config";
import { logoutUrl } from "../auth/oidc";
import { clearToken, token } from "../auth/session";
import { identityLabel } from "../lib/identity";

/**
 * Who the API says you are, plus the sign-out control. Everything is rendered as text. Long
 * values are cut by CSS and available in full through `title` and the accessible name.
 */
export function Identity() {
  // No call to the API (and so no 401 handling) while signed out, e.g. on the login page.
  return (
    <Show when={authMode === "proxy" || !!token()}>
      <SignedInIdentity />
    </Show>
  );
}

function SignedInIdentity() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const whoami = useWhoami();
  const signOut = async () => {
    clearToken();
    qc.clear();
    if (authMode === "proxy") {
      if (proxyLogoutUrl) location.assign(proxyLogoutUrl);
      return;
    }
    // The provider session ends too when it publishes an end-session endpoint.
    const end = oidcConfig
      ? await logoutUrl(oidcConfig, browserOidcDeps())
      : null;
    if (end) location.assign(end);
    else void navigate({ to: "/login" });
  };
  const label = () => {
    const data = whoami.data;
    if (!data) return null;
    return identityLabel({
      kind: data.errtraq?.principal?.kind,
      name: data.user?.name,
      email: data.user?.email,
      subject: data.user?.id,
    });
  };
  const organization = () => whoami.data?.errtraq?.principal?.organization;
  const canSignOut = () =>
    authMode === "proxy" ? !!proxyLogoutUrl : !!token();
  return (
    <div class="identity">
      <Show when={label()}>
        {(who) => (
          <>
            <span class="identity-name" title={who().text}>
              <span class="sr-only">Signed in as </span>
              {who().text}
            </span>
            <Show when={who().badge}>
              <span class="badge identity-kind" title="Kind of sign-in">
                {who().badge}
              </span>
            </Show>
            <Show when={organization()}>
              {(org) => (
                <span class="identity-org muted" title={org().slug}>
                  <span class="sr-only">Organization </span>
                  {org().slug}
                </span>
              )}
            </Show>
          </>
        )}
      </Show>
      <Show when={canSignOut()}>
        <button type="button" class="link" onClick={signOut}>
          Sign out
        </button>
      </Show>
    </div>
  );
}
