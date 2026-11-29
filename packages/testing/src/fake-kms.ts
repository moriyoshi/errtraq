import { base64ToBytes, bytesToBase64 } from "@moriyoshi/errtraq-core";
import { joseToDer, signP256Digest } from "./p256-digest.js";

/**
 * In-process fake KMS endpoints for the signer adapters. Each owns a real local P-256 key and signs
 * with it, so the adapters' output is verified by WebCrypto exactly as the API would. They are
 * `fetch` implementations: pass `fetch` to the adapter and no network is touched.
 */
export interface FakeKmsFaults {
  /** Return a signature made by another key (the adapter's self check must catch it). */
  wrongKey?: boolean;
  /** Flip a bit in the DER signature. */
  corrupt?: boolean;
  /** Fail the next calls with this HTTP status and error body. */
  failWith?: { status: number; body: unknown };
}
export interface FakeKms {
  fetch: typeof fetch;
  /** DER SubjectPublicKeyInfo of the key. */
  spki: Uint8Array;
  faults: FakeKmsFaults;
  /** Every request seen: URL, headers and parsed body. */
  requests: { url: string; method: string; headers: Headers; body: unknown }[];
}

async function newKey() {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as {
    d: string;
  };
  return {
    spki: new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)),
    scalar: base64ToBytes(jwk.d.replaceAll("-", "+").replaceAll("_", "/")),
    sign: async (message: Uint8Array) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          pair.privateKey,
          new Uint8Array(message),
        ),
      ),
  };
}
const json = (status: number, body: unknown, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
async function bodyOf(
  init: RequestInit | undefined,
  input: Request | string | URL,
) {
  const raw =
    typeof init?.body === "string"
      ? init.body
      : input instanceof Request
        ? await input.text()
        : "";
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
}
function tamper(der: Uint8Array, faults: FakeKmsFaults): Uint8Array {
  if (!faults.corrupt) return der;
  const copy = der.slice();
  copy[copy.length - 1] = (copy[copy.length - 1] as number) ^ 0x01;
  return copy;
}

/** AWS KMS JSON 1.1 API: `TrentService.Sign` (RAW, ECDSA_SHA_256) and `GetPublicKey`. */
export async function createFakeAwsKms(options: {
  keyArn: string;
  /** Overrides what GetPublicKey reports, to test refusal of unsuitable keys. */
  keySpec?: string;
  keyUsage?: string;
}): Promise<FakeKms> {
  const key = await newKey();
  const other = await newKey();
  const faults: FakeKmsFaults = {};
  const requests: FakeKms["requests"] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? request?.headers);
    const url = String(request?.url ?? input);
    const body = await bodyOf(init, input);
    requests.push({ url, method: init?.method ?? "GET", headers, body });
    const authorization = headers.get("authorization") ?? "";
    if (
      !/^AWS4-HMAC-SHA256 Credential=[^/]+\/\d{8}\/[a-z0-9-]+\/kms\/aws4_request,/.test(
        authorization,
      )
    )
      return json(403, { __type: "InvalidSignatureException" });
    if (faults.failWith)
      return json(faults.failWith.status, faults.failWith.body);
    const target = headers.get("x-amz-target");
    const keyId = body?.KeyId;
    if (keyId !== options.keyArn)
      return json(400, { __type: "NotFoundException", message: "no such key" });
    if (target === "TrentService.GetPublicKey")
      return json(200, {
        KeyId: options.keyArn,
        PublicKey: bytesToBase64(key.spki),
        KeySpec: options.keySpec ?? "ECC_NIST_P256",
        KeyUsage: options.keyUsage ?? "SIGN_VERIFY",
        SigningAlgorithms: ["ECDSA_SHA_256"],
      });
    if (target === "TrentService.Sign") {
      if (
        body?.MessageType !== "RAW" ||
        body.SigningAlgorithm !== "ECDSA_SHA_256" ||
        typeof body.Message !== "string"
      )
        return json(400, { __type: "ValidationException" });
      const message = base64ToBytes(body.Message);
      if (message.length > 4096)
        return json(400, { __type: "ValidationException" });
      const raw = await (faults.wrongKey ? other : key).sign(message);
      return json(200, {
        KeyId: options.keyArn,
        SigningAlgorithm: "ECDSA_SHA_256",
        Signature: bytesToBase64(tamper(joseToDer(raw), faults)),
      });
    }
    return json(400, { __type: "UnknownOperationException" });
  };
  return { fetch: fakeFetch, spki: key.spki, faults, requests };
}

/** Cloud KMS REST API: `asymmetricSign` over a SHA-256 digest and `getPublicKey`. */
export async function createFakeGcpKms(options: {
  keyVersion: string;
  algorithm?: string;
}): Promise<FakeKms> {
  const key = await newKey();
  const other = await newKey();
  const faults: FakeKmsFaults = {};
  const requests: FakeKms["requests"] = [];
  const base = `/v1/${options.keyVersion}`;
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? request?.headers);
    const url = new URL(String(request?.url ?? input));
    const body = await bodyOf(init, input);
    requests.push({
      url: url.toString(),
      method: init?.method ?? "GET",
      headers,
      body,
    });
    if (!/^Bearer .+/.test(headers.get("authorization") ?? ""))
      return json(401, { error: { status: "UNAUTHENTICATED" } });
    if (faults.failWith)
      return json(faults.failWith.status, faults.failWith.body);
    if (url.pathname === `${base}/publicKey`) {
      const b64 = bytesToBase64(key.spki)
        .match(/.{1,64}/g)
        ?.join("\n");
      return json(200, {
        pem: `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n`,
        algorithm: options.algorithm ?? "EC_SIGN_P256_SHA256",
        name: options.keyVersion,
        protectionLevel: "SOFTWARE",
      });
    }
    if (url.pathname === `${base}:asymmetricSign`) {
      const digest = (body?.digest as { sha256?: unknown } | undefined)?.sha256;
      if (typeof digest !== "string")
        return json(400, { error: { status: "INVALID_ARGUMENT" } });
      const bytes = base64ToBytes(digest);
      if (bytes.length !== 32)
        return json(400, { error: { status: "INVALID_ARGUMENT" } });
      const raw = signP256Digest((faults.wrongKey ? other : key).scalar, bytes);
      return json(200, {
        name: options.keyVersion,
        signature: bytesToBase64(tamper(joseToDer(raw), faults)),
      });
    }
    return json(404, { error: { status: "NOT_FOUND" } });
  };
  return { fetch: fakeFetch, spki: key.spki, faults, requests };
}
