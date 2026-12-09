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
  NotifierService,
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
import { inMemoryReceiver } from "./alert-channels.js";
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
    it("does not fire or count frequency and regression rules for an ignored issue", async () => {
      const c = await setup([
        rule({ id: "reg", trigger: "regression" }),
        rule({
          id: "freq",
          trigger: "frequency",
          frequency: { events: 1, windowSec: 60 },
        }),
        rule({ id: "new" }),
      ]);
      const ignored = { status: "ignored" as const };
      expect(
        await c.run(transition(1, { isRegression: true }, {}, ignored)),
      ).toEqual([]);
      expect(await c.kv.get(`alert:sent:reg:${ISSUE}`)).toBeNull();
      expect(await c.kv.get(`alert:sent:freq:${ISSUE}`)).toBeNull();
      // No frequency count was taken (a count of 2 would never equal the threshold of 1 below).
      // The other triggers are unaffected, and the same transition on an unresolved issue fires.
      const fired = await c.run(
        transition(2, { isNew: true, isRegression: true }, {}, ignored),
      );
      expect(fired.map((item) => item.ruleId)).toEqual(["new"]);
      c.clock.advance(1000);
      const open = await c.run(transition(3, { isRegression: true }));
      expect(open.map((item) => item.ruleId).sort()).toEqual(["freq", "reg"]);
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
        // The notifier role over the same store, with a scripted receiver behind its `fetch`.
        const receiver = inMemoryReceiver();
        const SECRETS: Record<string, string> = {
          OPS_URL: "https://hooks.example.test/ops-secret-path",
          OPS_SIGN: "signing-secret-value",
          CHAT_URL: "https://hooks.example.test/chat-secret-path",
        };
        const secretReads: string[] = [];
        const notifier = new NotifierService({
          store,
          // The notifier's grant is KV `write` only; reading back goes through the test's `kv`.
          kv: { put: (key, value, options) => kv.put(key, value, options) },
          secrets: {
            read: async (identifier) => {
              secretReads.push(identifier);
              const value = SECRETS[identifier];
              if (value === undefined) throw new Error("missing secret");
              return value;
            },
          },
          channels: {
            ops: {
              type: "webhook",
              urlRef: "OPS_URL",
              signingSecretRef: "OPS_SIGN",
            },
            chat: { type: "slack", urlRef: "CHAT_URL" },
          },
          logger,
          sender: { ...receiver.options, maxRetryDelaySec: 900 },
        });
        const notify = (messages: Message[], attempt = 1) =>
          notifier.handle(
            messages.map((message, index) => ({
              id: `n${index}`,
              topic: "notifications",
              attempt,
              message: structuredClone(message),
            })),
          );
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
          receiver: receiver.receiver,
          notify,
          secretReads,
          SECRETS,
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
      it("delivers the new-issue alert through the notifier as a signed webhook", async () => {
        const c = await setup([rule()]);
        await c.run([c.claim([{ n: 1, message: "boom" }])]);
        expect(await c.notify(c.out.sent)).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
        expect(c.receiver.requests).toHaveLength(1);
        const [request] = c.receiver.requests;
        const key = c.out.sent[0]?.key;
        expect(request?.headers["x-errtraq-delivery"]).toBe(key);
        expect(request?.headers["sentry-hook-signature"]).toMatch(
          /^[0-9a-f]{64}$/,
        );
        expect(JSON.parse(request?.body ?? "")).toMatchObject({
          action: "triggered",
          data: {
            event: {
              event_id: eventId(1),
              issue_id: await c.issueId("boom"),
              title: "boom",
            },
            triggered_rule: "Rule",
          },
        });
        // No URL, path or secret reaches a log line.
        const logged = JSON.stringify(
          Object.values(c.logger).flatMap((fn) => fn.mock.calls),
        );
        for (const secret of Object.values(c.SECRETS))
          expect(logged).not.toContain(secret);
        expect(logged).not.toContain("secret-path");
        expect(c.logger.info).toHaveBeenCalledWith("Alert delivered", {
          ruleId: "r1",
          projectId: c.project.id,
          channel: "ops",
          httpStatus: 200,
        });
      });
      it("records the last-fired time after a 2xx, with a TTL, and not after a failure", async () => {
        const c = await setup([rule({ channels: ["ops", "chat"] })]);
        await c.run([c.claim([{ n: 1, message: "boom" }])]);
        const firedAtTime = (
          (c.out.sent[0] as Message).body as AlertNotification
        ).firedAt;
        const put = vi.spyOn(c.kv, "put");
        // A 5xx and a permanent 4xx record nothing.
        c.receiver.respond(() => ({ status: 503 }));
        await c.notify(c.out.sent);
        c.receiver.respond(() => ({ status: 404 }));
        await c.notify(c.out.sent);
        expect(await c.kv.get("alert:last:r1")).toBeNull();
        expect(put).not.toHaveBeenCalled();
        // One channel accepting is enough, even when the other one asks for a retry.
        c.receiver.respond((request) =>
          request.path.includes("chat") ? { status: 500 } : { status: 200 },
        );
        expect(await c.notify(c.out.sent)).toEqual([
          { deliveryId: "n0", action: "retry" },
        ]);
        expect(await c.kv.get("alert:last:r1")).toBe(firedAtTime);
        expect(put).toHaveBeenCalledWith("alert:last:r1", firedAtTime, {
          ttlSec: 90 * 86_400,
        });
      });
      it("acknowledges and logs when the last-fired time cannot be recorded", async () => {
        const c = await setup([rule()]);
        await c.run([c.claim([{ n: 1, message: "boom" }])]);
        vi.spyOn(c.kv, "put").mockRejectedValue(new Error("kv down"));
        expect(await c.notify(c.out.sent)).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
        expect(c.receiver.requests).toHaveLength(1);
        expect(c.logger.warn).toHaveBeenCalledWith(
          "Alert last-fired time could not be recorded",
          { ruleId: "r1", projectId: c.project.id, error: "Error" },
        );
      });
      it("delivers a regression alert and a resolved alert end to end", async () => {
        const c = await setup([
          rule({ id: "reg", trigger: "regression" }),
          rule({ id: "res", trigger: "resolved" }),
        ]);
        await c.run([c.claim([{ n: 1, message: "boom" }])]);
        const id = await c.issueId("boom");
        await c.store.issues.update(c.project.id, id, {
          status: "resolved",
          resolvedAt: c.clock.now(),
        });
        c.clock.advance(1000);
        await c.run([c.claim([{ n: 2, message: "boom" }])]);
        await c.notify(c.out.sent);
        const body = JSON.parse(c.receiver.requests[0]?.body ?? "");
        expect(body.errtraq.trigger).toBe("regression");
        expect(body.data.event.event_id).toBe(eventId(2));
      });
      it("acknowledges and sends nothing when the rule was deleted or disabled, or the issue is gone", async () => {
        const c = await setup([rule()]);
        await c.run([c.claim([{ n: 1, message: "boom" }])]);
        const message = c.out.sent[0] as Message;
        const stored = (await c.store.projects.get(c.project.id)) as Project;
        const rules = stored.alertRules ?? [];
        // Disabled since.
        await c.store.projects.put({
          ...stored,
          alertRules: rules.map((item) => ({ ...item, enabled: false })),
        });
        expect(await c.notify([message])).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
        // Deleted since.
        await c.store.projects.put({ ...stored, alertRules: [] });
        expect(await c.notify([message])).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
        // The project is gone, or the issue never existed.
        await c.store.projects.put(stored);
        const phantom = {
          ...message,
          body: { ...(message.body as object), issueId: "gone" },
        };
        expect(await c.notify([phantom])).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
        expect(c.receiver.requests).toEqual([]);
        expect(c.logger.debug).toHaveBeenCalledWith(
          "Skipped a notification: rule deleted or disabled",
          { ruleId: "r1", projectId: c.project.id },
        );
      });
      it("skips a channel the stack no longer defines and still delivers to the others", async () => {
        const c = await setup([rule({ channels: ["gone", "ops"] })]);
        await c.run([c.claim([{ n: 1, message: "boom" }])]);
        expect(await c.notify(c.out.sent)).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
        expect(c.receiver.requests).toHaveLength(1);
        expect(c.logger.warn).toHaveBeenCalledWith(
          "Alert channel is not defined in the stack",
          expect.objectContaining({ ruleId: "r1", channel: "gone" }),
        );
      });
      it("classifies the receiver's answer: 429 delays, 5xx retries, other 4xx acknowledges", async () => {
        const c = await setup([rule()]);
        await c.run([c.claim([{ n: 1, message: "boom" }])]);
        const answer = (status: number, headers?: Record<string, string>) =>
          c.receiver.respond(() => ({
            status,
            ...(headers ? { headers } : {}),
          }));
        answer(429, { "retry-after": "12" });
        expect(await c.notify(c.out.sent)).toEqual([
          { deliveryId: "n0", action: "retry", delaySec: 12 },
        ]);
        answer(503);
        expect(await c.notify(c.out.sent)).toEqual([
          { deliveryId: "n0", action: "retry" },
        ]);
        answer(404);
        expect(await c.notify(c.out.sent)).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
        answer(302, { location: "https://elsewhere.example.test/" });
        expect(await c.notify(c.out.sent)).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
        expect(c.logger.error).toHaveBeenCalledWith(
          "Alert delivery failed permanently",
          {
            ruleId: "r1",
            projectId: c.project.id,
            channel: "ops",
            reason: "client-error",
            httpStatus: 404,
          },
        );
      });
      it("retries the whole message when one of several channels must be retried", async () => {
        const c = await setup([rule({ channels: ["ops", "chat"] })]);
        await c.run([c.claim([{ n: 1, message: "boom" }])]);
        c.receiver.respond((request) =>
          request.path.includes("chat") ? { status: 500 } : { status: 200 },
        );
        expect(await c.notify(c.out.sent)).toEqual([
          { deliveryId: "n0", action: "retry" },
        ]);
        expect(c.receiver.requests.map((r) => r.path).sort()).toEqual([
          "/chat-secret-path",
          "/ops-secret-path",
        ]);
        // Every request of one message carries the same delivery key (the dedupe handle).
        expect(
          new Set(
            c.receiver.requests.map((r) => r.headers["x-errtraq-delivery"]),
          ).size,
        ).toBe(1);
      });
      it("reads each secret once per invocation, retries when a secret cannot be read, and drops a channel the stack no longer defines", async () => {
        const c = await setup([rule({ channels: ["ops", "chat"] })]);
        await c.run([
          c.claim([
            { n: 1, message: "boom" },
            { n: 2, message: "other" },
          ]),
        ]);
        expect(c.out.sent).toHaveLength(2);
        await c.notify(c.out.sent);
        expect(c.secretReads.sort()).toEqual([
          "CHAT_URL",
          "OPS_SIGN",
          "OPS_URL",
        ]);
        expect(c.receiver.requests).toHaveLength(4);
        delete c.SECRETS.OPS_URL;
        c.receiver.requests.length = 0;
        expect(await c.notify(c.out.sent.slice(0, 1))).toEqual([
          { deliveryId: "n0", action: "retry" },
        ]);
        const stored = (await c.store.projects.get(c.project.id)) as Project;
        await c.store.projects.put({
          ...stored,
          alertRules: (stored.alertRules ?? []).map((item) => ({
            ...item,
            channels: ["removed"],
          })),
        });
        expect(await c.notify(c.out.sent.slice(0, 1))).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
      });
      it("acknowledges a malformed notification with a warning", async () => {
        const c = await setup([rule()]);
        expect(await c.notify([{ key: "k", body: { version: 2 } }])).toEqual([
          { deliveryId: "n0", action: "ack" },
        ]);
        expect(c.logger.warn).toHaveBeenCalledWith(
          "Dropped a malformed notification",
          { topic: "notifications" },
        );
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
        // One read for the drop-at-commit guard of a deleted project and one for alert evaluation,
        // not one per event (the claim holds two).
        expect(read).toHaveBeenCalledTimes(2);
      });
    },
  );
}
