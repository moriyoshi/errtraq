import type { CreateContext } from "@moriyoshi/errtraq-core";
import { Kysely } from "kysely";
import { mysqlDialect, mysqlStoreDialect } from "./mysql-dialect.js";
import { MYSQL_SECRET_BINDING } from "./mysql-stack.js";
import type { SqlDatabase } from "./schema.js";
import { createSqlStore } from "./store.js";

export { infra, manifest } from "./mysql-stack.js";

export async function create({
  config,
  bindings,
  secretSource,
}: CreateContext) {
  const mode =
    config && typeof config === "object" && "mode" in config
      ? config.mode
      : undefined;
  if (mode !== "secret" && !(mode === undefined && isEmpty(config)))
    throw new Error("Invalid MySQL authentication mode");
  const identifier = bindings[MYSQL_SECRET_BINDING];
  if (typeof identifier !== "string" || !identifier)
    throw new Error("MySQL secret binding is missing");
  if (!secretSource)
    throw new Error(
      "MySQL requires a secret source to resolve its connection string",
    );
  const db: SqlDatabase = new Kysely({
    dialect: mysqlDialect(await secretSource.read(identifier)),
  });
  const store = createSqlStore({ db, dialect: mysqlStoreDialect });
  return Object.assign(store, { close: () => db.destroy() });
}

function isEmpty(config: unknown): boolean {
  return (
    config !== null &&
    typeof config === "object" &&
    Object.keys(config).length === 0
  );
}
