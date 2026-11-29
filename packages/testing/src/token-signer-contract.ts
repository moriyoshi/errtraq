import {
  base64ToBytes,
  type ErrtraqPublicJwk,
  type TokenSigner,
  verifyEs256Signature,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it } from "vitest";

export interface TokenSignerHarness {
  signer: TokenSigner;
  /** The public half the signer's signatures must verify under. */
  publicJwk: ErrtraqPublicJwk;
  dispose?: () => Promise<void> | void;
}

/**
 * The `TokenSigner` port contract, run against every signer: the shape, a raw 64-byte JOSE
 * signature that verifies under the published public key, independence of calls, and no mutation of
 * the caller's input. Adapter-specific behaviour (request shape, failure mapping) is tested next to
 * the adapter.
 */
export function tokenSignerContract(
  name: string,
  create: () => Promise<TokenSignerHarness>,
): void {
  describe(`TokenSigner contract: ${name}`, () => {
    const text = (value: string) => new TextEncoder().encode(value);
    async function using<T>(
      body: (harness: TokenSignerHarness) => Promise<T>,
    ): Promise<T> {
      const harness = await create();
      try {
        return await body(harness);
      } finally {
        await harness.dispose?.();
      }
    }
    it("declares ES256 and a non-empty kid", () =>
      using(async ({ signer, publicJwk }) => {
        expect(signer.alg).toBe("ES256");
        expect(signer.kid).toBeTruthy();
        expect(publicJwk).toMatchObject({
          kty: "EC",
          crv: "P-256",
          alg: "ES256",
        });
      }));
    it("returns a raw 64-byte signature that verifies under the public key", () =>
      using(async ({ signer, publicJwk }) => {
        const input = text("eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0");
        const signature = await signer.sign(input);
        expect(signature).toBeInstanceOf(Uint8Array);
        expect(signature).toHaveLength(64);
        expect(await verifyEs256Signature(publicJwk, input, signature)).toBe(
          true,
        );
      }));
    it("does not verify for another input or another key", () =>
      using(async ({ signer, publicJwk }) => {
        const signature = await signer.sign(text("a.b"));
        expect(
          await verifyEs256Signature(publicJwk, text("a.c"), signature),
        ).toBe(false);
        const stranger = (await crypto.subtle.generateKey(
          { name: "ECDSA", namedCurve: "P-256" },
          true,
          ["sign", "verify"],
        )) as CryptoKeyPair;
        const jwk = (await crypto.subtle.exportKey(
          "jwk",
          stranger.publicKey,
        )) as { x: string; y: string };
        expect(
          await verifyEs256Signature(
            { ...publicJwk, x: jwk.x, y: jwk.y },
            text("a.b"),
            signature,
          ),
        ).toBe(false);
      }));
    it("signs many inputs, concurrently, and leaves the input untouched", () =>
      using(async ({ signer, publicJwk }) => {
        const inputs = Array.from({ length: 12 }, (_, i) =>
          text(`header.payload-${i}-${"x".repeat(i * 97)}`),
        );
        const copies = inputs.map((input) => input.slice());
        const signatures = await Promise.all(
          inputs.map((input) => signer.sign(input)),
        );
        for (const [i, signature] of signatures.entries()) {
          expect(inputs[i]).toEqual(copies[i]);
          expect(signature).toHaveLength(64);
          expect(
            await verifyEs256Signature(
              publicJwk,
              inputs[i] as Uint8Array,
              signature,
            ),
          ).toBe(true);
        }
      }));
    it("signs the same input twice with both signatures valid", () =>
      using(async ({ signer, publicJwk }) => {
        const input = text("same.input");
        for (const signature of [
          await signer.sign(input),
          await signer.sign(input),
        ])
          expect(await verifyEs256Signature(publicJwk, input, signature)).toBe(
            true,
          );
      }));
    it("has a public key whose coordinates are 32-byte base64url values", () =>
      using(async ({ publicJwk }) => {
        for (const part of [publicJwk.x, publicJwk.y])
          expect(
            base64ToBytes(part.replaceAll("-", "+").replaceAll("_", "/")),
          ).toHaveLength(32);
      }));
  });
}
