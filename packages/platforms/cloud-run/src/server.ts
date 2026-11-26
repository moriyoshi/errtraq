import { isIP } from "node:net";
import { serve } from "@hono/node-server";

export interface ServerOptions {
  /** Cloud Run sets `PORT`; the default is only for running a bundle by hand. */
  port?: number;
  hostname?: string;
}
/** Start the HTTP server; Cloud Run defaults to all interfaces on the container network. */
export function createServer(
  fetchHandler: (request: Request) => Response | Promise<Response>,
  environment: Readonly<Record<string, string | undefined>>,
  options: ServerOptions = {},
): { close(): Promise<void>; port: number } {
  const raw = options.port ?? Number(environment.PORT ?? 8080);
  if (!Number.isInteger(raw) || raw < 1 || raw > 65535)
    throw new Error("Invalid PORT");
  const hostname = options.hostname ?? environment.ERRTRAQ_HOST ?? "0.0.0.0";
  // Accept IP literals and DNS hostnames, never URLs, whitespace, ports or empty labels.
  if (
    !isIP(hostname) &&
    (/^\d+(?:\.\d+){3}$/.test(hostname) ||
      !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
        hostname,
      ))
  )
    throw new Error("Invalid ERRTRAQ_HOST");
  const server = serve({
    fetch: fetchHandler,
    port: raw,
    hostname,
  });
  return {
    port: raw,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
