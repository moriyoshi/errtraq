// Opt-in: DuckDB (the `avro` extension, `read_avro`) reads the manifests and manifest lists the
// writer produces.
//
//   ERRTRAQ_NATIVE_INTEROP=1 pnpm exec vitest run packages/adapters/archive-iceberg/src/native/interop
//
// Needs the DuckDB `avro` extension (INSTALL avro downloads it once into ERRTRAQ_DUCKDB_HOME, default
// $TMPDIR/errtraq-duckdb-test, so it needs network the first time) and skips otherwise.
// The reverse direction (the reader decodes what DuckDB writes) is in
// `duckdb-written.opt-in.test.ts`.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writeManifest, writeManifestList } from "./manifest.js";

const duck = process.env.ERRTRAQ_NATIVE_INTEROP
  ? await import("@duckdb/node-api").catch(() => undefined)
  : undefined;
let connection:
  | Awaited<ReturnType<NonNullable<typeof duck>["DuckDBConnection"]["create"]>>
  | undefined;
if (duck) {
  try {
    connection = await duck.DuckDBConnection.create();
    // ERRTRAQ_DUCKDB_HOME keeps the extension cache out of the user's home (default: a temp dir).
    const home =
      process.env.ERRTRAQ_DUCKDB_HOME ?? join(tmpdir(), "errtraq-duckdb-test");
    await connection.run(`SET home_directory='${home.replaceAll("'", "''")}'`);
    await connection.run("INSTALL avro");
    await connection.run("LOAD avro");
  } catch (error) {
    console.log(
      `SKIP native interop: DuckDB avro extension unavailable (${String(error)})`,
    );
    connection = undefined;
  }
}
const dir = mkdtempSync(join(tmpdir(), "errtraq-avro-"));
afterAll(() => {
  connection?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

async function rows(sql: string): Promise<Array<Record<string, unknown>>> {
  const reader = await (
    connection as NonNullable<typeof connection>
  ).runAndReadAll(sql);
  return reader.getRowObjectsJson() as Array<Record<string, unknown>>;
}

describe.skipIf(!connection)(
  "DuckDB read_avro reads the native writer's files",
  () => {
    it("reads a v3 manifest", async () => {
      const path = join(dir, "manifest.avro");
      writeFileSync(
        path,
        writeManifest({
          formatVersion: 3,
          content: "data",
          partitionFields: [
            { fieldId: 1000, name: "received_at_day", avroType: "int" },
          ],
          schemaJson: '{"type":"struct","schema-id":0,"fields":[]}',
          schemaId: 0,
          partitionSpecJson: "[]",
          partitionSpecId: 0,
          entries: [
            {
              status: 1,
              snapshotId: 8_000_000_000_000_000_001n,
              sequenceNumber: null,
              fileSequenceNumber: null,
              dataFile: {
                content: 0,
                filePath: "s3://wh/a.parquet",
                fileFormat: "parquet",
                partition: { received_at_day: 20_420 },
                recordCount: 12n,
                fileSizeInBytes: 345n,
                columnSizes: new Map([[1, 10n]]),
                lowerBounds: new Map([[1, new Uint8Array([1, 2])]]),
                splitOffsets: [4n],
                sortOrderId: 0,
                firstRowId: null,
              },
            },
          ],
        }),
      );
      const [row] = await rows(
        `SELECT status, snapshot_id::VARCHAR AS snapshot_id, data_file.file_path AS file_path,
              data_file.record_count::VARCHAR AS record_count,
              data_file.partition.received_at_day AS day,
              data_file.column_sizes[1]::VARCHAR AS size,
              data_file.split_offsets[1]::VARCHAR AS split
         FROM read_avro('${path}')`,
      );
      expect(row).toMatchObject({
        status: 1,
        snapshot_id: "8000000000000000001",
        file_path: "s3://wh/a.parquet",
        record_count: "12",
        day: 20420,
        size: "10",
        split: "4",
      });
    });

    it("reads a v3 manifest list", async () => {
      const path = join(dir, "list.avro");
      writeFileSync(
        path,
        writeManifestList({
          formatVersion: 3,
          snapshotId: 9n,
          sequenceNumber: 2n,
          firstRowId: 100n,
          manifests: [
            {
              manifestPath: "s3://wh/m.avro",
              manifestLength: 1000n,
              partitionSpecId: 0,
              content: 0,
              sequenceNumber: 2n,
              minSequenceNumber: 1n,
              addedSnapshotId: 9n,
              addedFilesCount: 1,
              existingFilesCount: 0,
              deletedFilesCount: 0,
              addedRowsCount: 12n,
              existingRowsCount: 0n,
              deletedRowsCount: 0n,
              partitions: [
                {
                  containsNull: false,
                  lowerBound: new Uint8Array([1, 0, 0, 0]),
                },
              ],
              firstRowId: 100n,
            },
          ],
        }),
      );
      const [row] = await rows(
        `SELECT manifest_path, manifest_length::VARCHAR AS len, added_rows_count::VARCHAR AS rows,
              first_row_id::VARCHAR AS first_row_id, partitions[1].contains_null AS contains_null
         FROM read_avro('${path}')`,
      );
      expect(row).toMatchObject({
        manifest_path: "s3://wh/m.avro",
        len: "1000",
        rows: "12",
        first_row_id: "100",
        contains_null: false,
      });
    });
  },
);
