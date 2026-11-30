import {
  type IssuerTlsConfig,
  issuerTlsOptions,
  peerCertificateFrom,
} from "@moriyoshi/errtraq-issuer-tls";
import { z } from "zod";
import type { IssuerHandlerOptions } from "./issuer-handler.js";
import type { ServerTls } from "./server.js";
import { ISSUER_TLS_ENV } from "./stack.js";

const tlsConfig = z.strictObject({
  certFile: z.string().min(1),
  keyFile: z.string().min(1),
  clientCaFile: z.string().min(1).optional(),
});

/** `ERRTRAQ_ISSUER_TLS`: the files the chart mounted into the issuer pod; absent means plain HTTP. */
export function issuerTlsFromEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): IssuerTlsConfig | undefined {
  const value = environment[ISSUER_TLS_ENV];
  if (value === undefined || value === "") return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error(`${ISSUER_TLS_ENV} is not valid JSON`);
  }
  const parsed = tlsConfig.safeParse(raw);
  if (!parsed.success) throw new Error(`${ISSUER_TLS_ENV} is not valid`);
  return parsed.data;
}

/** The listener's TLS (reloading the mounted files) and the peer-certificate source of the issuer app. */
export async function issuerTls(
  config: IssuerTlsConfig,
  hooks: Pick<ServerTls, "onReloaded" | "onReloadError"> & {
    reloadIntervalMs?: number;
  } = {},
): Promise<{
  tls: ServerTls;
  peerCertificate: NonNullable<IssuerHandlerOptions["peerCertificate"]>;
}> {
  const read = () => issuerTlsOptions(config, (path) => path);
  const options = await read();
  return {
    tls: { options, reload: read, ...hooks },
    peerCertificate: peerCertificateFrom(options.ca !== undefined),
  };
}
