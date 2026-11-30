import {
  MTLS_AUTH_METHODS,
  type SelfSignedTlsClientAuthSetting,
  type TlsClientAuthSetting,
  type TokenIssuerClientSetting,
} from "@moriyoshi/errtraq-core/runtime";
import type { ClientAuthenticator, ClientAuthResult } from "./client-auth.js";
import { timingSafeEqual } from "./identity-proxy.js";

/**
 * A client certificate the platform vouches for (design section 4.4.1). It is built by the code
 * that terminates TLS, or by the edge that did, and handed to the issuer app through
 * `IssuerAppOptions.peerCertificate`; it is never read from a request header.
 */
export interface ClientCertificate {
  /** The TLS layer validated the chain to a CA the operator configured (and not revoked). */
  chainVerified: boolean;
  /** Subject DN, RFC 2253 text (most specific RDN first). */
  subjectDn?: string;
  issuerDn?: string;
  sanDns?: string[];
  sanUris?: string[];
  sanEmails?: string[];
  /** SHA-256 of the DER certificate, hex (case and colons are normalized). */
  fingerprintSha256: string;
  /** Seconds since the epoch. */
  notBefore?: number;
  notAfter?: number;
}

/** Lowercase hex without separators. */
export function normalizeThumbprint(value: string): string {
  return value.replaceAll(":", "").toLowerCase();
}

/**
 * A DN in comparable form: RDNs split on unescaped commas, attribute types upper-cased, spaces around
 * the parts trimmed. Values stay case-sensitive (stricter, never looser, than the usual matching rules).
 */
export function normalizeDn(value: string): string {
  const parts: string[] = [];
  let current = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string;
    if (ch === "\\" && i + 1 < value.length) {
      current += ch + value[i + 1];
      i++;
    } else if (ch === ",") {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  parts.push(current);
  return parts
    .map((part) => {
      const at = part.indexOf("=");
      return at < 0
        ? part.trim()
        : `${part.slice(0, at).trim().toUpperCase()}=${part.slice(at + 1).trim()}`;
    })
    .join(",");
}

/** OpenSSL's newline separated subject (`C=US\nO=Acme\nCN=ci`, least specific first) as RFC 2253. */
export function dnFromOpenSsl(subject: string): string {
  return subject
    .split("\n")
    .filter(Boolean)
    .reverse()
    .map((rdn) => {
      const at = rdn.indexOf("=");
      return at < 0
        ? rdn
        : `${rdn.slice(0, at)}=${rdn.slice(at + 1).replaceAll(",", "\\,")}`;
    })
    .join(",");
}

const refuse = (reason: string): ClientAuthResult => ({
  ok: false,
  error: "invalid_client",
  reason,
});

const sameText = (a: string, b: string) => timingSafeEqual(a, b);

type MtlsSetting = TlsClientAuthSetting | SelfSignedTlsClientAuthSetting;

/**
 * The two RFC 8705 methods. The `client_id` parameter picks the entry (a certificate is never
 * searched across clients); the entry's own method decides which check runs. `tls_client_auth`
 * needs the platform's `chainVerified` and then a configured subject DN or SAN to match (and the
 * issuer DN when configured); `self_signed_tls_client_auth` needs a pinned thumbprint (the handshake
 * proved possession of the key). Validity dates are re-checked here. Every failure is the same
 * generic `invalid_client`; nothing of the certificate is echoed.
 */
export function mtlsAuthenticators(options: {
  clients: readonly TokenIssuerClientSetting[];
}): ClientAuthenticator[] {
  const entries = new Map<string, MtlsSetting>(
    options.clients.flatMap((client) =>
      (MTLS_AUTH_METHODS as readonly string[]).includes(client.auth.method)
        ? [[client.id, client.auth as MtlsSetting] as const]
        : [],
    ),
  );
  const make = (
    method: (typeof MTLS_AUTH_METHODS)[number],
  ): ClientAuthenticator => ({
    method,
    applies: ({ params, headers, clientCertificate }) =>
      clientCertificate !== undefined &&
      !params.has("client_assertion") &&
      !params.has("client_assertion_type") &&
      !params.has("client_secret") &&
      !headers.has("authorization") &&
      entries.get(params.get("client_id") ?? "")?.method === method,
    async authenticate({ params, clientCertificate: cert, now }) {
      const id = params.get("client_id") ?? "";
      const setting = entries.get(id);
      if (!cert || !setting || setting.method !== method)
        return refuse("no certificate or unknown client");
      if (cert.notBefore !== undefined && now < cert.notBefore)
        return refuse("certificate not yet valid");
      if (cert.notAfter !== undefined && now >= cert.notAfter)
        return refuse("certificate expired");
      const fingerprint = normalizeThumbprint(cert.fingerprintSha256);
      let matched: string | undefined;
      if (setting.method === "self_signed_tls_client_auth") {
        let hit = false;
        for (const pinned of setting.certificateSha256)
          hit = (await sameText(fingerprint, pinned)) || hit;
        if (!hit) return refuse("certificate not registered");
      } else {
        if (!cert.chainVerified)
          return refuse("certificate chain not verified");
        if (setting.issuerDn !== undefined) {
          if (
            cert.issuerDn === undefined ||
            normalizeDn(cert.issuerDn) !== normalizeDn(setting.issuerDn)
          )
            return refuse("issuer mismatch");
        }
        if (setting.subjectDn !== undefined) {
          if (
            cert.subjectDn === undefined ||
            normalizeDn(cert.subjectDn) !== normalizeDn(setting.subjectDn)
          )
            return refuse("subject mismatch");
          matched = normalizeDn(cert.subjectDn);
        }
        const sans: [string | undefined, string[] | undefined][] = [
          [setting.sanDns, cert.sanDns],
          [setting.sanUri, cert.sanUris],
          [setting.sanEmail, cert.sanEmails],
        ];
        for (const [wanted, present] of sans)
          if (wanted !== undefined && !present?.includes(wanted))
            return refuse("subject alternative name mismatch");
      }
      return {
        ok: true,
        clientId: id,
        evidence: {
          method,
          certificate: fingerprint,
          ...(matched ? { principal: matched } : {}),
        },
      };
    },
  });
  const present = new Set([...entries.values()].map((s) => s.method));
  return MTLS_AUTH_METHODS.filter((m) => present.has(m)).map(make);
}
