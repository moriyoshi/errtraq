import {
  type ActiveStore,
  AlertEmitter,
  type AlertNotification,
  type AlertRule,
  type AlertTransition,
  bootstrapProject,
  ConsumerService,
  type Delivery,
  type EventId,
  type EventLevel,
  evaluateAlerts,
  type Issue,
  type IssueId,
  type KV,
  type Message,
  normalizeEvent,
  type Project,
  type ProjectId,
  type Queue,
  type QueueProducer,
  RecordHandler,
  type StoredEvent,
  type Timestamp,
  validateAlertRules,
} from "@moriyoshi/errtraq-core";
import { describe, expect, it, vi } from "vitest";
import { MemoryBlobStore, MemoryKV } from "./memory-other.js";
import { DeterministicIdGen, FakeClock } from "./shared.js";

const eventId = (n: number) => n.toString(16).padStart(32, "0") as EventId;
const PROJECT = "7" as ProjectId;
const ISSUE = "issue-1" as IssueId;

/** A producer that records what the evaluator publishes on `notifications`. */
function recorder(): {
  producer: QueueProducer;
  sent: Message[];
  failNext: () => void;
} {
  const sent: Message[] = [];
  let fail = 0;
  return {
    sent,
    failNext: () => {
      fail++;
    },
    producer: {
      send: async (topic, messages) => {
        if (topic !== "notifications")
          throw new Error(`Unexpected topic ${topic}`);
        if (fail > 0) {
          fail--;
          throw new Error("publish failed");
        }
        sent.push(...structuredClone(messages));
      },
    },
  };
}
const rule = (overrides: Partial<AlertRule> = {}): AlertRule => ({
  id: "r1",
  name: "Rule",
  enabled: true,
  trigger: "new-issue",
  filters: {},
  channels: ["ops"],
  throttleSec: 300,
  ...overrides,
});
const issue = (overrides: Partial<Issue> = {}, clock?: FakeClock): Issue => ({
  id: ISSUE,
  projectId: PROJECT,
  fingerprint: "fp",
  title: "Boom",
  culprit: "main",
  level: "error",
  type: "Error",
  metadata: {},
  status: "unresolved",
  firstSeen: (clock?.now() ?? "2024-01-01T00:00:00.000Z") as Timestamp,
  lastSeen: (clock?.now() ?? "2024-01-01T00:00:00.000Z") as Timestamp,
  count: 1,
  lastEventId: eventId(1),
  lastEventReceivedAt: "2024-01-01T00:00:00.000Z" as Timestamp,
  ...overrides,
});
const event = (
  n: number,
  overrides: Partial<StoredEvent> = {},
): StoredEvent => ({
  projectId: PROJECT,
  eventId: eventId(n),
  issueId: ISSUE,
  timestamp: "2024-01-01T00:00:00.000Z" as Timestamp,
  receivedAt: "2024-01-01T00:00:00.000Z" as Timestamp,
  level: "error" as EventLevel,
  tags: {},
  payload: {},
  ...overrides,
});
const transition = (
  n: number,
  flags: Partial<Extract<AlertTransition, { kind: "event" }>> = {},
  eventOverrides: Partial<StoredEvent> = {},
  issueOverrides: Partial<Issue> = {},
): AlertTransition => ({
  kind: "event",
  issue: issue(issueOverrides),
  event: event(n, eventOverrides),
  inserted: true,
  isNew: false,
  isRegression: false,
  ...flags,
});

/**
 * The evaluator against a KV: triggers, filters, the throttle marker, the frequency window with
 * its exactly-once crossing under concurrent increments, the redelivery and publish-failure rules.
 * `create` returns the KV and the clock that drives its TTLs; the same clock is the evaluator's.
 */
export function alertEvaluationContract(
  name: string,
  create: () => Promise<{ kv: KV; clock: FakeClock }>,
): void {
  describe(`${name} alert evaluation`, () => {
    const setup = async (rules: AlertRule[]) => {
      const { kv, clock } = await create();
      const out = recorder();
      const project: Pick<Project, "id" | "alertRules"> = {
        id: PROJECT,
        alertRules: validateAlertRules(rules),
      };
      const run = (t: AlertTransition) =>
        evaluateAlerts({
          project,
          transition: t,
          kv,
          clock,
          producer: out.producer,
        });
      return { kv, clock, out, run, project };
    };

    it("fires a new-issue rule once and publishes the delivery key and body", async () => {
      const c = await setup([rule()]);
      const fired = await c.run(transition(1, { isNew: true }));
      expect(fired).toEqual([
        {
          version: 1,
          ruleId: "r1",
          projectId: PROJECT,
          issueId: ISSUE,
          trigger: "new-issue",
          eventId: eventId(1),
          firedAt: c.clock.now(),
        },
      ]);
      expect(c.out.sent).toEqual([
        {
          key: `alert/r1/${ISSUE}/new-issue/${eventId(1)}`,
          body: fired[0],
        },
      ]);
      // A second observation of the same transition is throttled, not published again.
      expect(await c.run(transition(2, { isNew: true }))).toEqual([]);
      expect(c.out.sent).toHaveLength(1);
    });
    it("does nothing for an ordinary event, and fires a regression rule only on a regression", async () => {
      const c = await setup([rule({ trigger: "regression" })]);
      expect(await c.run(transition(1, { isNew: true }))).toEqual([]);
      expect(await c.run(transition(2))).toEqual([]);
      const fired = await c.run(transition(3, { isRegression: true }));
      expect(fired.map((item) => [item.ruleId, item.trigger])).toEqual([
        ["r1", "regression"],
      ]);
    });
    it("fires nothing and touches no KV for a redelivered event or a project without enabled rules", async () => {
      const c = await setup([rule(), rule({ id: "r2", enabled: false })]);
      const spies = [
        vi.spyOn(c.kv, "increment"),
        vi.spyOn(c.kv, "get"),
        vi.spyOn(c.kv, "put"),
      ];
      expect(
        await c.run(transition(1, { isNew: true, inserted: false })),
      ).toEqual([]);
      const none = await setup([rule({ enabled: false })]);
      const noneSpy = vi.spyOn(none.kv, "increment");
      expect(await none.run(transition(1, { isNew: true }))).toEqual([]);
      expect(await setup([]).then((x) => x.run(transition(1)))).toEqual([]);
      for (const spy of [...spies, noneSpy]) expect(spy).not.toHaveBeenCalled();
      expect(c.out.sent).toEqual([]);
      // The disabled rule never fires even when the enabled one does.
      expect(
        (await c.run(transition(2, { isNew: true }))).map((x) => x.ruleId),
      ).toEqual(["r1"]);
    });
    it("honours the throttle window per rule and per issue", async () => {
      const c = await setup([rule({ throttleSec: 120 })]);
      expect(await c.run(transition(1, { isNew: true }))).toHaveLength(1);
      c.clock.advance(119_000);
      expect(await c.run(transition(2, { isNew: true }))).toEqual([]);
      c.clock.advance(1_000);
      expect(await c.run(transition(3, { isNew: true }))).toHaveLength(1);
      // Another issue has its own marker.
      const other = transition(4, { isNew: true });
      if (other.kind === "event")
        other.issue = issue({ id: "issue-2" as IssueId });
      expect(await c.run(other)).toHaveLength(1);
    });
    it("applies level, environment, release, tag and issue-age filters, all of them", async () => {
      const filtered = rule({
        filters: {
          levels: ["fatal", "error"],
          environments: ["production"],
          releases: ["1.0.0"],
          tags: { region: "eu" },
          minIssueAgeSec: 3600,
        },
      });
      const c = await setup([filtered]);
      const old = { firstSeen: "2023-12-31T00:00:00.000Z" as Timestamp };
      const match = {
        environment: "production",
        release: "1.0.0",
        tags: { region: "eu", extra: "x" },
      };
      const misses: Partial<StoredEvent>[] = [
        { ...match, level: "warning" },
        { ...match, environment: "staging" },
        { ...match, environment: undefined },
        { ...match, release: "2.0.0" },
        { ...match, release: undefined },
        { ...match, tags: { region: "us" } },
        { ...match, tags: {} },
      ];
      let n = 1;
      for (const miss of misses)
        expect(
          await c.run(transition(n++, { isNew: true }, miss, old)),
        ).toEqual([]);
      // Too young an issue.
      expect(await c.run(transition(n++, { isNew: true }, match))).toEqual([]);
      // The rule did not take its marker while filtered, so the match fires.
      expect(
        await c.run(transition(n++, { isNew: true }, match, old)),
      ).toHaveLength(1);
    });
    it("crosses a frequency threshold exactly once per window under concurrent increments", async () => {
      const c = await setup([
        rule({
          trigger: "frequency",
          frequency: { events: 5, windowSec: 60 },
          throttleSec: 60,
        }),
      ]);
      const fired = (
        await Promise.all(
          Array.from({ length: 12 }, (_, i) => c.run(transition(i + 1))),
        )
      ).flat();
      expect(fired).toHaveLength(1);
      expect(c.out.sent).toHaveLength(1);
      // Below the threshold in the next window, nothing; at it, one more.
      c.clock.advance(60_000);
      for (let i = 0; i < 4; i++)
        expect(await c.run(transition(100 + i))).toEqual([]);
      expect(await c.run(transition(200))).toHaveLength(1);
    });
    it("counts only inserted events and only events that pass the filters toward a frequency rule", async () => {
      const c = await setup([
        rule({
          trigger: "frequency",
          frequency: { events: 2, windowSec: 60 },
          filters: { levels: ["fatal"] },
        }),
      ]);
      expect(await c.run(transition(1, {}, { level: "fatal" }))).toEqual([]);
      // A redelivery and a non-matching level are not counted.
      expect(
        await c.run(transition(1, { inserted: false }, { level: "fatal" })),
      ).toEqual([]);
      expect(await c.run(transition(2, {}, { level: "info" }))).toEqual([]);
      expect(await c.run(transition(3, {}, { level: "fatal" }))).toHaveLength(
        1,
      );
    });
    it("fires a resolved rule on a status change with the issue-level filters only", async () => {
      const c = await setup([
        rule({ trigger: "resolved", filters: { levels: ["error"] } }),
        rule({ id: "r2", trigger: "resolved", filters: { levels: ["fatal"] } }),
      ]);
      const resolved: AlertTransition = {
        kind: "resolved",
        issue: issue({ status: "resolved" }),
      };
      const fired = await c.run(resolved);
      expect(fired.map((item) => [item.ruleId, item.eventId])).toEqual([
        ["r1", undefined],
      ]);
      expect(c.out.sent[0]?.key).toBe(
        `alert/r1/${ISSUE}/resolved/${c.clock.now()}`,
      );
      // An event transition never fires a resolved rule.
      const other = await setup([rule({ trigger: "resolved" })]);
      expect(await other.run(transition(1, { isNew: true }))).toEqual([]);
    });
    it("releases the markers of a failed publish so the alert can fire again", async () => {
      const c = await setup([rule(), rule({ id: "r2" })]);
      c.out.failNext();
      await expect(c.run(transition(1, { isNew: true }))).rejects.toThrow(
        "publish failed",
      );
      expect(c.out.sent).toEqual([]);
      expect(await c.kv.get(`alert:sent:r1:${ISSUE}`)).toBeNull();
      expect(await c.kv.get(`alert:sent:r2:${ISSUE}`)).toBeNull();
      const fired = await c.run(transition(1, { isNew: true }));
      expect(fired.map((item) => item.ruleId)).toEqual(["r1", "r2"]);
      expect(c.out.sent).toHaveLength(2);
    });
    it("releases markers when the KV fails part way", async () => {
      const c = await setup([rule(), rule({ id: "r2" })]);
      const original = c.kv.increment.bind(c.kv);
      let calls = 0;
      vi.spyOn(c.kv, "increment").mockImplementation(async (key, by, o) => {
        if (++calls === 2) throw new Error("kv down");
        return original(key, by, o);
      });
      await expect(c.run(transition(1, { isNew: true }))).rejects.toThrow(
        "kv down",
      );
      expect(await c.kv.get(`alert:sent:r1:${ISSUE}`)).toBeNull();
      expect(c.out.sent).toEqual([]);
    });
  });
}

type Mode = "direct" | "grouped";
/** The evaluator behind the real consumer (direct) and record handler (grouped) over one store. */
export function alertPipelineSuite(
  name: string,
  createStore: () => Promise<ActiveStore>,
): void {
  describe.each(["direct", "grouped"] as const)(
    `${name} alerts through the pipeline (%s)`,
    (mode: Mode) => {
      const setup = async (rules: AlertRule[]) => {
        const store = await createStore();
        const clock = new FakeClock();
        const kv = new MemoryKV(clock);
        const blobs = new MemoryBlobStore();
        const logger = {
          debug: vi.fn(),
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
        };
        const ids = new DeterministicIdGen();
        const { project } = await bootstrapProject({
          store,
          kv,
          ids,
          orgSlug: "org",
          projectSlug: "a",
        });
        await store.projects.put({
          ...project,
          alertRules: validateAlertRules(rules),
        });
        const out = recorder();
        const records: Message[] = [];
        const queue = {
          capabilities: { maxBytes: 1 << 20 },
          producer: {
            send: async (topic: string, messages: Message[]) => {
              if (topic === "record")
                records.push(...structuredClone(messages));
              else await out.producer.send(topic, messages);
            },
          },
        } as unknown as Queue;
        const alerts: AlertEmitter = new AlertEmitter({
          kv,
          clock,
          producer: out.producer,
          projects: store.projects,
          logger,
        });
        // The grouped consumer never learns `isNew`: only the record handler gets the emitter.
        const consumer = new ConsumerService({
          ...(mode === "grouped" ? {} : { store, alerts }),
          blobs,
          kv,
          logger,
          recordMode: mode,
          queue,
        });
        const handler = new RecordHandler({
          store,
          blobs,
          kv,
          logger,
          ...(mode === "grouped" ? { alerts } : {}),
        });
        let seq = 0;
        const payloads = new Map<string, Uint8Array>();
        const claim = (events: { n: number; message: string }[]): Delivery => {
          const blobKey = `envelopes/${project.id}/${++seq}`;
          const text = `{}\n${events.map(({ n, message }) => `{"type":"event"}\n${JSON.stringify({ event_id: eventId(n), message })}\n`).join("")}`;
          payloads.set(blobKey, new TextEncoder().encode(text));
          return {
            id: `d${seq}`,
            topic: "ingest",
            attempt: 1,
            message: {
              key: eventId(events[0]?.n ?? 0),
              body: { projectId: project.id, blobKey, receivedAt: clock.now() },
            },
          };
        };
        const run = async (deliveries: Delivery[]) => {
          for (const delivery of deliveries) {
            const { blobKey } = delivery.message.body as { blobKey: string };
            const bytes = payloads.get(blobKey);
            if (bytes && !(await blobs.head(blobKey)))
              await blobs.put(blobKey, bytes, { size: bytes.length });
          }
          const ingest = await consumer.handle(deliveries);
          const queued = records.splice(0);
          if (queued.length)
            await handler.handle(
              queued.map((message) => ({
                id: `r${++seq}`,
                topic: "record",
                attempt: 1,
                message,
              })),
            );
          return ingest.map((r) => r.action);
        };
        const issueId = async (message: string) =>
          (
            await normalizeEvent(project.id, eventId(0), clock.now(), {
              message,
            })
          ).event.issueId;
        return {
          store,
          clock,
          kv,
          logger,
          out,
          project,
          claim,
          run,
          issueId,
        };
      };
      const bodies = (sent: Message[]) =>
        sent.map((m) => m.body as AlertNotification);

      it("fires a new-issue alert once, not for a later event of the issue, not for a redelivery", async () => {
        const c = await setup([rule()]);
        const first = c.claim([{ n: 1, message: "boom" }]);
        expect(await c.run([first])).toEqual(["ack"]);
        expect(bodies(c.out.sent)).toMatchObject([
          {
            ruleId: "r1",
            trigger: "new-issue",
            eventId: eventId(1),
            issueId: await c.issueId("boom"),
          },
        ]);
        // A redelivery of the same delivery: the event is stored, nothing fires.
        expect(await c.run([first])).toEqual(["ack"]);
        // Another event of the issue is not new.
        c.clock.advance(1000);
        expect(await c.run([c.claim([{ n: 2, message: "boom" }])])).toEqual([
          "ack",
        ]);
        expect(c.out.sent).toHaveLength(1);
        // A different issue is new again.
        expect(await c.run([c.claim([{ n: 3, message: "other" }])])).toEqual([
          "ack",
        ]);
        expect(c.out.sent).toHaveLength(2);
      });
      it("fires a regression alert when a resolved issue receives a later event", async () => {
        const c = await setup([rule({ id: "reg", trigger: "regression" })]);
        await c.run([c.claim([{ n: 1, message: "boom" }])]);
        expect(c.out.sent).toEqual([]);
        const id = await c.issueId("boom");
        await c.store.issues.update(c.project.id, id, {
          status: "resolved",
          resolvedAt: c.clock.now(),
        });
        c.clock.advance(1000);
        await c.run([c.claim([{ n: 2, message: "boom" }])]);
        expect(bodies(c.out.sent)).toMatchObject([
          { ruleId: "reg", trigger: "regression", eventId: eventId(2) },
        ]);
      });
      it("counts a frequency rule across the batch and fires at the threshold", async () => {
        const c = await setup([
          rule({
            id: "freq",
            trigger: "frequency",
            frequency: { events: 3, windowSec: 60 },
          }),
        ]);
        await c.run([
          c.claim([
            { n: 1, message: "boom" },
            { n: 2, message: "boom" },
          ]),
        ]);
        expect(c.out.sent).toEqual([]);
        await c.run([c.claim([{ n: 3, message: "boom" }])]);
        expect(bodies(c.out.sent)).toMatchObject([
          { ruleId: "freq", trigger: "frequency", eventId: eventId(3) },
        ]);
        await c.run([c.claim([{ n: 4, message: "boom" }])]);
        expect(c.out.sent).toHaveLength(1);
      });
      it("acknowledges the delivery and logs when the notification cannot be published", async () => {
        const c = await setup([rule()]);
        c.out.failNext();
        expect(await c.run([c.claim([{ n: 1, message: "boom" }])])).toEqual([
          "ack",
        ]);
        expect(c.out.sent).toEqual([]);
        expect(c.logger.error).toHaveBeenCalledWith("Alert evaluation failed", {
          projectId: c.project.id,
          error: "Error",
        });
        // The event is stored; the marker was released for the next transition.
        expect(
          await c.store.events.get(c.project.id, eventId(1)),
        ).not.toBeNull();
        expect(
          await c.kv.get(`alert:sent:r1:${await c.issueId("boom")}`),
        ).toBeNull();
      });
      it("does nothing for a project without rules, and reads the project once per invocation", async () => {
        const c = await setup([]);
        const read = vi.spyOn(c.store.projects, "get");
        await c.run([
          c.claim([
            { n: 1, message: "boom" },
            { n: 2, message: "other" },
          ]),
        ]);
        expect(c.out.sent).toEqual([]);
        expect(read).toHaveBeenCalledTimes(1);
      });
    },
  );
}
