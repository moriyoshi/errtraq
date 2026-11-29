import { describe, expect, it } from "vitest";
import {
  createJwkTokenSigner,
  generateErrtraqKeyPair,
  mintErrtraqJwt,
  publicJwkFromSpki,
  verifyEs256Signature,
} from "./errtraq-jwt.js";
import {
  base64ToBytes,
  bytesToBase64,
  derToJoseSignature,
  pemToDer,
  type TokenSigner,
} from "./token-signer.js";

const hex = (value: string) =>
  Uint8Array.from(value.match(/../g) ?? [], (pair) =>
    Number.parseInt(pair, 16),
  );
const toHex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** A DER ECDSA-Sig-Value from raw integers (big-endian, already minimal or not: the caller decides). */
function der(r: string, s: string): Uint8Array {
  const integer = (value: string) =>
    `02${(value.length / 2).toString(16).padStart(2, "0")}${value}`;
  const body = integer(r) + integer(s);
  const length = body.length / 2;
  const prefix =
    length >= 0x80
      ? `3081${length.toString(16)}`
      : `30${length.toString(16).padStart(2, "0")}`;
  return hex(prefix + body);
}
const ones = (n: number, fill = "11") => fill.repeat(n);

describe("derToJoseSignature", () => {
  it("pads a short integer on the left (leading-zero case)", () => {
    // r has 31 significant bytes: DER carries 31 bytes, JOSE needs 32 with a zero in front.
    const raw = derToJoseSignature(der(ones(31), ones(32)));
    expect(toHex(raw)).toBe(`00${ones(31)}${ones(32)}`);
  });
  it("drops the sign byte of a 33-byte integer", () => {
    const raw = derToJoseSignature(
      der(`00${ones(32, "ff")}`, `00${ones(32, "80")}`),
    );
    expect(toHex(raw)).toBe(`${ones(32, "ff")}${ones(32, "80")}`);
    expect(raw).toHaveLength(64);
  });
  it("handles the 70, 71 and 72 byte shapes", () => {
    // 70: both 32 bytes, high bits clear; 71: one 33; 72: both 33.
    expect(der(ones(32), ones(32))).toHaveLength(70);
    expect(der(`00${ones(32, "ff")}`, ones(32))).toHaveLength(71);
    expect(der(`00${ones(32, "ff")}`, `00${ones(32, "ff")}`)).toHaveLength(72);
    for (const signature of [
      der(ones(32), ones(32)),
      der(`00${ones(32, "ff")}`, ones(32)),
      der(`00${ones(32, "ff")}`, `00${ones(32, "ff")}`),
    ])
      expect(derToJoseSignature(signature)).toHaveLength(64);
  });
  it("handles a one-byte integer and the smallest signature", () => {
    const raw = derToJoseSignature(der("01", "7f"));
    expect(toHex(raw)).toBe(`${"00".repeat(31)}01${"00".repeat(31)}7f`);
  });
  it("accepts a fixed known vector", () => {
    // r = 0x00ff..(33 bytes with sign byte), s = 0x01 followed by 31 bytes.
    const s = `01${"cd".repeat(31)}`;
    expect(
      toHex(derToJoseSignature(hex(`3045022100${"ab".repeat(32)}0220${s}`))),
    ).toBe(`${"ab".repeat(32)}${s}`);
  });
  it("round-trips real WebCrypto signatures", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    for (let i = 0; i < 150; i++) {
      const raw = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          (pair as CryptoKeyPair).privateKey,
          new Uint8Array([i]),
        ),
      );
      // Re-encode as DER the way a KMS does: minimal integers with a sign byte when the top bit is set.
      const minimal = (half: Uint8Array) => {
        let start = 0;
        while (start < half.length - 1 && half[start] === 0) start++;
        const trimmed = toHex(half.subarray(start));
        return (half[start] as number) & 0x80 ? `00${trimmed}` : trimmed;
      };
      const encoded = der(
        minimal(raw.subarray(0, 32)),
        minimal(raw.subarray(32)),
      );
      expect(toHex(derToJoseSignature(encoded))).toBe(toHex(raw));
    }
  });
  it("rejects malformed input", () => {
    const good = der(ones(32), ones(32));
    const cases: Record<string, Uint8Array> = {
      empty: new Uint8Array(),
      "wrong tag": Uint8Array.of(0x31, ...good.subarray(1)),
      "trailing byte": Uint8Array.of(...good, 0),
      truncated: good.subarray(0, good.length - 1),
      "long form that should be short": Uint8Array.of(
        0x30,
        0x81,
        good[1] as number,
        ...good.subarray(2),
      ),
      "two byte length": Uint8Array.of(
        0x30,
        0x82,
        0x00,
        good[1] as number,
        ...good.subarray(2),
      ),
      "negative integer (no sign byte)": der(ones(32, "ff"), ones(32)),
      "non-minimal zero pad": der(`00${ones(32)}`, ones(32)),
      "integer wider than 32 bytes": der(`00${ones(33, "ff")}`, ones(32)),
      "zero integer": der("00", ones(32)),
      "empty integer": hex("3006020002010102"),
      "integer tag swapped": Uint8Array.of(
        ...good.subarray(0, 2),
        0x03,
        ...good.subarray(3),
      ),
    };
    for (const [name, input] of Object.entries(cases))
      expect(() => derToJoseSignature(input), name).toThrow(
        /Malformed ECDSA DER/,
      );
  });
});

describe("base64 and PEM helpers", () => {
  it("round-trips base64 and rejects junk", () => {
    const bytes = Uint8Array.of(0, 1, 2, 250, 251, 252, 253);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(base64ToBytes("AAEC\nA/0=")).toEqual(Uint8Array.of(0, 1, 2, 3, 253));
    expect(() => base64ToBytes("not base64!")).toThrow();
  });
  it("extracts the body of a PEM block", () => {
    const pem = `-----BEGIN PUBLIC KEY-----\n${bytesToBase64(Uint8Array.of(1, 2, 3))}\n-----END PUBLIC KEY-----\n`;
    expect(pemToDer(pem)).toEqual(Uint8Array.of(1, 2, 3));
    expect(() => pemToDer("garbage")).toThrow(/PEM/);
    expect(() => pemToDer("-----BEGIN A-----\nAAAA\n-----END B-----")).toThrow(
      /PEM/,
    );
  });
});

describe("publicJwkFromSpki", () => {
  it("derives the JWK and thumbprint kid of a P-256 SPKI, and rejects other keys", async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const spki = new Uint8Array(
      await crypto.subtle.exportKey("spki", pair.publicKey),
    );
    const jwk = await publicJwkFromSpki(spki);
    const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as {
      x: string;
      y: string;
    };
    expect(jwk).toMatchObject({
      kty: "EC",
      crv: "P-256",
      x: exported.x,
      y: exported.y,
      alg: "ES256",
      use: "sig",
    });
    expect(jwk.kid).toHaveLength(16);
    // The same derivation as `errtraq keys generate`.
    const generated = await generateErrtraqKeyPair();
    const generatedSpki = await crypto.subtle.exportKey(
      "spki",
      await crypto.subtle.importKey(
        "jwk",
        {
          kty: "EC",
          crv: "P-256",
          x: generated.privateJwk.x,
          y: generated.privateJwk.y,
        },
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["verify"],
      ),
    );
    expect((await publicJwkFromSpki(new Uint8Array(generatedSpki))).kid).toBe(
      generated.privateJwk.kid,
    );
    const p384 = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-384" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    await expect(
      publicJwkFromSpki(
        new Uint8Array(await crypto.subtle.exportKey("spki", p384.publicKey)),
      ),
    ).rejects.toThrow(/P-256/);
    // A point that is not on the curve.
    const bad = spki.slice();
    bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 0xff;
    await expect(publicJwkFromSpki(bad)).rejects.toThrow();
    await expect(publicJwkFromSpki(spki.subarray(1))).rejects.toThrow(/P-256/);
  });
});

describe("TokenSigner variant of mintErrtraqJwt", () => {
  it("signs through the signer, with its kid, and the result verifies against the public key", async () => {
    const pair = await generateErrtraqKeyPair();
    const inner = await createJwkTokenSigner(pair.privateJwk);
    const seen: Uint8Array[] = [];
    const signer: TokenSigner = {
      kid: "from-signer",
      alg: "ES256",
      sign: async (input) => {
        seen.push(input);
        return inner.sign(input);
      },
    };
    const token = await mintErrtraqJwt({
      signer,
      issuer: "errtraq:demo",
      org: "org",
      now: 1_700_000_000,
    });
    const [header, payload, signature] = token.split(".") as [
      string,
      string,
      string,
    ];
    expect(
      JSON.parse(atob(header.replaceAll("-", "+").replaceAll("_", "/"))),
    ).toEqual({ alg: "ES256", typ: "JWT", kid: "from-signer" });
    expect(
      JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))),
    ).toMatchObject({ iss: "errtraq:demo", org: "org", iat: 1_700_000_000 });
    expect(new TextDecoder().decode(seen[0])).toBe(`${header}.${payload}`);
    const raw = base64ToBytes(
      signature.replaceAll("-", "+").replaceAll("_", "/"),
    );
    expect(raw).toHaveLength(64);
    expect(
      await verifyEs256Signature(
        pair.publicJwks.keys[0],
        new TextEncoder().encode(`${header}.${payload}`),
        raw,
      ),
    ).toBe(true);
  });
  it("refuses a signer that returns the wrong signature shape", async () => {
    const signer: TokenSigner = {
      kid: "k",
      alg: "ES256",
      sign: async () => new Uint8Array(70),
    };
    await expect(
      mintErrtraqJwt({ signer, issuer: "errtraq:demo", org: "org" }),
    ).rejects.toThrow(/raw 64-byte/);
  });
});
