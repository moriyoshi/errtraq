import type { AlertEmitter } from "./alerts.js";
import { errorFields } from "./deployed-bootstrap.js";
import {
  isProjectId,
  isTimestamp,
  type ProjectId,
  type ReducedSubjectKey,
} from "./domain.js";
import type { ErasureSuppression } from "./erasure.js";
import { RecordGroupTooLarge } from "./errors.js";
import type {
  ActiveStore,
  BatchHandler,
  BlobStore,
  Delivery,
  KV,
  Logger,
  RecordInput,
} from "./ports.js";
import { type RateRejectionConfig, RateRejector } from "./rate-rejection.js";
import { ownsOverflowBlob } from "./retention.js";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
/** An occurrence's first-event field: absent (an older producer), null or a string. */
const optionalText = (value: unknown): boolean =>
  value === undefined || value === null || typeof value === "string";
const FIELDS = ["userId", "email", "username", "ipAddress"];
/** The optional `subjectKeys` of a record message: reduced keys the consumer derived. */
function subjectKeys(value: unknown): ReducedSubjectKey[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new PoisonRecord();
  return value.map((item) => {
    const key = object(item);
    if (
      !key ||
      typeof key.field !== "string" ||
      !FIELDS.includes(key.field) ||
      typeof key.version !== "string" ||
      typeof key.digest !== "string"
    )
      throw new PoisonRecord();
    return {
      field: key.field,
      version: key.version,
      digest: key.digest,
    } as ReducedSubjectKey;
  });
}
class PoisonRecord extends Error {}
/** The claim check expired or was never written; no retry can recover it. */
class MissingClaim extends PoisonRecord {}

/** Consume normalized records in issue order. Delivery remains at-least-once. */
export class RecordHandler {
  private readonly rejector?: RateRejector;
  constructor(
    private readonly options: {
      store: ActiveStore;
      blobs: BlobStore;
      logger: Logger;
      kv?: KV;
      rateRejection?: RateRejectionConfig;
      /**
       * The erasure suppression list. The consumer checks it before publishing a record, but an
       * erasure can arrive while the record waits in the queue, so the handler checks again
       * before any rate check or store write.
       */
      suppression?: ErasureSuppression;
      /**
       * Alert evaluation (M7a): after a group commits, each result's transition is evaluated
       * against the project's rules and the fired alerts are published on `notifications`.
       * Evaluation failures are logged, never fail the batch.
       */
      alerts?: AlertEmitter;
    },
  ) {
    if (!options.store.capabilities.recordEvents)
      throw new Error("Store does not support grouped recording");
    if (options.rateRejection?.newIssueCap) {
      if (!options.kv) throw new Error("New-issue cap requires KV");
      this.rejector = new RateRejector({
        kv: options.kv,
        config: options.rateRejection,
        logger: options.logger,
        projects: options.store.projects,
      });
    }
  }
  /** The subject keys the consumer put in each decoded record. */
  private readonly keys = new WeakMap<
    RecordInput,
    ReducedSubjectKey[] | undefined
  >();
  /** The claim blob (`payloads/records/...`) a decoded record was read from, if any. */
  private readonly claims = new WeakMap<RecordInput, string>();
  private async decode(delivery: Delivery): Promise<RecordInput> {
    let value = object(delivery.message.body);
    let claimKey: string | undefined;
    if (value?.version !== 1) throw new PoisonRecord();
    if (typeof value.blobKey === "string") {
      claimKey = value.blobKey;
      if (!value.blobKey.startsWith("payloads/records/"))
        throw new PoisonRecord();
      const stream = await this.options.blobs.get(value.blobKey);
      // A claim past its bucket lifecycle expiry (redrive after the horizon) is poison: the
      // queue redrives it to the DLQ at maxReceiveCount instead of it being treated as transient.
      if (!stream) throw new MissingClaim();
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > 8 * 1024 * 1024) {
            await reader.cancel();
            throw new PoisonRecord();
          }
          chunks.push(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      try {
        value = object(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        );
      } catch {
        throw new PoisonRecord();
      }
    }
    const occurrence = object(value?.occurrence),
      event = object(value?.event);
    if (
      value?.version !== 1 ||
      !occurrence ||
      !event ||
      typeof occurrence.projectId !== "string" ||
      !isProjectId(occurrence.projectId) ||
      typeof occurrence.issueId !== "string" ||
      !occurrence.issueId ||
      occurrence.issueId !== delivery.message.groupKey ||
      typeof occurrence.eventId !== "string" ||
      occurrence.eventId !== delivery.message.key ||
      typeof occurrence.fingerprint !== "string" ||
      !occurrence.fingerprint ||
      typeof occurrence.receivedAt !== "string" ||
      !isTimestamp(occurrence.receivedAt) ||
      typeof occurrence.timestamp !== "string" ||
      !isTimestamp(occurrence.timestamp) ||
      typeof occurrence.title !== "string" ||
      typeof occurrence.culprit !== "string" ||
      typeof occurrence.type !== "string" ||
      !object(occurrence.metadata) ||
      !optionalText(occurrence.platform) ||
      !optionalText(occurrence.logger) ||
      !["fatal", "error", "warning", "info", "debug"].includes(
        String(occurrence.level),
      ) ||
      event.projectId !== occurrence.projectId ||
      event.issueId !== occurrence.issueId ||
      event.eventId !== occurrence.eventId ||
      event.receivedAt !== occurrence.receivedAt ||
      typeof event.timestamp !== "string" ||
      !isTimestamp(event.timestamp) ||
      !["fatal", "error", "warning", "info", "debug"].includes(
        String(event.level),
      ) ||
      !object(event.tags) ||
      !object(event.payload)
    )
      throw new PoisonRecord();
    const input = { occurrence, event } as unknown as RecordInput;
    this.keys.set(input, subjectKeys(value?.subjectKeys));
    if (claimKey) this.claims.set(input, claimKey);
    return input;
  }
  handle: BatchHandler = async (batch) => {
    const scope = this.rejector?.batch();
    try {
      return await this.handleBatch(
        batch,
        scope?.rejector,
        this.options.alerts?.session(),
      );
    } finally {
      scope?.flush();
    }
  };
  private async handleBatch(
    batch: Parameters<BatchHandler>[0],
    rejector?: RateRejector,
    alerts?: ReturnType<AlertEmitter["session"]>,
  ) {
    // One project lookup per distinct project per batch: the commit point of grouped mode.
    const liveProjects = new Map<string, boolean>();
    const projectIsLive = async (projectId: string): Promise<boolean> => {
      let live = liveProjects.get(projectId);
      if (live === undefined) {
        live = !!(await this.options.store.projects.get(
          projectId as ProjectId,
        ));
        liveProjects.set(projectId, live);
      }
      return live;
    };
    const groups = new Map<string, Delivery[]>();
    for (const delivery of batch) {
      const key = delivery.message.groupKey ?? `invalid:${delivery.id}`;
      const group = groups.get(key) ?? [];
      group.push(delivery);
      groups.set(key, group);
    }
    const actions = new Map<string, "ack" | "retry">();
    for (const group of groups.values()) {
      let index = 0;
      let issueExists: boolean | undefined;
      let groupIdentity:
        | Pick<
            RecordInput["occurrence"],
            "projectId" | "issueId" | "fingerprint"
          >
        | undefined;
      const deniedWindows = new Set<number>();
      while (index < group.length) {
        const prefix: RecordInput[] = [];
        const items: Delivery[] = [];
        let failed: Delivery | undefined;
        let bytes = 0;
        while (index < group.length && prefix.length < 10) {
          const item = group[index];
          if (!item) break;
          try {
            if (item.topic !== "record" || !item.message.groupKey)
              throw new PoisonRecord();
            const value = await this.decode(item);
            if (
              await this.options.suppression?.matches(
                value.event,
                this.keys.get(value),
              )
            ) {
              // Dropped without a trace: the subject asked for erasure after this was queued.
              actions.set(item.id, "ack");
              index++;
              continue;
            }
            if (!(await projectIsLive(value.occurrence.projectId))) {
              // Deleted, being deleted or unknown: acknowledged and dropped with its claim and
              // overflow blobs, before any rate check or write (project deletion plan 8.2).
              this.options.logger.info(
                "Dropped a record of a deleted project",
                {
                  projectId: value.occurrence.projectId,
                  deliveryId: item.id,
                },
              );
              const claim = this.claims.get(value);
              if (claim) await this.options.blobs.delete(claim);
              const overflow = value.event.payloadBlobKey;
              if (
                overflow &&
                ownsOverflowBlob(value.occurrence.projectId, overflow)
              )
                await this.options.blobs.delete(overflow);
              actions.set(item.id, "ack");
              index++;
              continue;
            }
            const size = new TextEncoder().encode(JSON.stringify(value)).length;
            if (size > 3 * 1024 * 1024) throw new PoisonRecord();
            if (prefix.length && bytes + size > 3 * 1024 * 1024) break;
            bytes += size;
            prefix.push(value);
            items.push(item);
            index++;
          } catch (error) {
            failed = item;
            if (error instanceof MissingClaim)
              this.options.logger.error("Record claim blob is missing", {
                deliveryId: item.id,
                attempt: item.attempt,
              });
            else if (error instanceof PoisonRecord && item.attempt === 1)
              this.options.logger.error("Invalid record delivery", {
                deliveryId: item.id,
              });
            break;
          }
        }
        if (prefix.length) {
          try {
            let admitted = prefix;
            const cap = this.options.rateRejection?.newIssueCap;
            const first = prefix[0];
            if (rejector && cap && first) {
              groupIdentity ??= first.occurrence;
              if (
                prefix.some(
                  ({ occurrence }) =>
                    occurrence.projectId !== groupIdentity?.projectId ||
                    occurrence.issueId !== groupIdentity?.issueId ||
                    occurrence.fingerprint !== groupIdentity?.fingerprint,
                )
              )
                throw new Error("Record group identity mismatch");
              if (!issueExists)
                issueExists = !!(await this.options.store.issues.get(
                  first.occurrence.projectId,
                  first.occurrence.issueId,
                ));
              if (!issueExists) {
                const rejected: RecordInput[] = [];
                admitted = [];
                for (const input of prefix) {
                  const occurrence = input.occurrence;
                  const bucket = Math.floor(
                    Date.parse(occurrence.receivedAt) / (cap.windowSec * 1000),
                  );
                  if (!issueExists && !deniedWindows.has(bucket)) {
                    const [allowed] = await rejector.admitNewIssues([
                      occurrence,
                    ]);
                    if (allowed) issueExists = true;
                    else deniedWindows.add(bucket);
                  }
                  if (issueExists) admitted.push(input);
                  else rejected.push(input);
                }
                await rejector.recordDropped(
                  rejected.map((item) => item.occurrence),
                );
              }
            }
            const record = async (
              part: readonly RecordInput[],
            ): Promise<void> => {
              try {
                const results = await this.options.store.recordEvents(part);
                for (const [i, result] of results.entries()) {
                  const input = part[i];
                  if (input) await alerts?.observe(input.event, result);
                }
              } catch (error) {
                if (!(error instanceof RecordGroupTooLarge)) throw error;
                if (part.length === 1) {
                  const item = items[prefix.indexOf(part[0] as RecordInput)];
                  if (item?.attempt === 1)
                    this.options.logger.error(
                      "Record exceeds store transaction budget",
                      { deliveryId: item.id },
                    );
                  throw error;
                }
                // Split where the store measured the first request to fit; otherwise halve.
                const hint = error.fitCount;
                const middle =
                  hint !== undefined &&
                  Number.isInteger(hint) &&
                  hint >= 1 &&
                  hint < part.length
                    ? hint
                    : Math.floor(part.length / 2);
                await record(part.slice(0, middle));
                await record(part.slice(middle));
              }
            };
            if (admitted.length) await record(admitted);
            // Alerts are evaluated inline after each commit (`AlertEmitter`); a crash between the
            // commit and the publish loses that alert (ARCHITECTURE.md, Alerts).
            // TODO(M8): the durable notification outbox that closes that window.
            for (const item of items) actions.set(item.id, "ack");
          } catch (error) {
            // Class name and code only (never the message: it can carry connection details).
            this.options.logger.warn("Record write failed; retrying", {
              deliveries: items.length,
              ...errorFields(error),
            });
            for (const item of items) actions.set(item.id, "retry");
            for (const item of group.slice(index))
              actions.set(item.id, "retry");
            break;
          }
        }
        if (failed) {
          for (const item of group.slice(index)) actions.set(item.id, "retry");
          break;
        }
      }
    }
    return batch.map((item) => ({
      deliveryId: item.id,
      action: actions.get(item.id) ?? "retry",
    }));
  }
}
