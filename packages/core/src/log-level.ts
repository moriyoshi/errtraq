import type { Logger } from "./ports.js";

/** A console-like sink; Web runtimes and Node both supply these methods. */
export type LogSink = Pick<Console, "debug" | "info" | "warn" | "error">;
export function createLevelLogger(
  value: string | undefined,
  sink: LogSink,
  empty: unknown = {},
): Logger {
  const levels = ["debug", "info", "warn", "error"] as const;
  const index = levels.findIndex((level) => level === (value ?? "info"));
  const threshold = index < 0 ? 1 : index;
  if (index < 0) sink.warn("Invalid ERRTRAQ_LOG_LEVEL; using info");
  return {
    debug: (message, fields) => {
      if (threshold <= 0) sink.debug(message, fields ?? empty);
    },
    info: (message, fields) => {
      if (threshold <= 1) sink.info(message, fields ?? empty);
    },
    warn: (message, fields) => {
      if (threshold <= 2) sink.warn(message, fields ?? empty);
    },
    error: (message, fields) => {
      if (threshold <= 3) sink.error(message, fields ?? empty);
    },
  };
}
