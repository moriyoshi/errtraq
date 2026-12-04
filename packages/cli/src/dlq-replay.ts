/**
 * `errtraq queue replay-dlq`: move dead-lettered messages back to the queue they came from.
 *
 * The engine is the same for every platform and owns the one rule that matters: a message leaves
 * the dead-letter queue only after the source queue accepted its re-send. A failed send releases
 * the message back to the dead-letter queue untouched. A crash between the send and the removal
 * leaves a duplicate, which every consumer tolerates (handlers are idempotent on `eventId`).
 * Message bodies can carry customer data, so nothing here ever prints one.
 */

/** One queue's dead letters, as one platform exposes them. `M` is the platform's leased message. */
export interface DeadLetterSource<M> {
  /** What moves where, for the report (queue names only). */
  readonly description: string;
  /** The most messages one lease, re-send and removal handle together. */
  readonly batchSize: number;
  /**
   * How many messages the dead-letter queue holds, up to `limit`. Changes nothing a consumer can
   * see: a source that cannot count without reading leases messages and returns them untouched.
   */
  peek(limit: number): Promise<DeadLetterCount>;
  /** Lease up to `max` messages (at most `batchSize`); an empty array means the queue is empty. */
  lease(max: number): Promise<M[]>;
  /** Send the batch to the source queue. `sent` messages were accepted, `failed` were not. */
  resend(batch: M[]): Promise<{ sent: M[]; failed: M[] }>;
  /** Delete messages already re-sent from the dead-letter queue; resolves with how many it could not delete. */
  remove(batch: M[]): Promise<number>;
  /** Give leased messages back to the dead-letter queue untouched. */
  release(batch: M[]): Promise<void>;
}
export interface DeadLetterCount {
  count: number;
  /** False when the figure is approximate or capped (`atLeast`). */
  exact: boolean;
  /** True when `count` reached the limit asked for: there may be more. */
  atLeast?: boolean;
  note?: string;
}
export interface ReplayOptions {
  /** Stop after this many messages (execute) or count up to this many (dry run). */
  max: number;
  execute: boolean;
}
export interface ReplayReport {
  description: string;
  execute: boolean;
  max: number;
  /** Dry run: what the dead-letter queue holds. */
  found?: DeadLetterCount;
  /** Execute: messages re-sent and removed from the dead-letter queue. */
  moved: number;
  /** Execute: messages re-sent whose removal failed; they stay in the DLQ and would be sent again by the next run. */
  duplicated: number;
  /** Execute: messages left in the DLQ because their re-send failed. */
  returned: number;
  /** A fixed-text reason the run stopped early; absent when it ended because the queue was empty or `max` was reached. */
  failure?: string;
}

/** A failed call to a queue service: the message is fixed text, never the service's own words. */
export class QueueServiceError extends Error {
  override name = "QueueServiceError";
  constructor(
    readonly service: string,
    readonly action: string,
    readonly status?: number,
    readonly reason?: string,
  ) {
    super(
      `${service} ${action} failed${status ? ` (HTTP ${status}${reason ? ` ${reason}` : ""})` : ""}`,
    );
  }
}

const describeFailure = (error: unknown): string =>
  error instanceof QueueServiceError
    ? error.message
    : "The queue service could not be reached";

/** Replay (or, without `execute`, count) the dead letters of one queue. */
export async function replayDeadLetters<M>(
  source: DeadLetterSource<M>,
  options: ReplayOptions,
): Promise<ReplayReport> {
  const report: ReplayReport = {
    description: source.description,
    execute: options.execute,
    max: options.max,
    moved: 0,
    duplicated: 0,
    returned: 0,
  };
  if (!options.execute) {
    try {
      report.found = await source.peek(options.max);
    } catch (error) {
      report.failure = describeFailure(error);
    }
    return report;
  }
  while (report.moved + report.duplicated < options.max) {
    const wanted = Math.min(
      source.batchSize,
      options.max - report.moved - report.duplicated,
    );
    let batch: M[];
    try {
      batch = await source.lease(wanted);
    } catch (error) {
      report.failure = describeFailure(error);
      return report;
    }
    if (!batch.length) return report;
    let outcome: { sent: M[]; failed: M[] };
    try {
      outcome = await source.resend(batch);
    } catch (error) {
      // The state of the send is unknown: keep every message (a duplicate is harmless, a loss is not).
      await source.release(batch).catch(() => undefined);
      report.returned += batch.length;
      report.failure = describeFailure(error);
      return report;
    }
    if (outcome.sent.length) {
      let undeleted: number;
      try {
        undeleted = await source.remove(outcome.sent);
      } catch (error) {
        report.duplicated += outcome.sent.length;
        report.failure = describeFailure(error);
        if (outcome.failed.length)
          await source.release(outcome.failed).catch(() => undefined);
        report.returned += outcome.failed.length;
        return report;
      }
      report.duplicated += undeleted;
      report.moved += outcome.sent.length - undeleted;
    }
    if (outcome.failed.length) {
      await source.release(outcome.failed).catch(() => undefined);
      report.returned += outcome.failed.length;
      report.failure = "The source queue refused some messages";
      return report;
    }
  }
  return report;
}

/** The report as lines for the terminal. */
export function formatReplay(report: ReplayReport): string {
  const lines = [report.description];
  if (!report.execute) {
    const found = report.found;
    if (found) {
      const qualifier = found.atLeast
        ? "at least "
        : found.exact
          ? ""
          : "about ";
      lines.push(
        `Dry run: ${qualifier}${found.count} dead-lettered message${found.count === 1 ? "" : "s"} would be moved${found.atLeast ? ` (counting stops at --max ${report.max})` : ""}.`,
      );
      if (found.note) lines.push(found.note);
    }
    if (report.failure) lines.push(`Could not count: ${report.failure}`);
    lines.push("Nothing was changed. Add --execute to move them.");
    return lines.join("\n");
  }
  lines.push(
    `Moved ${report.moved} message${report.moved === 1 ? "" : "s"} back to the source queue.`,
  );
  if (report.duplicated)
    lines.push(
      `${report.duplicated} message${report.duplicated === 1 ? " was" : "s were"} re-sent but could not be deleted from the dead-letter queue; the next run sends them again (consumers are idempotent).`,
    );
  if (report.returned)
    lines.push(
      `${report.returned} message${report.returned === 1 ? " was" : "s were"} left in the dead-letter queue.`,
    );
  if (report.failure) lines.push(`Stopped early: ${report.failure}.`);
  return lines.join("\n");
}
