import {
  createLevelLogger,
  type Logger,
  type LogSink,
} from "@moriyoshi/errtraq-core/runtime";

/**
 * One single-line JSON record: `level` (Lambda's upper-case names) and `message` come last so a
 * field can never replace them. Lambda's JSON log format merges a line that is already valid JSON
 * into its record and filters on `level`, so the application log level applies to these lines. A
 * field that cannot be serialized (a cycle, a BigInt) is dropped rather than losing the record.
 */
function record(
  level: "DEBUG" | "INFO" | "WARN" | "ERROR",
  message: string,
  fields: unknown,
): string {
  const extra =
    fields !== null && typeof fields === "object" && !Array.isArray(fields)
      ? fields
      : {};
  try {
    return JSON.stringify({ ...extra, level, message });
  } catch {
    return JSON.stringify({ level, message });
  }
}

/** Console methods that write the records as JSON lines; the console method keeps Lambda's own level mapping coherent. */
export function jsonLogSink(
  sink: Pick<Console, "debug" | "info" | "warn" | "error"> = console,
): LogSink {
  return {
    debug: (message: string, fields?: unknown) =>
      sink.debug(record("DEBUG", String(message), fields)),
    info: (message: string, fields?: unknown) =>
      sink.info(record("INFO", String(message), fields)),
    warn: (message: string, fields?: unknown) =>
      sink.warn(record("WARN", String(message), fields)),
    error: (message: string, fields?: unknown) =>
      sink.error(record("ERROR", String(message), fields)),
  };
}

/**
 * The Lambda logger: the shared level threshold (`ERRTRAQ_LOG_LEVEL`, which the module also maps
 * to the function's application log level) over JSON-line output. Other platforms keep
 * `createLevelLogger` with the plain console.
 */
export function createLambdaLogger(
  level: string | undefined,
  sink?: Pick<Console, "debug" | "info" | "warn" | "error">,
): Logger {
  return createLevelLogger(level, jsonLogSink(sink));
}
