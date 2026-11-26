import { pathToFileURL } from "node:url";

const { handler } = await import(pathToFileURL(process.argv[2]).href);
process.on("message", async ({ id, event }) => {
  try {
    process.send({ id, result: await handler(event) });
  } catch (error) {
    process.send({
      id,
      error: error instanceof Error ? error.stack : String(error),
    });
  }
});
process.send({ ready: true });
