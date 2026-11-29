import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type AlertChannelHarness,
  alertChannelContract,
  inMemoryReceiver,
  type ReceivedRequest,
  type ReceiverHandler,
} from "./alert-channels.js";

alertChannelContract("in-memory fetch", async () => inMemoryReceiver());

/** A real HTTP server on the loopback interface, reached through the test-only option. */
async function loopbackReceiver(): Promise<AlertChannelHarness> {
  let handler: ReceiverHandler = () => ({ status: 200 });
  const requests: ReceivedRequest[] = [];
  const closed: Promise<void>[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers))
        headers[key] = Array.isArray(value) ? value.join(",") : (value ?? "");
      const received: ReceivedRequest = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(received);
      const answer = handler(received);
      const respond = () => {
        res.writeHead(answer.status, answer.headers);
        if (answer.body === "endless") {
          const timer = setInterval(() => res.write("x".repeat(1024)), 5);
          closed.push(
            new Promise((resolve) =>
              res.on("close", () => {
                clearInterval(timer);
                resolve();
              }),
            ),
          );
        } else res.end(answer.body ?? "");
      };
      if (answer.delayMs) setTimeout(respond, answer.delayMs);
      else respond();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    receiver: {
      url: (path = "/hook") => `http://127.0.0.1:${port}${path}`,
      respond: (next) => {
        handler = next;
      },
      requests,
      bodyCancelled: async () => {
        await Promise.race([
          Promise.all(closed),
          new Promise((resolve) => setTimeout(resolve, 1_000)),
        ]);
        return closed.length > 0;
      },
    },
    options: { allowInsecureLoopback: true },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
alertChannelContract("loopback HTTP", loopbackReceiver);
