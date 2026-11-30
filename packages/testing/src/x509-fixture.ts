/**
 * A tiny X.509 writer for tests (ECDSA P-256 with SHA-256 only): throwaway CAs and client
 * certificates without openssl. Node only; never imported by shipped code.
 */
import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from "node:crypto";

const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  const len =
    body.length < 128
      ? Buffer.from([body.length])
      : body.length < 256
        ? Buffer.from([0x81, body.length])
        : Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...p: Uint8Array[]) => der(0x30, ...p);
const set = (...p: Uint8Array[]) => der(0x31, ...p);
const oid = (value: string) => {
  const nums = value.split(".").map(Number);
  const bytes = [(nums[0] as number) * 40 + (nums[1] as number)];
  for (const n of nums.slice(2)) {
    const chunk = [n & 0x7f];
    for (let rest = n >> 7; rest > 0; rest >>= 7)
      chunk.unshift((rest & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
};
const utf8 = (s: string) => der(0x0c, Buffer.from(s, "utf8"));
const time = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, "0");
  const s = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return der(0x18, Buffer.from(s, "ascii")); // GeneralizedTime
};
const int = (n: Buffer) =>
  der(
    0x02,
    n[0] !== undefined && n[0] >= 0x80
      ? Buffer.concat([Buffer.from([0]), n])
      : n,
  );

const ATTRS: Record<string, string> = {
  C: "2.5.4.6",
  O: "2.5.4.10",
  OU: "2.5.4.11",
  CN: "2.5.4.3",
};
/** Most specific RDN first, like RFC 2253: `["CN=ci", "O=Acme"]`. Encoded least specific first. */
function name(rdns: readonly string[]): Buffer {
  return seq(
    ...[...rdns].reverse().map((rdn) => {
      const at = rdn.indexOf("=");
      return set(
        seq(oid(ATTRS[rdn.slice(0, at)] as string), utf8(rdn.slice(at + 1))),
      );
    }),
  );
}
const ECDSA_SHA256 = () => seq(oid("1.2.840.10045.4.3.2"));

export interface TestKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
}
export function generateTestKeyPair(): TestKeyPair {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" });
}

export interface TestCertificate {
  pem: string;
  der: Buffer;
  /** PEM PKCS#8 private key. */
  keyPem: string;
  keyPair: TestKeyPair;
  /** Hex SHA-256 of the DER certificate. */
  fingerprint: string;
  subject: readonly string[];
}
export interface CertificateOptions {
  /** RFC 2253 order (most specific first), e.g. `["CN=ci", "O=Acme"]`. */
  subject: readonly string[];
  /** Signed by this issuer; self-signed when absent. */
  issuer?: TestCertificate;
  notBefore?: Date;
  notAfter?: Date;
  ca?: boolean;
  san?: { dns?: string[]; uri?: string[]; email?: string[] };
  keyPair?: TestKeyPair;
  serial?: number;
}

export function issueCertificate(options: CertificateOptions): TestCertificate {
  const keyPair = options.keyPair ?? generateTestKeyPair();
  const signing = options.issuer?.keyPair ?? keyPair;
  const issuerName = options.issuer?.subject ?? options.subject;
  const spki = keyPair.publicKey.export({ type: "spki", format: "der" });
  const extensions: Buffer[] = [];
  if (options.ca !== undefined)
    extensions.push(
      seq(
        oid("2.5.29.19"),
        der(0x01, Buffer.from([0xff])),
        der(0x04, seq(...(options.ca ? [der(0x01, Buffer.from([0xff]))] : []))),
      ),
    );
  if (options.san) {
    const names = [
      ...(options.san.dns ?? []).map((v) => der(0x82, Buffer.from(v))),
      ...(options.san.uri ?? []).map((v) => der(0x86, Buffer.from(v))),
      ...(options.san.email ?? []).map((v) => der(0x81, Buffer.from(v))),
    ];
    extensions.push(seq(oid("2.5.29.17"), der(0x04, seq(...names))));
  }
  const tbs = seq(
    der(0xa0, int(Buffer.from([2]))),
    int(Buffer.from([options.serial ?? 1, 0x7f])),
    ECDSA_SHA256(),
    name(issuerName),
    seq(
      time(options.notBefore ?? new Date(Date.now() - 3600_000)),
      time(options.notAfter ?? new Date(Date.now() + 86_400_000)),
    ),
    name(options.subject),
    Buffer.from(spki),
    ...(extensions.length ? [der(0xa3, seq(...extensions))] : []),
  );
  const signature = sign("sha256", tbs, signing.privateKey);
  const certDer = seq(
    tbs,
    ECDSA_SHA256(),
    der(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );
  const b64 = certDer
    .toString("base64")
    .match(/.{1,64}/g)
    ?.join("\n");
  const keyPem = keyPair.privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;
  return {
    pem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    der: certDer,
    keyPem,
    keyPair,
    fingerprint: createHash("sha256").update(certDer).digest("hex"),
    subject: options.subject,
  };
}
