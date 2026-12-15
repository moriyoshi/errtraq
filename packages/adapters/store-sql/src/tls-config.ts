import { z } from "zod";

/**
 * Private-CA and client-certificate TLS for the SQL stores that connect over a connection string
 * (PostgreSQL and MySQL secret mode). Paths, not PEM text, so a cert-manager Secret mounted under
 * the pod can rotate: each new connection reads the files again. This module is the Workers-safe
 * half (the stack selections import it); `tls.ts` reads the files on Node.
 */
export const sqlTlsSchema = z
  .strictObject({
    /** PEM file of the CA that signed the server certificate (replaces the system roots). */
    caPath: z.string().min(1).optional(),
    /** PEM file of the client certificate; with `keyPath`. */
    certPath: z.string().min(1).optional(),
    /** PEM file of the client private key; with `certPath`. */
    keyPath: z.string().min(1).optional(),
  })
  .superRefine((value, context) => {
    if (
      value.caPath === undefined &&
      value.certPath === undefined &&
      value.keyPath === undefined
    )
      context.addIssue({
        code: "custom",
        message: "tls needs at least one of caPath, certPath and keyPath",
      });
    if ((value.certPath === undefined) !== (value.keyPath === undefined))
      context.addIssue({
        code: "custom",
        path: [value.certPath === undefined ? "certPath" : "keyPath"],
        message: "certPath and keyPath go together",
      });
  });
export type SqlTlsConfig = z.input<typeof sqlTlsSchema>;

/** The runtimes' fixed message for options that cannot work without files and Node's TLS. */
export function refuseTls(input: unknown, where: string): void {
  if (input !== null && typeof input === "object" && "tls" in input)
    throw new Error(
      `tls (caPath, certPath, keyPath) is not supported ${where}: it reads files and runs on Node.js only`,
    );
}
