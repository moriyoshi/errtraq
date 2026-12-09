import type { AlertEmitter } from "./alerts.js";
import { CONSUMER_MAX_MISSING_ATTEMPTS } from "./consumer-policy.js";
import type {
  EventId,
  ProjectId,
  ReducedSubjectKey,
  SubjectEntry,
  Timestamp,
} from "./domain.js";
import { isProjectId, isTimestamp } from "./domain.js";
import {
  InvalidEnvelopeError,
  parseEnvelope,
  parseEventPayload,
} from "./envelope.js";
import type { ErasureSuppression } from "./erasure.js";
import { NotFoundError } from "./errors.js";
import type { ClaimCheck } from "./ingest.js";
import { redactLogText } from "./log-redaction.js";
import { normalizeEvent, normalizeEventId } from "./normalize.js";
import type {
  ActiveStore,
  BatchHandler,
  BlobStore,
  KV,
  Logger,
  ProjectRepo,
  Queue,
  ReleaseRepo,
} from "./ports.js";
import { type RateRejectionConfig, RateRejector } from "./rate-rejection.js";
import { ownsOverflowBlob } from "./retention.js";
import type {
  ConsumerSubjectIndex,
  SubjectIndexer,
} from "./subject-storage.js";
import { type SymbolicationLimits, Symbolicator } from "./symbolication.js";

/** Narrow a project repository to the single read the grouped consumer is granted. */
export function projectReader(
  store: Pick<ActiveStore, "projects">,
): Pick<ProjectRepo, "get"> {
  return { get: (id) => store.projects.get(id) };
}
/** Narrow a release repository to the one read symbolication is granted (`release-read`). */
export function releaseReader(
  store: Pick<ActiveStore, "releases">,
): Pick<ReleaseRepo, "findBundleByDebugId"> {
  return {
    findBundleByDebugId: (projectId, debugId) =>
      store.releases.findBundleByDebugId(projectId, debugId),
  };
}
export interface ConsumerOptions {
  store?: ActiveStore;
  /**
   * Debug-ID lookup for JavaScript symbolication. The grouped consumer receives only this
   * (never the store); direct mode falls back to `store.releases`. Without either, frames stay
   * as sent.
   */
  releases?: Pick<ReleaseRepo, "findBundleByDebugId">;
  symbolicationLimits?: Partial<SymbolicationLimits>;
  /**
   * Read-only project lookup for per-project issue limits. The grouped consumer receives only
   * this (never the store); direct mode falls back to `store.projects`.
   */
  projects?: Pick<ProjectRepo, "get">;
  recordMode?: "direct" | "grouped";
  queue?: Queue;
  blobs: BlobStore;
  kv?: KV;
  logger: Logger;
  overflowBytes?: number;
  maxEnvelopeBytes?: number;
  /**
   * The erasure suppression list (M4j). An event of a suppressed subject received at or before
   * the request is dropped before rate limiting and before it is stored or published, in direct
   * and grouped mode alike.
   */
  suppression?: ErasureSuppression;
  /**
   * The subject index (M4k2). Every accepted event's reduced identity keys are appended before
   * the delivery is acknowledged (direct mode: after the commit, with the duplicate-repair path;
   * grouped mode: before the record is published, since the record handler commits later), the
   * `storage` mode of the indexer decides what identity data the stored event keeps, and a
   * suppressed delivery whose event already exists purges it (direct mode) and its entries.
   */
  subjects?: { indexer: SubjectIndexer; index: ConsumerSubjectIndex };
  shouldSuppress?: (
    event: import("./domain.js").StoredEvent,
  ) => boolean | Promise<boolean>;
  maxMissingAttempts?: number;
  rateRejection?: RateRejectionConfig;
  /**
   * Alert evaluation (M7a). Direct mode only: the consumer learns `isNew` and `isRegression`
   * from `recordEvent`; in grouped mode the record handler does. Needs the store.
   */
  alerts?: AlertEmitter;
}
async function readBounded(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > limit) {
        await reader.cancel();
        throw new InvalidEnvelopeError("Envelope too large");
      }
      chunks.push(next.value);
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
  return bytes;
}
function claimCheck(value: unknown): ClaimCheck | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.projectId !== "string" ||
    !isProjectId(row.projectId) ||
    typeof row.blobKey !== "string" ||
    !row.blobKey ||
    typeof row.receivedAt !== "string" ||
    !isTimestamp(row.receivedAt)
  )
    return null;
  return {
    projectId: row.projectId as ProjectId,
    blobKey: row.blobKey,
    receivedAt: row.receivedAt as Timestamp,
  };
}
interface PendingEvent {
  item: { payload: Uint8Array };
  eventId: EventId;
  normalized: Awaited<ReturnType<typeof normalizeEvent>>;
  /** The subject index entries of this event (empty without a subject index). */
  entries: SubjectEntry[];
  /** The subject keys, carried in the record message so the record handler can match them. */
  keys?: ReducedSubjectKey[];
}
/** Process each claim independently; only malformed data is acknowledged as poison. */
export class ConsumerService {
  private readonly overflowBytes: number;
  private readonly maxEnvelopeBytes: number;
  private readonly rejector?: RateRejector;
  private readonly symbolicator?: Symbolicator;
  constructor(private readonly options: ConsumerOptions) {
    if (options.recordMode === "grouped" ? !options.queue : !options.store)
      throw new Error("Missing consumer adapter for record mode");
    const rate = options.rateRejection;
    if (
      rate?.issueRateLimit ||
      (options.recordMode !== "grouped" && rate?.newIssueCap)
    ) {
      if (!options.kv) throw new Error("Rate rejection requires KV");
      this.rejector = new RateRejector({
        kv: options.kv,
        config: rate,
        logger: options.logger,
        projects: options.projects ?? options.store?.projects,
      });
    }
    const releases = options.releases ?? options.store?.releases;
    if (releases)
      this.symbolicator = new Symbolicator({
        releases,
        blobs: options.blobs,
        logger: options.logger,
        limits: options.symbolicationLimits,
      });
    if (options.alerts && (options.recordMode === "grouped" || !options.store))
      throw new Error("Alert evaluation in the consumer requires direct mode");
    this.overflowBytes = options.overflowBytes ?? 200000;
    this.maxEnvelopeBytes = options.maxEnvelopeBytes ?? 1024 * 1024;
    if (
      !Number.isSafeInteger(this.overflowBytes) ||
      this.overflowBytes < 0 ||
      !Number.isSafeInteger(this.maxEnvelopeBytes) ||
      this.maxEnvelopeBytes < 1
    )
      throw new RangeError("Invalid consumer limits");
  }
  private async admit(
    pending: PendingEvent[],
    rejector: RateRejector,
  ): Promise<PendingEvent[]> {
    if (pending.length === 0) return pending;
    const candidates = pending.map(({ normalized }) => normalized.occurrence);
    try {
      const allowed = await rejector.admitIssueEvents(candidates);
      if (
        rejector.newIssueCapEnabled &&
        this.options.recordMode !== "grouped"
      ) {
        const store = this.options.store;
        if (!store) throw new Error("Missing consumer store");
        const states = new Map<
          string,
          { exists: boolean; denied: Set<number> }
        >();
        const windowSec = this.options.rateRejection?.newIssueCap?.windowSec;
        if (!windowSec) throw new Error("Missing new-issue cap");
        for (let i = 0; i < pending.length; i++) {
          const candidate = candidates[i];
          if (!candidate || !allowed[i]) continue;
          const key = JSON.stringify([candidate.projectId, candidate.issueId]);
          let state = states.get(key);
          if (!state) {
            state = {
              exists: !!(await store.issues.get(
                candidate.projectId,
                candidate.issueId,
              )),
              denied: new Set<number>(),
            };
            states.set(key, state);
          }
          if (state.exists) continue;
          const bucket = Math.floor(
            Date.parse(candidate.receivedAt) / (windowSec * 1000),
          );
          if (!state.denied.has(bucket)) {
            const [accepted] = await rejector.admitNewIssues([candidate]);
            if (accepted) state.exists = true;
            else state.denied.add(bucket);
          }
          if (!state.exists) allowed[i] = false;
        }
      }
      await rejector.recordDropped(candidates.filter((_, i) => !allowed[i]));
      return pending.filter((_, i) => allowed[i]);
    } catch {
      // Do not expose provider exception text or names through the delivery log.
      throw new Error("Rate rejection failed");
    }
  }
  /**
   * A suppressed delivery whose event was already committed (before the erasure request): delete
   * it, its overflow payload and its index entries before the delivery is acknowledged. Only the
   * direct mode holds a store; in grouped mode the erasure worker finds the committed event
   * through the index entries appended before the record was published.
   */
  private async purgeSuppressed(
    event: import("./domain.js").StoredEvent,
    subjects?: ConsumerOptions["subjects"],
  ): Promise<void> {
    const store = this.options.store;
    if (!store || this.options.recordMode === "grouped") return;
    const existing = await store.events.get(event.projectId, event.eventId);
    if (!existing) return;
    if (existing.payloadBlobKey) {
      if (ownsOverflowBlob(existing.projectId, existing.payloadBlobKey))
        await this.options.blobs.delete(existing.payloadBlobKey);
      else
        this.options.logger.warn("Skipping unexpected overflow payload key", {
          eventId: existing.eventId,
        });
    }
    await store.events.deleteBatch(existing.projectId, [existing.eventId]);
    try {
      await store.issues.repairAfterErasure(
        existing.projectId,
        existing.issueId,
      );
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    await subjects?.index.remove(existing.projectId, [
      {
        projectId: existing.projectId,
        issueId: existing.issueId,
        eventId: existing.eventId,
        receivedAt: existing.receivedAt,
      },
    ]);
  }
  handle: BatchHandler = async (batch) => {
    const scope = this.rejector?.batch();
    try {
      return await this.handleBatch(batch, scope?.rejector, scope?.hasFailures);
    } finally {
      scope?.flush();
    }
  };
  private async handleBatch(
    batch: Parameters<BatchHandler>[0],
    rejector?: RateRejector,
    hasKvFailures?: () => boolean,
  ) {
    const results: Awaited<ReturnType<BatchHandler>> = [];
    const alertSession = this.options.alerts?.session();
    // One project lookup per distinct project per batch (direct mode commits here).
    const liveProjects = new Map<string, boolean>();
    const store = this.options.store;
    const projectIsLive = async (projectId: ProjectId): Promise<boolean> => {
      let live = liveProjects.get(projectId);
      if (live === undefined) {
        live = !!(await store?.projects.get(projectId));
        liveProjects.set(projectId, live);
      }
      return live;
    };
    // Parsed source maps are cached for this invocation only.
    const symbolication = this.symbolicator?.session();
    const prepared: {
      resultIndex: number;
      deliveryId: string;
      pending: PendingEvent[];
      finish: (events: PendingEvent[]) => Promise<void>;
    }[] = [];
    for (const delivery of batch) {
      if (delivery.topic !== "ingest") {
        this.options.logger.warn("Unexpected queue topic", {
          topic: delivery.topic,
        });
        results.push({ deliveryId: delivery.id, action: "retry" });
        continue;
      }
      const claim = claimCheck(delivery.message.body);
      if (!claim || !normalizeEventId(delivery.message.key)) {
        this.options.logger.error("Invalid ingest claim", {
          deliveryId: delivery.id,
        });
        results.push({ deliveryId: delivery.id, action: "ack" });
        continue;
      }
      try {
        // The commit point of direct mode: an event for a project that is deleted, being deleted
        // or unknown is acknowledged and dropped with its staged envelope, before anything is
        // symbolicated, indexed or written (project deletion plan 8.2). The grouped consumer
        // commits nothing; the record handler checks there.
        if (
          this.options.recordMode !== "grouped" &&
          store &&
          !(await projectIsLive(claim.projectId))
        ) {
          this.options.logger.info("Dropped an event of a deleted project", {
            projectId: claim.projectId,
            deliveryId: delivery.id,
          });
          await this.options.blobs.delete(claim.blobKey);
          results.push({ deliveryId: delivery.id, action: "ack" });
          continue;
        }
        const body = await this.options.blobs.get(claim.blobKey);
        if (!body) {
          if (
            typeof delivery.message.body === "object" &&
            delivery.message.body !== null &&
            "recovered" in delivery.message.body &&
            delivery.message.body.recovered === true
          ) {
            results.push({ deliveryId: delivery.id, action: "ack" });
            continue;
          }
          if (
            delivery.attempt >=
            (this.options.maxMissingAttempts ?? CONSUMER_MAX_MISSING_ATTEMPTS)
          ) {
            this.options.logger.error("Staged envelope is missing", {
              deliveryId: delivery.id,
              attempt: delivery.attempt,
            });
            results.push({ deliveryId: delivery.id, action: "ack" });
          } else results.push({ deliveryId: delivery.id, action: "retry" });
          continue;
        }
        const envelope = parseEnvelope(
          await readBounded(body, this.maxEnvelopeBytes + 256),
        );
        let dropped = 0;
        let eventIndex = 0;
        const pending: PendingEvent[] = [];
        const subjects = this.options.subjects;
        const appendEntries = async (entries: SubjectEntry[]) => {
          if (subjects && entries.length)
            await subjects.index.append(entries, [delivery.id]);
        };
        const processEvents = async (events: PendingEvent[]) => {
          // Grouped mode commits in the record handler, after this delivery is acknowledged, so
          // the entries must already exist when the record is published.
          if (this.options.recordMode === "grouped")
            await appendEntries(events.flatMap((event) => event.entries));
          for (const { item, eventId, normalized, keys } of events) {
            let overflowKey: string | undefined;
            if (item.payload.byteLength > this.overflowBytes) {
              overflowKey = `payloads/${claim.projectId}/${eventId}`;
              if (this.options.recordMode === "grouped") {
                const digest = Array.from(
                  new Uint8Array(
                    await crypto.subtle.digest(
                      "SHA-256",
                      new Uint8Array(item.payload),
                    ),
                  ),
                  (b) => b.toString(16).padStart(2, "0"),
                ).join("");
                overflowKey += `/${digest}`;
              }
              await this.options.blobs.put(overflowKey, item.payload, {
                size: item.payload.length,
                contentType: "application/json",
              });
              normalized.event.payload = {};
              normalized.event.payloadBlobKey = overflowKey;
            }
            if (this.options.recordMode === "grouped") {
              const queue = this.options.queue;
              if (!queue) throw new Error("Missing record queue");
              const record: unknown = JSON.parse(
                JSON.stringify({
                  version: 1,
                  occurrence: normalized.occurrence,
                  event: normalized.event,
                  ...(keys ? { subjectKeys: keys } : {}),
                }),
              );
              let message = {
                key: eventId,
                groupKey: normalized.event.issueId,
                body: record as unknown,
              };
              const encode = (value: unknown) =>
                new TextEncoder().encode(
                  JSON.stringify(value)
                    .replaceAll("\ufffe", "\\ufffe")
                    .replaceAll("\uffff", "\\uffff"),
                );
              if (
                encode({ topic: "record", message }).length >
                queue.capabilities.maxBytes
              ) {
                const bytes = encode(record);
                if (bytes.length > 8 * 1024 * 1024)
                  throw new Error("Normalized record exceeds limit");
                // Each publication owns a fresh key. A cleanup of an older attempt must
                // never remove an object that a later publication has reused.
                const blobKey = `payloads/records/${claim.projectId}/${eventId}/${Date.now()}-${crypto.randomUUID()}`;
                await this.options.blobs.put(blobKey, bytes, {
                  size: bytes.length,
                  contentType: "application/json",
                });
                message = {
                  key: eventId,
                  groupKey: normalized.event.issueId,
                  body: { version: 1, blobKey },
                };
              }
              await queue.producer.send("record", [message]);
            } else {
              const store = this.options.store;
              if (!store) throw new Error("Missing consumer store");
              const result = await store.recordEvent(
                normalized.occurrence,
                normalized.event,
              );
              await alertSession?.observe(normalized.event, result);
            }
          }
          // Direct mode: the event is committed, now index it. A crash before this append is
          // repaired by the redelivery, which finds the committed duplicate and indexes it.
          if (this.options.recordMode !== "grouped")
            await appendEntries(events.flatMap((event) => event.entries));
        };
        for (const item of envelope.items) {
          if (item.headers.type !== "event") {
            dropped++;
            continue;
          }
          const payload = parseEventPayload(item.payload);
          const fallbackBytes = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(`${delivery.message.key}:${eventIndex}`),
          );
          const fallback = Array.from(
            new Uint8Array(fallbackBytes).slice(0, 16),
            (x) => x.toString(16).padStart(2, "0"),
          ).join("") as EventId;
          const eventId =
            normalizeEventId(payload.event_id) ??
            (eventIndex === 0
              ? (normalizeEventId(envelope.headers.event_id) ??
                normalizeEventId(delivery.message.key))
              : null) ??
            fallback;
          eventIndex++;
          let normalized = await normalizeEvent(
            claim.projectId,
            eventId as EventId,
            claim.receivedAt,
            payload,
          );
          // Suppression and the direct-mode duplicate check come before symbolication so a
          // redelivered or suppressed event never pays for bundle loads. Neither depends on the
          // frames: suppression looks at identity fields and the duplicate check at the event ID.
          // A suppression lookup failure rejects the delivery (it is retried), never drops it open.
          // The raw identity values give the subject keys before any storage mode strips them.
          const keys = subjects
            ? await subjects.indexer.keysOf(normalized.event)
            : undefined;
          if (await this.options.suppression?.matches(normalized.event, keys)) {
            await this.purgeSuppressed(normalized.event, subjects);
            continue;
          }
          if (await this.options.shouldSuppress?.(normalized.event)) continue;
          if (this.options.recordMode !== "grouped") {
            const existing = await this.options.store?.events.get(
              claim.projectId,
              eventId,
            );
            if (existing) {
              // A committed duplicate: index what is persisted, in case the first attempt
              // crashed between the commit and the append.
              if (subjects)
                await appendEntries(
                  subjects.indexer.entries(
                    existing,
                    await subjects.indexer.keysOfStored(existing, keys ?? []),
                  ),
                );
              continue;
            }
          }
          // Symbolicate before grouping so fingerprints use the original in-app frames. The
          // payload that overflows to the blob store must carry the rewritten frames too. A
          // transient failure rejects the delivery (it is retried) rather than falling back to
          // raw frames, so every attempt of one delivery groups the event the same way.
          let eventItem = item;
          if (symbolication) {
            const report = await symbolication.symbolicate(
              claim.projectId,
              payload,
            );
            if (report.mapped || report.errors) {
              eventItem = {
                ...item,
                payload: new TextEncoder().encode(JSON.stringify(payload)),
              };
              normalized = await normalizeEvent(
                claim.projectId,
                eventId as EventId,
                claim.receivedAt,
                payload,
              );
            }
          }
          if (subjects) {
            // Persist only what the storage mode keeps; the keys were taken from the raw values.
            subjects.indexer.applyStorage(normalized.event, keys ?? []);
          }
          const event: PendingEvent = {
            item: eventItem,
            eventId,
            normalized,
            keys,
            entries: subjects
              ? subjects.indexer.entries(normalized.event, keys ?? [])
              : [],
          };
          if (this.rejector) pending.push(event);
          else await processEvents([event]);
        }
        if (this.rejector) {
          const resultIndex = results.length;
          results.push({ deliveryId: delivery.id, action: "retry" });
          prepared.push({
            resultIndex,
            deliveryId: delivery.id,
            pending,
            finish: async (events) => {
              await processEvents(events);
              if (dropped)
                this.options.logger.info("Dropped unsupported envelope items", {
                  count: dropped,
                });
              await this.options.blobs.delete(claim.blobKey);
            },
          });
        } else {
          if (dropped)
            this.options.logger.info("Dropped unsupported envelope items", {
              count: dropped,
            });
          await this.options.blobs.delete(claim.blobKey);
          results.push({ deliveryId: delivery.id, action: "ack" });
        }
      } catch (error) {
        if (error instanceof InvalidEnvelopeError) {
          this.options.logger.error("Dropping invalid envelope", {
            deliveryId: delivery.id,
            error: redactLogText(error.message),
          });
          try {
            await this.options.blobs.delete(claim.blobKey);
            results.push({ deliveryId: delivery.id, action: "ack" });
          } catch {
            results.push({ deliveryId: delivery.id, action: "retry" });
          }
        } else {
          this.options.logger.error("Ingest delivery failed", {
            deliveryId: delivery.id,
            error: redactLogText(String(error)),
          });
          results.push({ deliveryId: delivery.id, action: "retry" });
        }
      }
    }
    if (rejector && prepared.length) {
      let accepted: Set<PendingEvent>;
      try {
        accepted = new Set(
          await this.admit(
            prepared.flatMap((item) => item.pending),
            rejector,
          ),
        );
      } catch {
        if (!hasKvFailures?.())
          this.options.logger.error("Rate rejection failed", {
            deliveries: prepared.length,
          });
        return results;
      }
      for (const item of prepared) {
        try {
          await item.finish(
            item.pending.filter((event) => accepted.has(event)),
          );
          results[item.resultIndex] = {
            deliveryId: item.deliveryId,
            action: "ack",
          };
        } catch (error) {
          this.options.logger.error("Ingest delivery failed", {
            deliveryId: item.deliveryId,
            error: redactLogText(String(error)),
          });
        }
      }
    }
    return results;
  }
}
