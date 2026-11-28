import { createLevelLogger, type Logger } from "@moriyoshi/errtraq-core";

/** Create the per-process Cloud Run logger; invalid deployment values fail back to info. */
export function createCloudRunLogger(
  value: string | undefined,
  sink: Pick<Console, "debug" | "info" | "warn" | "error"> = console,
): Logger {
  return createLevelLogger(value, sink);
}
