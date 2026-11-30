import { readFile } from "node:fs/promises";
import type { ServerOptions } from "node:https";
import type { TLSSocket } from "node:tls";
import { type ClientCertificate, dnFromOpenSsl } from "@moriyoshi/errtraq-http";

/** `tokenIssuer.tls`: the issuer's own TLS listener (design section 4.4.1). */
export interface IssuerTlsConfig {
  certFile: string;
  keyFile: string;
  /** The CA the client certificates chain to (`tls_client_auth`); never the system roots. */
  clientCaFile?: string;
}

/**
 * Options of the issuer's `https` server. A client certificate is requested but not required (a
 * client of another method sends none), and a failed chain does not abort the handshake: the app
 * sees `chainVerified: false` and refuses the certificate-based methods with the generic error.
 * Without `clientCaFile` there is no trust anchor, so nothing is ever reported as verified.
 */
export async function issuerTlsOptions(
  tls: IssuerTlsConfig,
  resolvePath: (path: string) => string,
): Promise<ServerOptions> {
  const [cert, key, ca] = await Promise.all([
    readFile(resolvePath(tls.certFile)),
    readFile(resolvePath(tls.keyFile)),
    tls.clientCaFile ? readFile(resolvePath(tls.clientCaFile)) : undefined,
  ]);
  return {
    cert,
    key,
    requestCert: true,
    rejectUnauthorized: false,
    minVersion: "TLSv1.2",
    // An empty list would fall back to the default roots; with no CA configured, pin none.
    ...(ca ? { ca } : {}),
    // `authorized` is read in `peerCertificate`; ca-less listeners ignore it.
  };
}

function sanList(text: string | undefined, prefix: string): string[] {
  if (!text) return [];
  return text
    .split(/,\s+(?=(?:DNS|URI|IP Address|email|Registered ID|othername)[:.])/i)
    .flatMap((item) => {
      if (!item.toLowerCase().startsWith(`${prefix.toLowerCase()}:`)) return [];
      let value = item.slice(prefix.length + 1);
      if (value.startsWith('"')) {
        try {
          value = JSON.parse(value) as string;
        } catch {
          return [];
        }
      }
      return [value];
    });
}

/**
 * The peer certificate of this connection from the TLS socket itself: what the handshake proved,
 * never a request header. `getEnv` is Hono's per-request environment (`{ incoming }`).
 */
export function peerCertificateFrom(
  hasCa: boolean,
): (request: Request, env: unknown) => ClientCertificate | undefined {
  return (_request, env) => {
    const socket = (env as { incoming?: { socket?: TLSSocket } } | undefined)
      ?.incoming?.socket;
    if (!socket || typeof socket.getPeerX509Certificate !== "function")
      return undefined;
    const x509 = socket.getPeerX509Certificate();
    if (!x509) return undefined;
    const notBefore = Date.parse(x509.validFrom);
    const notAfter = Date.parse(x509.validTo);
    return {
      chainVerified: hasCa && socket.authorized === true,
      subjectDn: dnFromOpenSsl(x509.subject),
      issuerDn: dnFromOpenSsl(x509.issuer),
      sanDns: sanList(x509.subjectAltName, "DNS"),
      sanUris: sanList(x509.subjectAltName, "URI"),
      sanEmails: sanList(x509.subjectAltName, "email"),
      fingerprintSha256: x509.fingerprint256,
      ...(Number.isNaN(notBefore) ? {} : { notBefore: notBefore / 1000 }),
      ...(Number.isNaN(notAfter) ? {} : { notAfter: notAfter / 1000 }),
    };
  };
}
