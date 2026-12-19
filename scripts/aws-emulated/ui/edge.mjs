import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

/**
 * Use the actual deployed CloudFront viewer-request function and build manifest. `shell` is the
 * index.html object static-site uploads (rendered by ui-shell.tf) in place of the file.
 */
export async function createEdgeRouter(build, apiOrigin, shell) {
  const manifest = JSON.parse(
    await readFile(join(build, "ui/manifest.json"), "utf8"),
  );
  const assets = new Map(
    manifest.assets.map((asset) => [`/${asset.path}`, asset]),
  );
  // As infra/modules/aws/static-site/main.tf: every file while the list fits 6144 characters,
  // else the root files and the top-level directories.
  const allFiles = manifest.assets.map((asset) => `/${asset.path}`).sort();
  const exact = JSON.stringify(allFiles).length <= 6144;
  const files = exact
    ? allFiles
    : allFiles.filter((path) => !path.slice(1).includes("/"));
  const prefixes = exact
    ? []
    : [
        ...new Set(
          manifest.assets
            .filter((asset) => asset.path.includes("/"))
            .map((asset) => `/${asset.path.split("/")[0]}/`),
        ),
      ];
  const script = await readFile(
    "infra/modules/aws/static-site/spa-rewrite.js",
    "utf8",
  );
  const rewrite = runInNewContext(`${script}\nhandler`, {
    FILES: files,
    PREFIXES: prefixes,
  });
  const target = new URL(apiOrigin);
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/api/0/")) {
      const headers = { ...req.headers, host: target.host };
      const upstream = httpRequest(
        {
          hostname: target.hostname,
          port: target.port,
          method: req.method,
          path: req.url,
          headers,
        },
        (response) => {
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(res);
        },
      );
      upstream.on("error", () => res.writeHead(502).end());
      req.pipe(upstream);
      return;
    }
    if (!["GET", "HEAD"].includes(req.method)) {
      res.writeHead(403).end();
      return;
    }
    const result = rewrite({
      request: {
        uri: url.pathname,
        headers: { accept: { value: req.headers.accept ?? "" } },
      },
    });
    const asset = assets.get(result.uri === "/" ? "/index.html" : result.uri);
    if (!asset) {
      res.writeHead(404).end();
      return;
    }
    const data =
      asset.path === "index.html" && shell !== undefined
        ? Buffer.from(shell)
        : await readFile(join(build, "ui/site", asset.path));
    res.writeHead(200, {
      "content-type": asset.contentType,
      "content-length": data.length,
      "cache-control": asset.cacheControl,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": "frame-ancestors 'none'",
    });
    res.end(req.method === "HEAD" ? undefined : data);
  });
}
