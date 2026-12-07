import { describe, expect, it } from "vitest";
import { variable } from "./stack-model.js";
import {
  canonicalUiJson,
  renderUiShell,
  resolveUiConfig,
  UI_SHELL_TEMPLATE_BYTES,
  uiConfigOf,
  uiConfigProblem,
  uiConnectSources,
  uiShellBytes,
} from "./ui-settings.js";

const SHELL =
  '<meta content="connect-src \'self\' __ERRTRAQ_CONNECT_SRC__; base-uri \'self\'"><script type="application/json" id="errtraq-config">"__ERRTRAQ_CONFIG__"</script>';

describe("uiConfigOf: what the stack implies", () => {
  it("is token mode with a pasted JWT when nothing says otherwise", () => {
    expect(uiConfigOf({ ui: {} })).toEqual({ auth: "token" });
    expect(uiConfigOf({})).toEqual({ auth: "token" });
  });

  it("is proxy mode with proxyAuth, with the sign-out URL and extra origins", () => {
    expect(
      uiConfigOf({
        proxyAuth: { preset: "google-iap" },
        ui: { proxyLogoutUrl: "https://p.example/out" },
      }),
    ).toEqual({ auth: "proxy", proxyLogoutUrl: "https://p.example/out" });
  });

  it("names the built-in sign-in by its public URL and client, references kept", () => {
    const publicUrl = variable("issuer_url");
    expect(
      uiConfigOf({
        ui: {},
        tokenIssuer: { publicUrl, signin: { clientId: "errtraq-ui" } },
      }),
    ).toEqual({
      auth: "token",
      signin: { publicUrl, clientId: "errtraq-ui" },
    });
  });

  it("takes another provider from ui.oidc", () => {
    expect(
      uiConfigOf({
        ui: {
          oidc: {
            issuer: "https://idp.example",
            clientId: "spa",
            token: "id",
          },
          connectSrc: ["https://auth.example"],
        },
      }),
    ).toEqual({
      auth: "token",
      oidc: { issuer: "https://idp.example", clientId: "spa", token: "id" },
      connectSrc: ["https://auth.example"],
    });
  });
});

describe("uiConfigProblem: combinations that cannot sign in", () => {
  it("accepts the plain cases", () => {
    expect(uiConfigProblem({})).toBeUndefined();
    expect(uiConfigProblem({ ui: {} })).toBeUndefined();
    expect(
      uiConfigProblem({
        ui: { oidc: { issuer: "https://idp.example", clientId: "spa" } },
        issuers: [{ issuer: "https://idp.example", audience: "spa" }],
      }),
    ).toBeUndefined();
  });

  it("refuses ui.oidc behind a proxy or beside the built-in sign-in", () => {
    const oidc = { issuer: "https://idp.example", clientId: "spa" };
    expect(uiConfigProblem({ ui: { oidc }, proxyAuth: {} })).toMatch(
      /cannot be combined with proxyAuth/,
    );
    expect(
      uiConfigProblem({
        ui: { oidc },
        tokenIssuer: { signin: { clientId: "x" } },
      }),
    ).toMatch(/tokenIssuer.signin/);
  });

  it("refuses a sign-out URL without a proxy", () => {
    expect(
      uiConfigProblem({ ui: { proxyLogoutUrl: "https://p.example/out" } }),
    ).toMatch(/needs proxyAuth/);
  });

  it("refuses an issuer the API does not trust, unless one is a reference", () => {
    const ui = { oidc: { issuer: "https://idp.example", clientId: "spa" } };
    expect(
      uiConfigProblem({ ui, issuers: [{ issuer: "https://other.example" }] }),
    ).toMatch(/not in issuers/);
    expect(
      uiConfigProblem({ ui, issuers: [{ issuer: variable("idp") }] }),
    ).toBeUndefined();
  });

  it("checks literal URLs and leaves references alone", () => {
    expect(
      uiConfigProblem({ ui: { connectSrc: ["http://auth.example"] } }),
    ).toMatch(/HTTPS/);
    expect(
      uiConfigProblem({ ui: { connectSrc: [variable("cognito")] } }),
    ).toBeUndefined();
  });
});

describe("resolveUiConfig", () => {
  it("turns the built-in sign-in into its OIDC issuer", () => {
    expect(
      resolveUiConfig({
        auth: "token",
        signin: { publicUrl: "https://issuer.example/", clientId: "ui" },
      }),
    ).toEqual({
      auth: "token",
      oidc: { issuer: "https://issuer.example/signin", clientId: "ui" },
    });
  });

  it("refuses a reference: Terraform renders those", () => {
    expect(() =>
      resolveUiConfig({
        auth: "token",
        signin: { publicUrl: variable("x"), clientId: "ui" },
      }),
    ).toThrow(/tokenIssuer.publicUrl must be a literal/);
  });
});

describe("rendering", () => {
  it("writes JSON the way Terraform's jsonencode does", () => {
    expect(
      canonicalUiJson({
        oidc: { issuer: "https://a</script>&\u2028", clientId: "c" },
        auth: "token",
        skipped: undefined,
      }),
    ).toBe(
      '{"auth":"token","oidc":{"clientId":"c","issuer":"https://a\\u003c/script\\u003e\\u0026\\u2028"}}',
    );
  });

  it("lists each origin once, lowercased, and skips same-origin paths", () => {
    expect(
      uiConnectSources({
        auth: "token",
        apiBase: "/demo",
        oidc: { issuer: "https://IdP.example/realms/x", clientId: "c" },
        connectSrc: ["https://idp.example/token", "https://auth.example?x"],
      }),
    ).toEqual(["https://idp.example", "https://auth.example"]);
  });

  it("fills both placeholders, with '$' patterns kept literally", () => {
    const { html, rendered } = renderUiShell(SHELL, {
      auth: "proxy",
      proxyLogoutUrl: "https://p.example/out?$&",
    });
    expect(rendered).toBe(true);
    expect(html).toBe(
      '<meta content="connect-src \'self\'; base-uri \'self\'"><script type="application/json" id="errtraq-config">{"auth":"proxy","proxyLogoutUrl":"https://p.example/out?$\\u0026"}</script>',
    );
    expect(
      renderUiShell(SHELL, {
        auth: "token",
        oidc: { issuer: "https://idp.example", clientId: "c" },
      }).html,
    ).toContain("connect-src 'self' https://idp.example;");
  });

  it("leaves a shell without placeholders as it is", () => {
    expect(renderUiShell("<html></html>", { auth: "token" })).toEqual({
      html: "<html></html>",
      rendered: false,
    });
  });
});

describe("uiShellBytes", () => {
  it("counts the template bound, the JSON and the origins, a reference as a long URL", () => {
    const literal = uiShellBytes({ auth: "token" });
    expect(literal).toBe(
      UI_SHELL_TEMPLATE_BYTES -
        '"__ERRTRAQ_CONFIG__" __ERRTRAQ_CONNECT_SRC__'.length +
        '{"auth":"token"}'.length,
    );
    const referenced = uiShellBytes({
      auth: "token",
      signin: { publicUrl: variable("issuer_url"), clientId: "ui" },
    });
    expect(referenced).toBeGreaterThan(literal + 2 * 256);
  });
});
