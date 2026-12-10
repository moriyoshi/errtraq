// Auth-mode negative checks, run in the runner container after bootstrap.mjs (compose.auth.yaml).
// Emits `RESULT {json}` lines like spike.mjs (question Q7).
import { CLIENTS, errText, fetchToken, LK, record, session } from "./lib.mjs";

const status = async (headers) =>
  (await fetch(`${LK}/catalog/v1/config?warehouse=errtraq`, { headers }))
    .status;
const check = async (name, fn) => {
  try {
    const result = await fn();
    record("Q7", name, result === true, result === true ? "" : result);
  } catch (e) {
    record("Q7", name, false, errText(e));
  }
};

await check("catalog request without a token is 401", async () => {
  const s = await status({});
  return s === 401 ? true : `status ${s}`;
});
await check("catalog request with a garbage token is 401", async () => {
  const s = await status({ authorization: "Bearer not-a-token" });
  return s === 401 ? true : `status ${s}`;
});
await check("token without the lakekeeper audience is 401", async () => {
  const token = await fetchToken(CLIENTS.noAudience);
  const s = await status({ authorization: `Bearer ${token}` });
  return s === 401 ? true : `status ${s}`;
});
await check("token with the lakekeeper audience is 200", async () => {
  const token = await fetchToken(CLIENTS.archive);
  const s = await status({ authorization: `Bearer ${token}` });
  return s === 200 ? true : `status ${s}`;
});
await check("management API without a token is 401", async () => {
  const s = (await fetch(`${LK}/management/v1/warehouse`)).status;
  return s === 401 ? true : `status ${s}`;
});
await check("DuckDB attach with a wrong client secret fails", async () => {
  const bad = await session({ attach: false });
  try {
    await bad.run(
      `CREATE OR REPLACE SECRET errtraq_iceberg (TYPE iceberg, CLIENT_ID '${CLIENTS.archive.id}', CLIENT_SECRET 'wrong', OAUTH2_SERVER_URI '${process.env.KEYCLOAK_URL ?? "http://keycloak:8080"}/realms/errtraq/protocol/openid-connect/token', OAUTH2_SCOPE 'openid')`,
    );
    return "secret creation unexpectedly succeeded";
  } catch {
    return true;
  } finally {
    bad.close();
  }
});
console.log("AUTH_CHECKS_DONE");
