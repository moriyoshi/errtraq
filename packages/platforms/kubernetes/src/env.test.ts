import { describe, expect, it } from "vitest";
import { kubernetesAuthSettings } from "./env.js";

const unsigned = (secret: string) =>
  JSON.stringify({
    proxy: {
      kind: "unsigned",
      trustUnsignedHeaders: true,
      preset: "oauth2-proxy",
      secretHeader: "x-proxy-secret",
      secret,
      grants: [
        {
          claim: "groups",
          value: "viewers",
          org: "default",
          scopes: ["event:read"],
        },
      ],
    },
  });
const secret = "shared-secret-value-0123456789";

describe("kubernetesAuthSettings with unsigned identity headers", () => {
  it("reads the shared secret from the environment variable the settings name", () => {
    const settings = kubernetesAuthSettings(unsigned("env:PROXY_SECRET"), {
      PROXY_SECRET: secret,
    });
    expect(settings?.proxy).toMatchObject({ kind: "unsigned", secret });
  });
  it("fails closed when the secret is not delivered or the settings carry a literal", () => {
    expect(() =>
      kubernetesAuthSettings(unsigned("env:PROXY_SECRET"), {}),
    ).toThrow("not delivered");
    expect(() =>
      kubernetesAuthSettings(unsigned("env:PROXY_SECRET"), {
        PROXY_SECRET: "",
      }),
    ).toThrow("not delivered");
    expect(() =>
      kubernetesAuthSettings(unsigned(secret), { PROXY_SECRET: secret }),
    ).toThrow("not delivered");
    expect(() => kubernetesAuthSettings(unsigned(secret))).toThrow(
      "not delivered",
    );
  });
  it("leaves signed and absent settings alone", () => {
    expect(kubernetesAuthSettings(undefined)).toBeUndefined();
    expect(kubernetesAuthSettings("")).toBeUndefined();
  });
});
