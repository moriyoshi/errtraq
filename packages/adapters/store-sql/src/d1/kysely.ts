import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  SqliteDialect,
} from "kysely";

/** The subset of the Workers D1 binding used by the D1 store. */
export interface D1Result<Row = Record<string, unknown>> {
  results: Row[];
  meta: { changes: number; last_row_id?: number };
}
export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  all<Row = Record<string, unknown>>(): Promise<D1Result<Row>>;
}
export interface D1Binding {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<D1Result[]>;
  exec(sql: string): Promise<unknown>;
}

/** Kysely compiles the shared SQLite queries; multi-call transactions are deliberately refused. */
export class D1Dialect extends SqliteDialect {
  constructor(private readonly binding: D1Binding) {
    super({
      database: () => {
        throw new Error("D1 does not use a SQLite driver");
      },
    });
  }
  override createDriver(): Driver {
    const binding = this.binding;
    const connection: DatabaseConnection = {
      async executeQuery<Row>(query: CompiledQuery): Promise<QueryResult<Row>> {
        const result = await binding
          .prepare(query.sql)
          .bind(...query.parameters)
          .all<Row>();
        return {
          rows: result.results,
          numAffectedRows: BigInt(result.meta.changes),
          ...(result.meta.last_row_id === undefined
            ? {}
            : { insertId: BigInt(result.meta.last_row_id) }),
        };
      },
      async *streamQuery() {
        yield* [];
        throw new Error("D1 streaming queries are not supported");
      },
    };
    const rejectTransaction = async (): Promise<void> => {
      throw new Error(
        "D1 interactive transactions are unsupported; use one batch",
      );
    };
    return {
      async init() {},
      async acquireConnection() {
        return connection;
      },
      beginTransaction: rejectTransaction,
      commitTransaction: rejectTransaction,
      rollbackTransaction: rejectTransaction,
      async releaseConnection() {},
      async destroy() {},
    };
  }
}
