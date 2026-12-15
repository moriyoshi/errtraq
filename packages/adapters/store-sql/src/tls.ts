import { readFileSync } from "node:fs";
import { type SqlTlsConfig, sqlTlsSchema } from "./tls-config.js";

export { refuseTls, type SqlTlsConfig, sqlTlsSchema } from "./tls-config.js";

/** The `ssl` object both drivers take; the properties are read from the files when accessed. */
export interface SqlTlsOptions {
  ca?: string;
  cert?: string;
  key?: string;
  rejectUnauthorized: true;
}

/**
 * Build the driver's `ssl` object. The files are read once now, so a missing or unreadable file
 * fails at startup with a clear message, and then again whenever a driver opens a connection (the
 * drivers read `ca`, `cert` and `key` of this one object per connection). If a later read fails,
 * for instance mid-rotation, the last good contents are kept rather than crashing the process.
 * Server certificate verification stays on.
 */
export function sqlTlsOptions(
  tls: SqlTlsConfig,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): SqlTlsOptions {
  const parsed = sqlTlsSchema.parse(tls);
  const options: SqlTlsOptions = { rejectUnauthorized: true };
  for (const [field, path] of [
    ["ca", parsed.caPath],
    ["cert", parsed.certPath],
    ["key", parsed.keyPath],
  ] as const) {
    if (path === undefined) continue;
    let last: string;
    try {
      last = readFile(path);
    } catch {
      throw new Error(`Cannot read the TLS ${field} file ${path}`);
    }
    Object.defineProperty(options, field, {
      enumerable: true,
      configurable: true,
      get: () => {
        try {
          last = readFile(path);
        } catch {
          // keep the last good contents
        }
        return last;
      },
    });
  }
  return options;
}
