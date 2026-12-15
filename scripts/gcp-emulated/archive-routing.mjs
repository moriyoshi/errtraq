/**
 * Test-only routing of the archive's two outbound hosts, shared by the preload of the handler
 * processes (`archive-preload.mjs`) and the in-process archive store of the harness. The product
 * code is unmodified: it calls the catalog service URL and `storage.googleapis.com` as it does on
 * Cloud Run, and this wrapper sends those two hosts to the harness catalog and to the GCS
 * emulator. Every other request passes through.
 */
export const CATALOG_HOST = "catalog.example.test";
export const STORAGE_HOST = "storage.googleapis.com";

export function routeFetch(realFetch, { catalog, storage }) {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    const target =
      url.hostname === CATALOG_HOST
        ? catalog
        : url.hostname === STORAGE_HOST
          ? storage
          : undefined;
    if (!target) return realFetch(input, init);
    const routed = `${target}${url.pathname}${url.search}`;
    return realFetch(request ? new Request(routed, request) : routed, init);
  };
}
