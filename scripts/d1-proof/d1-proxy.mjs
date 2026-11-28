import { Miniflare } from "miniflare";

// All commands are executed in workerd against one local D1 binding. In particular, a batch
// is sent as one request and passed to env.DB.batch exactly once.
const worker = `export default { async fetch(req, env) {
  try {
    const message = await req.json();
    if (message.kind === 'exec') return Response.json(await env.DB.exec(message.sql));
    const statements = message.statements.map(({sql,values}) => env.DB.prepare(sql).bind(...values));
    if (message.kind === 'batch') return Response.json(await env.DB.batch(statements));
    return Response.json(await statements[0].all());
  } catch (error) { return Response.json({error: String(error)}, {status: 500}); }
}}`;

export function createD1Proxy() {
  const batches = [];
  const miniflare = new Miniflare({
    modules: true,
    script: worker,
    compatibilityDate: "2026-01-01",
    cf: false,
    d1Databases: { DB: "12345678-1234-1234-1234-123456789012" },
  });
  async function call(message) {
    const response = await miniflare.dispatchFetch("http://localhost/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  }
  function statement(sql, values = []) {
    return {
      sql,
      values,
      bind(...next) {
        return statement(sql, next);
      },
      async all() {
        return call({ kind: "single", statements: [{ sql, values }] });
      },
      async run() {
        return this.all();
      },
      async first(column) {
        const row = (await this.all()).results[0] ?? null;
        if (column === undefined || row === null) return row;
        if (!Object.hasOwn(row, column))
          throw new Error(`Missing column ${column}`);
        return row[column];
      },
      async raw(options) {
        const rows = (await this.all()).results;
        if (!rows.length) return [];
        const columns = Object.keys(rows[0]);
        const values = rows.map((row) => columns.map((column) => row[column]));
        return options?.columnNames ? [columns, ...values] : values;
      },
    };
  }
  return {
    prepare: statement,
    batch: (statements) => {
      const operations = statements.map(({ sql, values }) => ({ sql, values }));
      batches.push(operations);
      return call({ kind: "batch", statements: operations });
    },
    exec: (sql) => call({ kind: "exec", sql }),
    dispose: () => miniflare.dispose(),
    batches,
  };
}
