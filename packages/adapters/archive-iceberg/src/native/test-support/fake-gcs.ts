/** An in-memory subset of the GCS JSON API: media upload, metadata and media get (with ranges), list, delete. */
export interface FakeGcsRequest {
  method: string;
  url: URL;
  headers: Headers;
}
export function fakeGcs(bucket = "whouse") {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const requests: FakeGcsRequest[] = [];
  const state: { fail?: (request: FakeGcsRequest) => Response | undefined } =
    {};
  const error = (status: number) =>
    new Response(JSON.stringify({ error: { code: status } }), { status });
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), {
      headers: { "content-type": "application/json" },
    });
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const request: FakeGcsRequest = {
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
    };
    requests.push(request);
    const injected = state.fail?.(request);
    if (injected) return injected;
    const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    if (upload) {
      if (decodeURIComponent(upload[1] as string) !== bucket) return error(404);
      const name = url.searchParams.get("name") as string;
      objects.set(name, {
        bytes: new Uint8Array(init?.body as Uint8Array),
        contentType: request.headers.get("content-type") ?? "",
      });
      return json({ name });
    }
    const match = /^\/storage\/v1\/b\/([^/]+)\/o(?:\/(.+))?$/.exec(
      url.pathname,
    );
    if (!match || decodeURIComponent(match[1] as string) !== bucket)
      return error(404);
    if (match[2] === undefined) {
      const prefix = url.searchParams.get("prefix") ?? "";
      const max = Number(url.searchParams.get("maxResults") ?? 1000);
      const after = url.searchParams.get("pageToken");
      const names = [...objects.keys()]
        .filter((n) => n.startsWith(prefix) && (!after || n > after))
        .sort();
      const page = names.slice(0, max);
      return json({
        items: page.map((name) => ({ name })),
        ...(names.length > max ? { nextPageToken: page.at(-1) } : {}),
      });
    }
    const name = decodeURIComponent(match[2]);
    const object = objects.get(name);
    if (request.method === "DELETE") {
      if (!object) return error(404);
      objects.delete(name);
      return new Response(null, { status: 204 });
    }
    if (!object) return error(404);
    if (url.searchParams.get("alt") !== "media")
      return json({
        name,
        size: String(object.bytes.length),
        contentType: object.contentType,
      });
    const range = /^bytes=(\d+)-(\d*)$/.exec(
      request.headers.get("range") ?? "",
    );
    if (!range) return new Response(object.bytes as Uint8Array<ArrayBuffer>);
    const start = Number(range[1]);
    if (start >= object.bytes.length) return error(416);
    const end = Math.min(
      range[2] ? Number(range[2]) : Number.POSITIVE_INFINITY,
      object.bytes.length - 1,
    );
    return new Response(object.bytes.slice(start, end + 1), { status: 206 });
  };
  return { objects, requests, state, fetch: fetcher };
}
