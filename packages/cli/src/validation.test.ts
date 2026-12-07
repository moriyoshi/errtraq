import { variable } from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { describeUi } from "./validation.js";

describe("describeUi: what errtraq validate says the stack implies for the web UI", () => {
  it("names the sign-in the stack implies, references as references", () => {
    expect(describeUi({ ui: {} })).toBe("Web UI: token mode, a pasted JWT");
    expect(
      describeUi({
        ui: { proxyLogoutUrl: "https://team.example.com/logout" },
        proxyAuth: { preset: "cloudflare-access" },
      }),
    ).toBe(
      "Web UI: proxy mode (the identity-aware proxy signs people in); sign-out https://team.example.com/logout",
    );
    expect(
      describeUi({
        ui: {},
        tokenIssuer: {
          publicUrl: variable("issuer_url"),
          signin: { clientId: "errtraq-ui" },
        },
      }),
    ).toBe(
      "Web UI: token mode, built-in sign-in at variable(issuer_url)/signin (client errtraq-ui)",
    );
    expect(
      describeUi({
        ui: {
          directory: "../ui/dist",
          oidc: { issuer: "https://idp.example.com", clientId: "spa" },
          connectSrc: ["https://auth.example.com"],
        },
      }),
    ).toBe(
      "Web UI: token mode, sign-in at https://idp.example.com (client spa); also connects to https://auth.example.com (files from ../ui/dist)",
    );
  });
});
