import { describe, expect, it } from "vitest";
import { credentialProvider } from "./credentials.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const files = (contents: Record<string, string>) => async (path: string) => {
  const text = contents[path];
  if (text === undefined) throw new Error("ENOENT");
  return text;
};

describe("the credential chain of a pod", () => {
  it("prefers static keys and needs no network for them", async () => {
    const provider = credentialProvider(
      {
        environment: {
          AWS_ACCESS_KEY_ID: "AKID",
          AWS_SECRET_ACCESS_KEY: "secret",
          AWS_SESSION_TOKEN: "session",
          AWS_CONTAINER_CREDENTIALS_FULL_URI:
            "http://169.254.170.23/v1/credentials",
        },
        readFile: files({}),
        fetch: async () => {
          throw new Error("no network expected");
        },
      },
      "eu-west-1",
    );
    expect(await provider()).toEqual({
      accessKeyId: "AKID",
      secretAccessKey: "secret",
      sessionToken: "session",
    });
  });

  it("reads EKS Pod Identity credentials from the local agent with the projected token", async () => {
    const calls: { url: string; authorization: string | null }[] = [];
    let now = 1_000_000;
    const provider = credentialProvider(
      {
        environment: {
          AWS_CONTAINER_CREDENTIALS_FULL_URI:
            "http://169.254.170.23/v1/credentials",
          AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE:
            "/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token",
        },
        readFile: files({
          "/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token":
            "projected-token\n",
        }),
        fetch: async (input, init) => {
          calls.push({
            url: String(input),
            authorization: new Headers(init?.headers).get("authorization"),
          });
          return json({
            AccessKeyId: "AKIDPOD",
            SecretAccessKey: "pod-secret",
            Token: "pod-session",
            Expiration: new Date(now + 3_600_000).toISOString(),
          });
        },
        now: () => now,
      },
      "eu-west-1",
    );
    expect(await provider()).toMatchObject({
      accessKeyId: "AKIDPOD",
      sessionToken: "pod-session",
    });
    expect(calls).toEqual([
      {
        url: "http://169.254.170.23/v1/credentials",
        authorization: "projected-token",
      },
    ]);
    // Cached while valid, replaced five minutes before it expires.
    await provider();
    expect(calls).toHaveLength(1);
    now += 3_600_000 - 200_000;
    await provider();
    expect(calls).toHaveLength(2);
  });

  it("exchanges an IRSA web identity token with STS", async () => {
    let request: { url: string; body: URLSearchParams } | undefined;
    const provider = credentialProvider(
      {
        environment: {
          AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/example-issuer",
          AWS_WEB_IDENTITY_TOKEN_FILE:
            "/var/run/secrets/eks.amazonaws.com/serviceaccount/token",
        },
        readFile: files({
          "/var/run/secrets/eks.amazonaws.com/serviceaccount/token":
            "web-identity-token",
        }),
        fetch: async (input, init) => {
          request = {
            url: String(input),
            body: new URLSearchParams(String(init?.body)),
          };
          return json({
            AssumeRoleWithWebIdentityResponse: {
              AssumeRoleWithWebIdentityResult: {
                Credentials: {
                  AccessKeyId: "AKIDIRSA",
                  SecretAccessKey: "irsa-secret",
                  SessionToken: "irsa-session",
                  Expiration: 2_000_000_000,
                },
              },
            },
          });
        },
        now: () => 1_000_000_000_000,
      },
      "eu-west-1",
    );
    // The expiry travels with the credentials, so the archive engine renews its S3 secret ahead of it.
    expect(await provider()).toEqual({
      accessKeyId: "AKIDIRSA",
      secretAccessKey: "irsa-secret",
      sessionToken: "irsa-session",
      expiration: new Date(2_000_000_000 * 1000),
    });
    expect(request?.url).toBe("https://sts.eu-west-1.amazonaws.com/");
    expect(Object.fromEntries(request?.body ?? [])).toMatchObject({
      Action: "AssumeRoleWithWebIdentity",
      RoleArn: "arn:aws:iam::000000000000:role/example-issuer",
      WebIdentityToken: "web-identity-token",
      RoleSessionName: "errtraq",
    });
  });

  it("fails closed and never echoes a token or a credential", async () => {
    const none = credentialProvider(
      { environment: {}, readFile: files({}) },
      "eu-west-1",
    );
    await expect(none()).rejects.toThrow(/No AWS credentials/);
    const refused = credentialProvider(
      {
        environment: {
          AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/example-issuer",
          AWS_WEB_IDENTITY_TOKEN_FILE: "/token",
        },
        readFile: files({ "/token": "secret-web-identity-token" }),
        fetch: async () =>
          json({ Error: "AccessDenied secret-web-identity-token" }, 403),
      },
      "eu-west-1",
    );
    const error = await refused().catch((e: Error) => e);
    expect(String(error)).toMatch(/STS refused/);
    expect(String(error)).not.toContain("secret-web-identity-token");
    // A credential agent address that is neither local nor HTTPS is refused before any request.
    const remote = credentialProvider(
      {
        environment: {
          AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.169.254/latest",
        },
        readFile: files({}),
        fetch: async () => {
          throw new Error("must not be called");
        },
      },
      "eu-west-1",
    );
    await expect(remote()).rejects.toThrow(/HTTPS or a local credential agent/);
  });

  it("refuses a redirect from the agent or STS without following it, with a fetch that works on workerd", async () => {
    const calls: string[] = [];
    // As workerd: redirect "error" is a TypeError there (seen on a real account, 2026-12-01).
    const redirecting = async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (
        init?.redirect !== undefined &&
        init.redirect !== "follow" &&
        init.redirect !== "manual"
      )
        throw new TypeError(`Invalid redirect value ${init.redirect}`);
      calls.push(String(input));
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example.com/credentials" },
      });
    };
    const agent = credentialProvider(
      {
        environment: {
          AWS_CONTAINER_CREDENTIALS_FULL_URI:
            "http://169.254.170.23/v1/credentials",
        },
        readFile: files({}),
        fetch: redirecting,
      },
      "eu-west-1",
    );
    await expect(agent()).rejects.toThrow(/credential agent answered 302/);
    const sts = credentialProvider(
      {
        environment: {
          AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/example-issuer",
          AWS_WEB_IDENTITY_TOKEN_FILE: "/token",
        },
        readFile: files({ "/token": "web-identity-token" }),
        fetch: redirecting,
      },
      "eu-west-1",
    );
    await expect(sts()).rejects.toThrow(
      /STS refused the web identity token \(302\)/,
    );
    expect(calls).toEqual([
      "http://169.254.170.23/v1/credentials",
      "https://sts.eu-west-1.amazonaws.com/",
    ]);
  });
});
