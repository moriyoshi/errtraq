import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  type PublicKeyTokenSigner,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";
import { createIssuerHandler } from "./issuer-handler.js";

/** mTLS is not offered here yet (design section 4.4.1): a forwarded certificate header is never trusted. */
describe("the Kubernetes issuer and mTLS clients", () => {
  it("refuses to start with an mTLS client rather than trusting an ingress header", async () => {
    const key = await generateErrtraqKeyPair();
    const signer: PublicKeyTokenSigner = {
      ...(await createJwkTokenSigner(key.privateJwk)),
      publicJwk: key.publicJwks.keys[0],
    };
    expect(() =>
      createIssuerHandler({
        signer,
        config: JSON.stringify({
          issuer: "errtraq:test",
          audience: "errtraq",
          apiMaxLifetimeSec: 86_400,
          tokenIssuer: {
            publicUrl: "https://tokens.example.com",
            clients: [
              {
                id: "ci",
                org: "acme",
                scopes: ["event:read"],
                auth: { method: "tls_client_auth", subjectDn: "CN=ci" },
              },
            ],
          },
        }),
      }),
    ).toThrow(/supplies no verified client certificate/);
  });
});
