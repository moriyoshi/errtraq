// An in-memory Iceberg REST catalog (config, namespaces, create, load, commit with
// `assert-ref-snapshot-id`, `add-snapshot`, `set-snapshot-ref`, `remove-snapshots`) behind a
// `fetch`, shared by the native store tests and the crash and erasure matrix. Test support only.
import { IcebergRestCatalog } from "../../catalog/client.js";
import { parseJsonPreservingLongs } from "../../catalog/json.js";
import type { TableMetadata } from "../../catalog/types.js";

type Json = Record<string, unknown>;
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const conflict = () =>
  reply(409, {
    error: { message: "conflict", type: "CommitFailedException", code: 409 },
  });

export function fakeCatalog(
  options: {
    bucket?: string;
    scheme?: string;
    /** Refuse `write.metadata.metrics.*` properties on create as R2 Data Catalog does (409). */
    refuseMetricsProperties?: boolean;
  } = {},
) {
  const bucket = options.bucket ?? "wh";
  const scheme = options.scheme ?? "s3";
  const tables = new Map<string, TableMetadata>();
  const namespaces = new Set<string>();
  const state = {
    commits: 0,
    /** Table loads answered (GET of a table). */
    loads: 0,
    /** Runs before the nth commit is applied (to interleave another writer). */
    beforeCommit: undefined as ((n: number) => Promise<void>) | undefined,
    /** The nth commit is applied, then answered with a 503 (the outcome is unknown to the caller). */
    failAfterApply: undefined as number | undefined,
    /** Management calls received (Lakekeeper bootstrap and warehouse creation), in order. */
    management: [] as { path: string; body: Json }[],
  };
  const handler = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname.startsWith("/management/v1/") && method === "POST") {
      const body = JSON.parse(String(init?.body)) as Json;
      const duplicate = state.management.some((c) => c.path === url.pathname);
      state.management.push({ path: url.pathname, body });
      // A second bootstrap or warehouse creation answers like Lakekeeper: a conflict.
      return duplicate
        ? reply(409, {
            error: {
              message: "already exists",
              type: "AlreadyExists",
              code: 409,
            },
          })
        : reply(200, {});
    }
    if (url.pathname === "/v1/config")
      return reply(200, { defaults: {}, overrides: {} });
    if (url.pathname === "/v1/namespaces" && method === "POST") {
      const ns = (
        (JSON.parse(String(init?.body)) as Json).namespace as string[]
      )[0] as string;
      if (namespaces.has(ns))
        return reply(409, {
          error: {
            message: "exists",
            type: "AlreadyExistsException",
            code: 409,
          },
        });
      namespaces.add(ns);
      return reply(200, { namespace: [ns] });
    }
    const dropNamespace = /^\/v1\/namespaces\/([^/]+)$/.exec(url.pathname);
    if (dropNamespace && method === "DELETE") {
      namespaces.delete(decodeURIComponent(dropNamespace[1] as string));
      return new Response(null, { status: 204 });
    }
    let match = /^\/v1\/namespaces\/([^/]+)\/tables$/.exec(url.pathname);
    if (match && method === "POST") {
      const body = JSON.parse(String(init?.body)) as Json;
      const key = `${match[1]}.${body.name}`;
      if (tables.has(key))
        return reply(409, {
          error: {
            message: "exists",
            type: "AlreadyExistsException",
            code: 409,
          },
        });
      const properties = body.properties as Record<string, string>;
      const refused = Object.keys(properties).find((k) =>
        k.startsWith("write.metadata.metrics."),
      );
      if (options.refuseMetricsProperties && refused)
        return reply(409, {
          error: {
            message: `Properties contain unsupported property: '${refused}'`,
            type: "FailedToSetProperties",
            code: 409,
          },
        });
      const version = Number(properties["format-version"]);
      const metadata: TableMetadata = {
        "format-version": version,
        "table-uuid": "11111111-2222-3333-4444-555555555555",
        location: `${scheme}://${bucket}/${match[1]}/${body.name}`,
        "last-sequence-number": 0,
        ...(version >= 3 ? { "next-row-id": 0 } : {}),
        schemas: [body.schema as Json],
        "current-schema-id": 0,
        "partition-specs": [body["partition-spec"] as Json],
        "default-spec-id": 0,
        "sort-orders": [body["write-order"] as Json],
        "default-sort-order-id": 1,
        properties,
        snapshots: [],
        refs: {},
      };
      tables.set(key, metadata);
      return reply(200, {
        "metadata-location": `${scheme}://${bucket}/m.json`,
        metadata,
      });
    }
    match = /^\/v1\/namespaces\/([^/]+)\/tables\/([^/]+)$/.exec(url.pathname);
    const metadata = match ? tables.get(`${match[1]}.${match[2]}`) : undefined;
    if (!metadata)
      return reply(404, {
        error: { message: "no table", type: "NoSuchTableException", code: 404 },
      });
    if (method === "GET") {
      state.loads++;
      return reply(200, { metadata });
    }
    if (method === "DELETE") {
      tables.delete(`${match?.[1]}.${match?.[2]}`);
      return new Response(null, { status: 204 });
    }
    const n = ++state.commits;
    await state.beforeCommit?.(n);
    const body = parseJsonPreservingLongs(String(init?.body)) as Json;
    for (const r of body.requirements as Json[]) {
      if (r.type === "assert-table-uuid" && r.uuid !== metadata["table-uuid"])
        return conflict();
      if (r.type === "assert-ref-snapshot-id") {
        const current =
          metadata.refs?.[r.ref as string]?.["snapshot-id"] ?? null;
        const want = r["snapshot-id"] ?? null;
        if (
          (current === null ? null : String(current)) !==
          (want === null ? null : String(want))
        )
          return conflict();
      }
    }
    for (const u of body.updates as Json[]) {
      if (u.action === "add-snapshot") {
        const s = u.snapshot as Json;
        if (metadata["format-version"] >= 3) {
          if (String(s["first-row-id"]) !== String(metadata["next-row-id"]))
            return reply(400, {
              error: {
                message: "first-row-id",
                type: "ValidationException",
                code: 400,
              },
            });
          metadata["next-row-id"] =
            Number(metadata["next-row-id"]) + Number(s["added-rows"]);
        }
        metadata["last-sequence-number"] = Number(s["sequence-number"]);
        metadata.snapshots = [
          ...(metadata.snapshots ?? []),
          {
            ...(s as object),
            "snapshot-id": String(s["snapshot-id"]),
          } as never,
        ];
      } else if (u.action === "remove-snapshots") {
        const gone = new Set((u["snapshot-ids"] as unknown[]).map(String));
        for (const ref of Object.values(metadata.refs ?? {}))
          if (gone.has(String(ref["snapshot-id"])))
            return reply(400, {
              error: {
                message: "snapshot is referenced",
                type: "ValidationException",
                code: 400,
              },
            });
        metadata.snapshots = (metadata.snapshots ?? []).filter(
          (x) => !gone.has(String(x["snapshot-id"])),
        );
      } else if (u.action === "set-snapshot-ref") {
        metadata.refs = {
          ...metadata.refs,
          [u["ref-name"] as string]: {
            "snapshot-id": String(u["snapshot-id"]),
            type: "branch",
          },
        };
        metadata["current-snapshot-id"] = String(u["snapshot-id"]);
      }
    }
    if (state.failAfterApply === n)
      return reply(503, {
        error: {
          message: "unavailable",
          type: "ServiceUnavailable",
          code: 503,
        },
      });
    return reply(200, {
      "metadata-location": `${scheme}://${bucket}/m.json`,
      metadata,
    });
  };
  return {
    state,
    tables,
    handler: handler as typeof fetch,
    /** A catalog client over `wrap(handler)`, for tests that interpose on the wire. */
    clientOver: (wrap: (inner: typeof fetch) => typeof fetch) =>
      new IcebergRestCatalog({
        uri: "http://fake.test",
        fetch: wrap(handler as typeof fetch),
      }),
    catalog: new IcebergRestCatalog({
      uri: "http://fake.test",
      fetch: handler as typeof fetch,
    }),
  };
}
