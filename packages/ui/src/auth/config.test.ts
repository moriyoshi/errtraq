import { describe, expect, it } from "vitest";
import { parseUiConfig } from "./config";

describe("the errtraq-config data block", () => {
  it("means the defaults when absent or unrendered", () => {
    for (const source of [undefined, null, "", '  "__ERRTRAQ_CONFIG__" '])
      expect(parseUiConfig(source)).toEqual({
        authMode: "token",
        oidc: null,
        proxyLogoutUrl: undefined,
        apiBase: "",
      });
  });
  it("applies the OIDC defaults and validates the rest", () => {
    expect(
      parseUiConfig(
        '{"auth":"token","oidc":{"clientId":"spa","issuer":"https://idp.test"}}',
      ).oidc,
    ).toEqual({
      issuer: "https://idp.test",
      clientId: "spa",
      scopes: "openid email profile",
      tokenKind: "access",
    });
    expect(() =>
      parseUiConfig('{"oidc":{"issuer":"https://idp.test"}}'),
    ).toThrow(/issuer and clientId/);
    expect(() =>
      parseUiConfig(
        '{"oidc":{"issuer":"https://idp.test","clientId":"spa","token":"refresh"}}',
      ),
    ).toThrow(/access or id/);
  });
  it("selects proxy mode explicitly, with its sign-out URL", () => {
    expect(
      parseUiConfig('{"auth":"proxy","proxyLogoutUrl":"https://p.test/out"}'),
    ).toMatchObject({
      authMode: "proxy",
      proxyLogoutUrl: "https://p.test/out",
    });
    expect(() => parseUiConfig('{"auth":"magic"}')).toThrow(/token or proxy/);
    expect(() => parseUiConfig("[]")).toThrow(/JSON object/);
  });
  it("takes an API base without its trailing slash", () => {
    expect(parseUiConfig('{"apiBase":"https://api.test/"}').apiBase).toBe(
      "https://api.test",
    );
  });
});
