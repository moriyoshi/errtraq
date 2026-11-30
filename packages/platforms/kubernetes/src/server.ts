import {
  createServer as createHttpsServer,
  type ServerOptions,
} from "node:https";
import { isIP } from "node:net";
import { serve } from "@hono/node-server";

export interface RunningServer {
  close(): Promise<void>;
  port: number;
}

/** How often a TLS listener looks at its certificate files again (a mounted Secret is rewritten in place). */
export const TLS_RELOAD_INTERVAL_MS = 60_000;

export interface ServerTls {
  /** The `https` server options read at start (certificate, key, client CA, `requestCert`). */
  options: ServerOptions;
  /**
   * Reads the options again. When the files changed, the listener swaps its secure context for new
   * connections; a failure keeps the old one (`onError` reports it). Absent: no reload.
   */
  reload?: () => Promise<ServerOptions>;
  reloadIntervalMs?: number;
  onReloaded?: () => void;
  onReloadError?: (error: unknown) => void;
}

const sameFiles = (a: ServerOptions, b: ServerOptions): boolean => {
  const eq = (x: unknown, y: unknown) =>
    x === y || (Buffer.isBuffer(x) && Buffer.isBuffer(y) && x.equals(y));
  return eq(a.cert, b.cert) && eq(a.key, b.key) && eq(a.ca, b.ca);
};

/**
 * Start an HTTP server (HTTPS when `tls` is given); every probe and public listener binds all
 * interfaces of the pod network. The handler's second argument is Hono's per-request environment
 * (`{ incoming }`), which is where a TLS listener's peer certificate is read.
 */
export function createServer(
  fetchHandler: (
    request: Request,
    env?: unknown,
  ) => Response | Promise<Response>,
  options: { port: number; hostname?: string; tls?: ServerTls },
): RunningServer {
  const hostname = options.hostname ?? "0.0.0.0";
  if (
    !isIP(hostname) &&
    !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
      hostname,
    )
  )
    throw new Error("Invalid ERRTRAQ_HOST");
  const tls = options.tls;
  const server = serve({
    fetch: fetchHandler,
    port: options.port,
    hostname,
    ...(tls
      ? { createServer: createHttpsServer, serverOptions: tls.options }
      : {}),
  } as Parameters<typeof serve>[0]);
  let current = tls?.options;
  let reloading = false;
  const timer =
    tls?.reload && current
      ? setInterval(() => {
          if (reloading) return;
          reloading = true;
          void tls
            .reload?.()
            .then((next) => {
              if (current && sameFiles(current, next)) return;
              (
                server as unknown as {
                  setSecureContext(options: ServerOptions): void;
                }
              ).setSecureContext(next);
              current = next;
              tls.onReloaded?.();
            })
            .catch((error: unknown) => tls.onReloadError?.(error))
            .finally(() => {
              reloading = false;
            });
        }, tls.reloadIntervalMs ?? TLS_RELOAD_INTERVAL_MS)
      : undefined;
  timer?.unref();
  return {
    port: options.port,
    close: () => {
      clearInterval(timer);
      return new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
