import { create } from "../../packages/adapters/blob-r2-binding/src/runtime.ts";

// A Worker that runs the real adapter inside workerd over the real R2 binding. Request bodies are
// passed as streams of unknown length, so large puts take the multipart path.
const adapter = (env) =>
  create({
    config: { accountId: "0123456789abcdef0123456789abcdef" },
    bindings: { ERRTRAQ_BLOB_R2: env.BUCKET },
    dependencies: {},
    topics: {},
  });
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const store = adapter(env);
    try {
      if (url.pathname === "/list") {
        const cursor = url.searchParams.get("cursor") ?? undefined;
        const limit = url.searchParams.get("limit");
        return Response.json(
          await store.list(
            url.searchParams.get("prefix") ?? "",
            cursor,
            limit ? Number(limit) : undefined,
          ),
        );
      }
      const key = decodeURIComponent(url.pathname.slice(1));
      if (request.method === "PUT") {
        await store.put(key, request.body, {
          contentType: request.headers.get("content-type") ?? undefined,
          size: request.headers.has("x-size")
            ? Number(request.headers.get("x-size"))
            : undefined,
        });
        return Response.json({ ok: true });
      }
      if (url.searchParams.has("head"))
        return Response.json((await store.head(key)) ?? null);
      if (request.method === "DELETE") {
        await store.delete(key);
        return Response.json({ ok: true });
      }
      const offset = url.searchParams.get("offset");
      const length = url.searchParams.get("length");
      const body = await store.get(
        key,
        offset === null
          ? undefined
          : {
              range: {
                offset: Number(offset),
                ...(length === null ? {} : { length: Number(length) }),
              },
            },
      );
      return body ? new Response(body) : new Response(null, { status: 404 });
    } catch (error) {
      return Response.json(
        { error: error?.name, message: String(error?.message) },
        { status: 500 },
      );
    }
  },
};
