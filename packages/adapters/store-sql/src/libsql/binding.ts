import type { D1Binding, D1Result, D1Statement } from "../d1/kysely.js";

/** The subset of a `@libsql/client` `Client` the executor uses (structural, so both builds fit). */
export interface LibsqlResultSet {
  columns: readonly string[];
  rows: ReadonlyArray<ArrayLike<unknown>>;
  rowsAffected: number;
  lastInsertRowid?: bigint | undefined;
}
export type LibsqlValue =
  | null
  | string
  | number
  | bigint
  | boolean
  | ArrayBuffer
  | Uint8Array
  | Date;
export interface LibsqlStatement {
  sql: string;
  args: LibsqlValue[];
}
export interface LibsqlClientLike {
  execute(statement: LibsqlStatement): Promise<LibsqlResultSet>;
  batch(
    statements: LibsqlStatement[],
    mode: "write",
  ): Promise<LibsqlResultSet[]>;
  executeMultiple(sql: string): Promise<void>;
}

function toResult<Row>(result: LibsqlResultSet): D1Result<Row> {
  const results = result.rows.map((row) =>
    Object.fromEntries(result.columns.map((name, i) => [name, row[i]])),
  ) as Row[];
  return {
    results,
    meta: {
      changes: result.rowsAffected,
      ...(result.lastInsertRowid === undefined
        ? {}
        : { last_row_id: Number(result.lastInsertRowid) }),
    },
  };
}

class Statement implements D1Statement {
  constructor(
    readonly client: LibsqlClientLike,
    readonly sql: string,
    readonly args: LibsqlValue[] = [],
  ) {}
  bind(...values: unknown[]): D1Statement {
    return new Statement(this.client, this.sql, values as LibsqlValue[]);
  }
  async all<Row = Record<string, unknown>>(): Promise<D1Result<Row>> {
    return toResult<Row>(
      await this.client.execute({ sql: this.sql, args: this.args }),
    );
  }
}

/**
 * Adapt a libSQL client to the executor the D1 store runs on. `batch` is one `write` batch: the
 * statements run in one transaction on the server, in order, and the first failure rolls all of it
 * back, the same all-or-nothing contract as `D1Database.batch`. There is no interactive
 * transaction, as on D1.
 */
export function libsqlBinding(client: LibsqlClientLike): D1Binding {
  return {
    prepare: (sql) => new Statement(client, sql),
    async batch(statements) {
      const results = await client.batch(
        statements.map((statement) => {
          if (!(statement instanceof Statement))
            throw new TypeError("Statement was not prepared by this binding");
          return { sql: statement.sql, args: statement.args };
        }),
        "write",
      );
      return results.map((result) => toResult(result));
    },
    async exec(sql) {
      await client.executeMultiple(sql);
    },
  };
}
