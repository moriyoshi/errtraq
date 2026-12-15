import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The harness's stand-in for the private Lakekeeper service: the in-memory Iceberg REST catalog
 * the native archive tests use (`fake-catalog.ts`, which also answers the Lakekeeper management
 * calls), bundled with esbuild (a dependency of vite) and served over loopback HTTP, so the
 * archive and API handler processes share one catalog. Requests arrive as the catalog service
 * URL's path, `/catalog/v1/...`.
 */
export async function startCatalog({ directory, bucket }) {
  const require = createRequire(import.meta.url);
  const viteRequire = createRequire(
    require.resolve("vite", {
      paths: [require.resolve("vitest/package.json")],
    }),
  );
  const esbuild = await import(viteRequire.resolve("esbuild"));
  const outfile = join(directory, "fake-catalog.mjs");
  await esbuild.build({
    entryPoints: [
      resolve(
        "packages/adapters/archive-iceberg/src/native/test-support/fake-catalog.ts",
      ),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile,
    logLevel: "error",
  });
  const { fakeCatalog } = await import(pathToFileURL(outfile).href);
  const catalog = fakeCatalog({ bucket, scheme: "gs" });
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      try {
        const method = request.method ?? "GET";
        const path = (request.url ?? "/").replace(/^\/catalog(?=\/)/, "");
        const body = Buffer.concat(chunks).toString("utf8");
        const result = await catalog.handler(`http://fake.test${path}`, {
          method,
          headers: request.headers,
          ...(method === "GET" || method === "HEAD" ? {} : { body }),
        });
        response.writeHead(
          result.status,
          Object.fromEntries(result.headers.entries()),
        );
        response.end(Buffer.from(await result.arrayBuffer()));
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    catalog,
    close: () => server.close(),
  };
}
