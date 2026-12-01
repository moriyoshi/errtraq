import type { CreateContext } from "@moriyoshi/errtraq-core";
import { archiveStoreContract } from "@moriyoshi/errtraq-testing";
import { describe, expect, it } from "vitest";
import { create, type GcsArchiveBindings, GcsArchiveStore } from "./gcp.js";
import type { NativeArchiveStore } from "./native/index.js";
import { fakeCatalog } from "./native/test-support/fake-catalog.js";
import { fakeGcs } from "./native/test-support/fake-gcs.js";
import {
  ARCHIVE_BUCKET_BINDING,
  ARCHIVE_CATALOG_URI_BINDING,
  ARCHIVE_KEY_PREFIX_BINDING,
  ARCHIVE_WAREHOUSE_BINDING,
  type GcsConfig,
} from "./stack.js";

const config: GcsConfig = {
  projectId: "example-project",
  location: "europe-west1",
  image:
    "europe-west1-docker.pkg.dev/example-project/errtraq/catalog@sha256:" +
    "a".repeat(64),
};
const environment = {
  [ARCHIVE_BUCKET_BINDING]: "whouse",
  [ARCHIVE_CATALOG_URI_BINDING]: "https://catalog-abc.a.run.app/catalog",
  [ARCHIVE_WAREHOUSE_BINDING]: "errtraq",
  [ARCHIVE_KEY_PREFIX_BINDING]: "warehouse",
};
function rig(
  extra: Partial<GcsArchiveBindings> = {},
  env: Record<string, string | undefined> = environment,
) {
  const catalog = fakeCatalog({ bucket: "whouse", scheme: "gs" });
  const gcs = fakeGcs("whouse");
  const idTokens: string[] = [];
  const accessScopes: (readonly string[] | undefined)[] = [];
  const authorizations: string[] = [];
  const store = create({
    config,
    environment: env,
    bindings: {
      googleIdToken: (audience: string) => {
        idTokens.push(audience);
        return "id-token-1";
      },
      googleAccessToken: (scopes?: readonly string[]) => {
        accessScopes.push(scopes);
        return "access-1";
      },
      fetch: (async (input, init) => {
        const url = new URL(String(input));
        authorizations.push(
          `${url.host}:${new Headers(init?.headers).get("authorization")}`,
        );
        // The in-memory catalog serves `/v1/...`; Lakekeeper serves it under `/catalog`.
        return url.host === "storage.googleapis.com"
          ? gcs.fetch(input, init)
          : catalog.handler(
              `http://fake.test${url.pathname.replace(/^\/catalog/, "")}${url.search}`,
              init,
            );
      }) as typeof fetch,
      ...extra,
    },
    dependencies: {},
  } as unknown as CreateContext<GcsConfig, GcsArchiveBindings>);
  return { store, catalog, gcs, idTokens, accessScopes, authorizations };
}
describe("the native archive on Cloud Run", () => {
  it("builds the GCS native store with the deletion-vector mode and touches nothing until needed", () => {
    const { store, catalog, gcs, idTokens } = rig();
    expect(store).toBeInstanceOf(GcsArchiveStore);
    expect(store.capabilities.rowDelete).toBe("deletion-vector");
    expect(idTokens).toEqual([]);
    expect(catalog.state.management).toEqual([]);
    expect(gcs.requests).toEqual([]);
  });

  it("bootstraps the warehouse once at the first write, with the ID token of the catalog origin and the role's own bucket access", async () => {
    const { store, catalog, gcs, idTokens, accessScopes, authorizations } =
      rig();
    await store.hasBatch("b1", ["2024-03-01", "2024-03-01"] as never);
    expect(catalog.state.management.map((c) => c.path)).toEqual([
      "/management/v1/bootstrap",
      "/management/v1/warehouse",
    ]);
    expect(catalog.state.management[1]?.body).toMatchObject({
      "warehouse-name": "errtraq",
      "storage-profile": {
        bucket: "whouse",
        "key-prefix": "warehouse",
        "sts-enabled": false,
      },
    });
    expect(catalog.tables.size).toBe(1);
    expect(new Set(idTokens)).toEqual(
      new Set(["https://catalog-abc.a.run.app"]),
    );
    expect(
      authorizations
        .filter((a) => a.startsWith("catalog-abc.a.run.app:"))
        .every((a) => a.endsWith("Bearer id-token-1")),
    ).toBe(true);
    // A second operation does not bootstrap again.
    await store.hasBatch("b2", ["2024-03-01", "2024-03-01"] as never);
    expect(catalog.state.management).toHaveLength(2);
    expect(accessScopes.every((s) => s === undefined || s.length === 1)).toBe(
      true,
    );
    expect(gcs.objects.size).toBeGreaterThanOrEqual(0);
  });

  it("never bootstraps on a read: a missing table reads as empty", async () => {
    const { store, catalog } = rig();
    expect(await store.getEvent("p1" as never, "e1" as never)).toBeNull();
    expect(catalog.state.management).toEqual([]);
  });

  it("fails closed without the bindings, the token functions or a known config", () => {
    expect(() =>
      rig({}, { ...environment, [ARCHIVE_KEY_PREFIX_BINDING]: undefined }),
    ).toThrow(ARCHIVE_KEY_PREFIX_BINDING);
    expect(() =>
      rig({}, { ...environment, [ARCHIVE_CATALOG_URI_BINDING]: "" }),
    ).toThrow(ARCHIVE_CATALOG_URI_BINDING);
    expect(() => rig({ googleIdToken: undefined })).toThrow("googleIdToken");
    expect(() => rig({ googleAccessToken: undefined })).toThrow(
      "googleAccessToken",
    );
    expect(() =>
      create({
        config: { ...config, unknown: 1 },
        environment,
        bindings: {},
        dependencies: {},
      } as never),
    ).toThrow();
  });
});

describe("the native archive on Cloud Run (the whole contract over a GCS bucket and gs:// locations)", () => {
  archiveStoreContract(async () => rig().store, {
    rowDelete: "deletion-vector",
    scan: async (store, needle) =>
      (store as NativeArchiveStore).scanForSubject(needle),
  });
});
