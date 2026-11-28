import type { Logger } from "@moriyoshi/errtraq-core";

/** Create the per-process Cloud Run logger; invalid deployment values fail back to info. */
export function createCloudRunLogger(
  value: string | undefined,
  sink: Pick<Console, "debug" | "info" | "warn" | "error"> = console,
): Logger {
  const levels = ["debug", "info", "warn", "error"] as const;
  const index = levels.findIndex((level) => level === (value ?? "info"));
  const threshold = index < 0 ? 1 : index;
  if (index < 0) sink.warn("Invalid ERRTRAQ_LOG_LEVEL; using info");
  return {
    debug: (message, fields) => {
      if (threshold <= 0) sink.debug(message, fields ?? {});
    },
    info: (message, fields) => {
      if (threshold <= 1) sink.info(message, fields ?? {});
    },
    warn: (message, fields) => {
      if (threshold <= 2) sink.warn(message, fields ?? {});
    },
    error: (message, fields) => {
      if (threshold <= 3) sink.error(message, fields ?? {});
    },
  };
}
