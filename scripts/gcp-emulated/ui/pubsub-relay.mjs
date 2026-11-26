import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";

/** Pub/Sub pushes to a listener inside its own container; docker exec stdio forwards each request
 * to the host's loopback-only consumer and returns its status to Pub/Sub. */
export async function startPubsubRelay(container, consumerPort, options = {}) {
  const source = await readFile(
    new URL("./pubsub-relay.py", import.meta.url),
    "utf8",
  );
  const child = (options.spawn ?? spawn)(
    "docker",
    [
      "exec",
      "-i",
      container,
      "/google-cloud-sdk/platform/bundledpythonunix/bin/python3",
      "-u",
      "-c",
      source,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const lines = createInterface({ input: child.stdout });
  let closing = false;
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-4000);
  });
  child.stdin.on("error", () => {});
  let ready;
  const started = new Promise((resolve, reject) => {
    ready = resolve;
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!closing)
        reject(new Error(`Pub/Sub relay exited (${code}): ${diagnostics}`));
    });
  });
  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      child.kill("SIGTERM");
      return;
    }
    if (
      message.type === "ready" &&
      Number.isInteger(message.port) &&
      message.port > 0 &&
      message.port < 65536
    ) {
      ready(message.port);
      return;
    }
    if (
      message.type !== "delivery" ||
      typeof message.id !== "string" ||
      typeof message.path !== "string" ||
      !message.path.startsWith("/_errtraq/push/") ||
      typeof message.body !== "string"
    )
      return;
    void (async () => {
      let status = 503;
      try {
        const response = await (options.fetch ?? fetch)(
          `http://127.0.0.1:${consumerPort}${message.path}`,
          {
            method: "POST",
            headers: {
              "content-type": message.contentType ?? "application/json",
            },
            body: Buffer.from(message.body, "base64"),
            signal: AbortSignal.timeout(20000),
          },
        );
        status = response.status;
      } catch {
        /* Pub/Sub retries a 503. */
      }
      if (!closing && child.stdin.writable)
        child.stdin.write(`${JSON.stringify({ id: message.id, status })}\n`);
    })();
  });
  const port = await started;
  return {
    port,
    async close() {
      closing = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((done) => child.once("exit", done));
      child.stdin.end();
      await Promise.race([
        exited,
        new Promise((done) => setTimeout(done, 3000)),
      ]);
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM");
    },
  };
}
