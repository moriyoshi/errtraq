import { chmod, writeFile } from "node:fs/promises";

export interface DevEnvironment {
  dsn: string;
  /** The local listen origin the UI dev server proxies `/api/0` to. */
  apiOrigin: string;
  token?: string;
  issuer?: string;
  clientId?: string;
}

/**
 * The dotenv text `errtraq dev --write-env` writes: the DSN and JWT for `pnpm seed:ui`, and the API
 * target and development issuer for the UI dev server. Without a dev issuer the `VITE_*` lines
 * are left out, so the UI's `.env.development` still applies.
 */
export function devEnvFile(environment: DevEnvironment): string {
  const lines = [
    "# Written by `errtraq dev --write-env`; replaced on every run. Holds a JWT: do not commit.",
    `ERRTRAQ_DSN=${environment.dsn}`,
    ...(environment.token ? [`ERRTRAQ_TOKEN=${environment.token}`] : []),
    `ERRTRAQ_API_TARGET=${environment.apiOrigin}`,
    ...(environment.issuer && environment.clientId
      ? [
          `VITE_ERRTRAQ_OIDC_ISSUER=${environment.issuer}`,
          `VITE_ERRTRAQ_OIDC_CLIENT_ID=${environment.clientId}`,
        ]
      : []),
  ];
  return `${lines.join("\n")}\n`;
}

/** Writes the file owner-only: it carries a bearer token. */
export async function writeDevEnvFile(
  path: string,
  environment: DevEnvironment,
): Promise<void> {
  await writeFile(path, devEnvFile(environment), { mode: 0o600 });
  // `mode` applies only when the file is created; an older file keeps its permissions otherwise.
  await chmod(path, 0o600);
}
