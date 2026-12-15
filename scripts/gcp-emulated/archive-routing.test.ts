import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without declarations
import { routeFetch } from "./archive-routing.mjs";

describe("archive host routing of the GCP emulator lane", () => {
  const seen: string[] = [];
  const real = (async (input: string | URL | Request) => {
    seen.push(String(input instanceof Request ? input.url : input));
    return new Response("ok");
  }) as typeof fetch;
  const routed = routeFetch(real, {
    catalog: "http://127.0.0.1:1111",
    storage: "http://127.0.0.1:2222",
  }) as typeof fetch;

  it("sends the catalog and the storage host to the harness, nothing else", async () => {
    await routed("https://catalog.example.test/catalog/v1/config?x=1");
    await routed(new URL("https://storage.googleapis.com/storage/v1/b/w/o"));
    await routed("http://127.0.0.1:9/other");
    await routed(new Request("https://storage.googleapis.com/upload/x"));
    expect(seen).toEqual([
      "http://127.0.0.1:1111/catalog/v1/config?x=1",
      "http://127.0.0.1:2222/storage/v1/b/w/o",
      "http://127.0.0.1:9/other",
      "http://127.0.0.1:2222/upload/x",
    ]);
  });
});
