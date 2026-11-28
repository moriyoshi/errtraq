import { create } from "../../packages/adapters/queue-cf/src/runtime.ts";

// A Worker whose `queue()` runs the real adapter bridge inside workerd. The handler it bridges to
// lives in the Node test and is reached over HTTP, so ack and retry are applied by the adapter to
// the real messages of the real batch.
const TOPICS = ["ingest", "archive.project", "notifications", "contract"];
const adapter = (env) =>
  create({
    config: { accountId: "0123456789abcdef0123456789abcdef" },
    bindings: { ERRTRAQ_QUEUE_SHARED: env.Q },
    dependencies: {},
    topics: Object.fromEntries(
      TOPICS.map((topic) => [
        topic,
        { physical: "shared", producerBinding: "ERRTRAQ_QUEUE_SHARED" },
      ]),
    ),
    queueConsumers: [
      { physical: "shared", eventSource: "main", topics: TOPICS },
    ],
  });
export default {
  async fetch(request, env) {
    // The producer path from inside workerd (a real binding, not the Node proxy).
    try {
      const { topic, messages, delaySec } = await request.json();
      await adapter(env).producer.send(
        topic,
        messages,
        delaySec === undefined ? undefined : { delaySec },
      );
      return Response.json({ ok: true });
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 500 });
    }
  },
  async queue(batch, env) {
    if (batch.queue === "dlq") {
      await fetch(`${env.RELAY}/dead`, {
        method: "POST",
        body: JSON.stringify(
          batch.messages.map((m) => ({ id: m.id, body: m.body })),
        ),
      });
      batch.ackAll();
      return;
    }
    await adapter(env).push.handle(batch, async (deliveries) => {
      const response = await fetch(`${env.RELAY}/deliver`, {
        method: "POST",
        body: JSON.stringify(deliveries),
      });
      if (!response.ok) throw new Error("relay failed");
      return response.json();
    });
  },
};
