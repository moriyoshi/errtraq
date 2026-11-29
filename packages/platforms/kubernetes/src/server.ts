import { isIP } from "node:net";
import { serve } from "@hono/node-server";

export interface RunningServer {
  close(): Promise<void>;
  port: number;
}
/** Start an HTTP server; every probe and public listener binds all interfaces of the pod network. */
export function createServer(
  fetchHandler: (request: Request) => Response | Promise<Response>,
  options: { port: number; hostname?: string },
): RunningServer {
  const hostname = options.hostname ?? "0.0.0.0";
  if (
    !isIP(hostname) &&
    !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
      hostname,
    )
  )
    throw new Error("Invalid ERRTRAQ_HOST");
  const server = serve({
    fetch: fetchHandler,
    port: options.port,
    hostname,
  });
  return {
    port: options.port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
