import { create } from "../../packages/adapters/store-sql/src/d1.ts";

export default {
  async fetch(_request, env) {
    try {
      const store = create({
        config: { accountId: "0123456789abcdef0123456789abcdef" },
        bindings: { ERRTRAQ_STORE_D1: env.DB },
        dependencies: {},
      });
      await store.migrate();
      const time = "2024-01-01T00:00:00.000Z";
      const base = {
        projectId: "1",
        issueId: "issue",
        eventId: "event",
        timestamp: time,
        receivedAt: time,
      };
      const occurrence = {
        ...base,
        fingerprint: "fp",
        title: "title",
        culprit: "",
        level: "error",
        type: "error",
        metadata: {},
      };
      const event = { ...base, level: "error", tags: {}, payload: {} };
      const first = await store.recordEvent(occurrence, event);
      const retry = await store.recordEvent(occurrence, event);
      return Response.json({
        first: first.inserted,
        retry: retry.inserted,
        count: retry.issue.count,
      });
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 500 });
    }
  },
};
