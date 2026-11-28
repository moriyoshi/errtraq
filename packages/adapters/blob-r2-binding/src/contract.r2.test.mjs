import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BlobAccessDeniedError,
  BlobInvalidKeyError,
} from "@moriyoshi/errtraq-core";
import { blobStoreContract } from "@moriyoshi/errtraq-testing";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { R2BlobStore } from "./runtime.ts";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bytes = async (stream) =>
  new Uint8Array(await new Response(stream).arrayBuffer());
const text = async (stream) => new TextDecoder().decode(await bytes(stream));
function streamOf(...chunks) {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
  });
}
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
// Opt-in: `pnpm test:r2` starts Miniflare and sets ERRTRAQ_R2=1.
describe.skipIf(process.env.ERRTRAQ_R2 !== "1")(
  "R2 binding on Miniflare",
  () => {
    let directory, outfile, mf, bucket, worker;
    beforeAll(async () => {
      directory = mkdtempSync(resolve(".agents-workspace/tmp/m6f-worker-"));
      outfile = join(directory, "worker.mjs");
      const build = spawnSync(
        "pnpm",
        [
          "--filter",
          "@moriyoshi/errtraq-cli",
          "exec",
          "esbuild",
          "../../scripts/r2/workers-entry.mjs",
          "--bundle",
          "--platform=browser",
          "--format=esm",
          "--conditions=development",
          `--outfile=${outfile}`,
        ],
        { encoding: "utf8" },
      );
      expect(build.status, build.stderr).toBe(0);
      mf = new Miniflare({
        modules: true,
        scriptPath: outfile,
        compatibilityDate: "2026-01-01",
        cf: false,
        r2Buckets: { BUCKET: "errtraq-test" },
      });
      bucket = await mf.getR2Bucket("BUCKET");
      worker = (path, init) =>
        mf.dispatchFetch(`http://localhost/${path}`, init);
    }, 60_000);
    afterAll(async () => {
      await mf?.dispose();
      rmSync(directory, { recursive: true, force: true });
    });
    /** Empty the bucket (and abort nothing: no test leaves a multipart upload open). */
    async function clear() {
      for (;;) {
        const page = await bucket.list({ limit: 1000 });
        if (page.objects.length)
          await bucket.delete(page.objects.map((o) => o.key));
        if (!page.truncated) return;
      }
    }
    const open = async (options = {}) => {
      await clear();
      return new R2BlobStore({ bucket, allowedPrefixes: [""], ...options });
    };

    blobStoreContract(() => open());

    describe("adapter rules beyond the contract", () => {
      it("serves only the delivered purpose prefixes", async () => {
        const store = await open({
          allowedPrefixes: ["envelopes/", "payloads/"],
        });
        await store.put("envelopes/a", new Uint8Array([1]));
        for (const action of [
          () => store.put("other/a", new Uint8Array()),
          () => store.get("other/a"),
          () => store.head("other/a"),
          () => store.delete("other/a"),
          () => store.list("other/"),
          () => store.list(""),
        ])
          await expect(action()).rejects.toBeInstanceOf(BlobAccessDeniedError);
        expect((await store.list("envelopes/")).items).toEqual(["envelopes/a"]);
        await expect(
          store.put("envelopes/../x", new Uint8Array()),
        ).rejects.toBeInstanceOf(BlobInvalidKeyError);
      });
      it("accepts a 1024-byte key and rejects 1025 bytes", async () => {
        const store = await open();
        const ok = `k/${"a".repeat(1022)}`;
        await store.put(ok, new Uint8Array([1]));
        expect((await store.head(ok))?.size).toBe(1);
        await expect(
          store.put(`${ok}a`, new Uint8Array()),
        ).rejects.toBeInstanceOf(BlobInvalidKeyError);
      });
      it("returns empty pages and null cursors for no match", async () => {
        const store = await open();
        expect(await store.list("none/")).toEqual({
          items: [],
          nextCursor: null,
        });
        await store.put("p/a", new Uint8Array());
        expect(await store.list("p/", undefined, 1)).toEqual({
          items: ["p/a"],
          nextCursor: null,
        });
      });
      it("paginates 2500 keys in UTF-8 order with a limit above R2's page size", async () => {
        const store = await open();
        const keys = Array.from(
          { length: 2500 },
          (_, i) => `p/${String(i).padStart(5, "0")}`,
        );
        for (let i = 0; i < keys.length; i += 100)
          await Promise.all(
            keys.slice(i, i + 100).map((k) => store.put(k, new Uint8Array())),
          );
        const all = [];
        let cursor;
        let pages = 0;
        do {
          const page = await store.list("p/", cursor, 1500);
          all.push(...page.items);
          cursor = page.nextCursor ?? undefined;
          pages++;
        } while (cursor);
        expect(all).toEqual(keys);
        expect(pages).toBe(2);
      }, 60_000);
      it("orders non-ASCII keys by UTF-8 bytes across page boundaries", async () => {
        const store = await open();
        // U+FF5E (3 bytes) sorts before U+1F600 (4 bytes) in UTF-8 but after it in UTF-16.
        const keys = [
          "p/😀",
          "p/～",
          "p/é",
          "p/z",
          "p/\u{10000}",
          "p/日本",
          "p/a",
        ];
        for (const key of keys) await store.put(key, new Uint8Array());
        const expected = [...keys].sort((a, b) =>
          Buffer.compare(Buffer.from(a), Buffer.from(b)),
        );
        for (const limit of [1, 2, 3, 100]) {
          const got = [];
          let cursor;
          do {
            const page = await store.list("p/", cursor, limit);
            got.push(...page.items);
            cursor = page.nextCursor ?? undefined;
          } while (cursor);
          expect(got).toEqual(expected);
        }
      });
      it("rejects a cursor from another prefix", async () => {
        const store = await open();
        for (const k of ["a/1", "a/2", "b/1"])
          await store.put(k, new Uint8Array());
        const page = await store.list("a/", undefined, 1);
        await expect(store.list("b/", page.nextCursor)).rejects.toThrow();
      });
      it("reads ranges: past the end, zero length, missing keys and beyond", async () => {
        const store = await open();
        await store.put("r", new TextEncoder().encode("abcdef"));
        expect(
          await text(
            await store.get("r", { range: { offset: 4, length: 100 } }),
          ),
        ).toBe("ef");
        expect(
          await text(await store.get("r", { range: { offset: 0, length: 1 } })),
        ).toBe("a");
        expect(await text(await store.get("r", { range: { offset: 6 } }))).toBe(
          "",
        );
        expect(
          await text(
            await store.get("r", { range: { offset: 99, length: 3 } }),
          ),
        ).toBe("");
        expect(
          await text(await store.get("r", { range: { offset: 2, length: 0 } })),
        ).toBe("");
        expect(
          await store.get("nope", { range: { offset: 0, length: 1 } }),
        ).toBeNull();
        expect(await store.get("nope", { range: { offset: 99 } })).toBeNull();
        expect(
          await store.get("nope", { range: { offset: 0, length: 0 } }),
        ).toBeNull();
        for (const range of [
          { offset: -1 },
          { offset: 1.5 },
          { offset: 0, length: -1 },
        ])
          await expect(store.get("r", { range })).rejects.toBeInstanceOf(
            RangeError,
          );
      });
      it("stores empty bodies as byte arrays and streams, and replaces content type", async () => {
        const store = await open();
        await store.put("e1", new Uint8Array(), { contentType: "text/plain" });
        await store.put("e2", streamOf());
        expect(await store.head("e1")).toEqual({
          size: 0,
          contentType: "text/plain",
        });
        expect((await store.head("e2"))?.size).toBe(0);
        expect(await bytes(await store.get("e2"))).toEqual(new Uint8Array());
        await store.put("e1", new Uint8Array([1]));
        expect((await store.head("e1"))?.size).toBe(1);
      });
      it("rejects size mismatches without storing", async () => {
        const store = await open();
        await expect(
          store.put("m", new Uint8Array(3), { size: 4 }),
        ).rejects.toThrow("Size mismatch");
        await expect(
          store.put("m", streamOf(new Uint8Array(3)), { size: 4 }),
        ).rejects.toThrow("Size mismatch");
        await expect(
          store.put("m", streamOf(new Uint8Array(5)), { size: 4 }),
        ).rejects.toThrow("Size mismatch");
        await expect(
          store.put("m", new Uint8Array(), { size: -1 }),
        ).rejects.toBeInstanceOf(RangeError);
        expect(await store.head("m")).toBeNull();
      });
      it("streams many small chunks and a body exactly one part long", async () => {
        const store = await open();
        const chunks = Array.from({ length: 1000 }, (_, i) =>
          new Uint8Array(100).fill(i % 251),
        );
        await store.put("small", streamOf(...chunks));
        expect((await store.head("small"))?.size).toBe(100_000);
        const exact = new Uint8Array(8 * 1024 * 1024).fill(9);
        await store.put("exact", streamOf(exact));
        expect((await store.head("exact"))?.size).toBe(exact.length);
      }, 60_000);
      it("aborts a multipart upload inside workerd when the stream fails or the size is wrong, keeping the old object", async () => {
        const store = await open();
        await store.put("envelopes/w/keep", new TextEncoder().encode("old"));
        const part = new Uint8Array(8 * 1024 * 1024);
        const failing = () => {
          let sent = 0;
          return new ReadableStream({
            pull(controller) {
              if (sent++ < 2) controller.enqueue(part);
              else controller.error(new Error("boom"));
            },
          });
        };
        const failed = await worker("envelopes/w/keep", {
          method: "PUT",
          body: failing(),
          duplex: "half",
        }).catch(() => undefined);
        if (failed) expect(failed.status).toBeGreaterThanOrEqual(400);
        expect(await text(await store.get("envelopes/w/keep"))).toBe("old");
        const mismatch = await worker("envelopes/w/keep", {
          method: "PUT",
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(part);
              controller.enqueue(part);
              controller.enqueue(new Uint8Array(1));
              controller.close();
            },
          }),
          headers: { "x-size": String(2 * part.length) },
          duplex: "half",
        }).catch(() => undefined);
        // The Worker may answer before the whole body is sent, resetting the connection.
        if (mismatch)
          expect(await mismatch.json()).toMatchObject({
            message: "Size mismatch",
          });
        expect(await text(await store.get("envelopes/w/keep"))).toBe("old");
      });
      it("runs the adapter inside workerd: unknown-length request bodies, multipart, ranges, listing", async () => {
        await clear();
        const big = new Uint8Array(17 * 1024 * 1024);
        for (let i = 0; i < big.length; i += 8191) big[i] = i % 253;
        // A chunked (unknown length) request body forces the adapter's buffered multipart path.
        const put = await worker("envelopes/w/big", {
          method: "PUT",
          body: new ReadableStream({
            start(controller) {
              for (let i = 0; i < big.length; i += 1_000_003)
                controller.enqueue(big.subarray(i, i + 1_000_003));
              controller.close();
            },
          }),
          headers: { "content-type": "application/octet-stream" },
          duplex: "half",
        });
        expect(await put.json()).toEqual({ ok: true });
        const head = await (await worker("envelopes/w/big?head=1")).json();
        expect(head).toEqual({
          size: big.length,
          contentType: "application/octet-stream",
        });
        const full = new Uint8Array(
          await (await worker("envelopes/w/big")).arrayBuffer(),
        );
        expect(full.length).toBe(big.length);
        expect(Buffer.compare(full, big)).toBe(0);
        const range = new Uint8Array(
          await (
            await worker("envelopes/w/big?offset=8388600&length=16")
          ).arrayBuffer(),
        );
        expect(range).toEqual(big.subarray(8388600, 8388616));
        expect((await worker("envelopes/w/none")).status).toBe(404);
        await worker("envelopes/w/%F0%9F%98%80", { method: "PUT", body: "x" });
        await worker("envelopes/w/%EF%BD%9E", { method: "PUT", body: "y" });
        const list = await (
          await worker("list?prefix=envelopes/w/&limit=2")
        ).json();
        expect(list.items).toEqual(["envelopes/w/big", "envelopes/w/～"]);
        const next = await (
          await worker(
            `list?prefix=envelopes/w/&limit=2&cursor=${encodeURIComponent(list.nextCursor)}`,
          )
        ).json();
        expect(next).toEqual({ items: ["envelopes/w/😀"], nextCursor: null });
        const denied = await (
          await worker("zzz/x", { method: "PUT", body: "z" })
        ).json();
        expect(denied.error).toBe("BlobAccessDeniedError");
        await worker("envelopes/w/big", { method: "DELETE" });
        expect((await worker("envelopes/w/big")).status).toBe(404);
        await sleep(0);
      }, 120_000);
    });
  },
);
