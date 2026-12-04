import { createClient } from "@libsql/client/http";
import { VersionConflictError } from "@moriyoshi/errtraq-core";
import { createLibsqlStore } from "../../packages/adapters/store-sql/src/libsql/store.ts";
import { create } from "../../packages/adapters/store-sql/src/libsql.ts";

/**
 * The libSQL store inside workerd (`pnpm test:libsql-workers`): the store is built through the
 * adapter's `create` (the fetch-based client, a value-delivered token when one is bound) and
 * exercised against the sqld that `env.LIBSQL_URL` names. The response lists what held.
 */
const time = "2024-01-01T00:00:00.000Z";
const input = (id: string, issueId = "i") => {
  const base = {
    projectId: "1",
    issueId,
    eventId: id,
    timestamp: time,
    receivedAt: time,
  };
  return {
    occurrence: {
      ...base,
      fingerprint: `fp-${issueId}`,
      title: "title",
      culprit: "",
      level: "error",
      type: "error",
      metadata: {},
    },
    event: { ...base, level: "error", tags: {}, payload: {} },
  } as never;
};

export default {
  async fetch(
    _request: Request,
    env: { LIBSQL_URL: string; LIBSQL_TOKEN?: string },
  ) {
    const checks: Record<string, unknown> = {};
    try {
      // A clean database: whatever an earlier run left is dropped (triggers, views, then tables).
      const admin = createClient({
        url: env.LIBSQL_URL,
        ...(env.LIBSQL_TOKEN ? { authToken: env.LIBSQL_TOKEN } : {}),
      });
      const objects = await admin.execute(
        "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type IN ('trigger', 'view', 'table')",
      );
      const order: Record<string, number> = { trigger: 0, view: 1, table: 2 };
      const drops = objects.rows
        .map((row) => ({ type: String(row[0]), name: String(row[1]) }))
        .sort((a, b) => (order[a.type] ?? 3) - (order[b.type] ?? 3))
        .map(
          ({ type, name }) => `DROP ${type.toUpperCase()} IF EXISTS "${name}"`,
        );
      if (drops.length) await admin.batch(drops, "write");
      admin.close();
      const store = await create({
        config: {
          url: env.LIBSQL_URL,
          secretDelivery: "value",
        },
        bindings: env.LIBSQL_TOKEN
          ? { ERRTRAQ_LIBSQL_AUTH_TOKEN: env.LIBSQL_TOKEN }
          : {},
        dependencies: {},
      } as never);
      await store.migrate();
      await store.migrate();
      checks.emptyProjects = (await store.projects.list()).items.length;

      const first = await store.recordEvent(
        ...(Object.values(input("event")) as [never, never]),
      );
      const retry = await store.recordEvent(
        ...(Object.values(input("event")) as [never, never]),
      );
      checks.first = first.inserted;
      checks.retry = retry.inserted;

      // Four racing copies of one group of ten: each event lands once, the issue counts ten.
      const group = Array.from({ length: 10 }, (_, i) =>
        input(`race-${i}`, "r"),
      );
      const raced = (
        await Promise.all(
          Array.from({ length: 4 }, () => store.recordEvents(group)),
        )
      ).flat();
      checks.raceInserted = raced.filter((result) => result.inserted).length;
      checks.raceCount = (
        await store.issues.get("1" as never, "r" as never)
      )?.count;

      // Compare-and-set: of two writers on version 0, one wins and one gets VersionConflictError.
      const state = {
        projectId: "1",
        version: 0,
        archivedThrough: time,
        seq: 0,
      } as never;
      await store.meta.compareAndSetArchiveState("1" as never, null, state);
      const outcomes = await Promise.allSettled(
        [1, 2].map((seq) =>
          store.meta.compareAndSetArchiveState("1" as never, 0, {
            ...(state as object),
            version: 1,
            seq,
          } as never),
        ),
      );
      checks.casWinners = outcomes.filter(
        (outcome) => outcome.status === "fulfilled",
      ).length;
      checks.casConflicts = outcomes.filter(
        (outcome) =>
          outcome.status === "rejected" &&
          outcome.reason instanceof VersionConflictError,
      ).length;

      // Batch atomicity: a failing later statement rolls the whole group back.
      const client = createClient({
        url: env.LIBSQL_URL,
        ...(env.LIBSQL_TOKEN ? { authToken: env.LIBSQL_TOKEN } : {}),
      });
      await client.execute(
        "CREATE TRIGGER fail_event BEFORE INSERT ON events WHEN NEW.event_id='fail' BEGIN SELECT RAISE(ABORT,'injected'); END",
      );
      const raw = createLibsqlStore(client as never);
      let failed = false;
      try {
        await raw.recordEvents([
          input("ok-before-fail", "f"),
          input("fail", "f"),
        ]);
      } catch {
        failed = true;
      }
      checks.groupRejected = failed;
      checks.rolledBackEvent = await raw.events.get(
        "1" as never,
        "ok-before-fail" as never,
      );
      checks.rolledBackIssue = await raw.issues.get("1" as never, "f" as never);
      client.close();
      await store.close();
      return Response.json({ checks });
    } catch (error) {
      return Response.json(
        { checks, error: String(error), stack: (error as Error).stack },
        { status: 500 },
      );
    }
  },
};
