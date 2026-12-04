import { expect, it } from "vitest";
import { iamTokenAuthPlugins, MysqlTokenError } from "./mysql-auth.js";

const answer = (
  plugins: ReturnType<typeof iamTokenAuthPlugins>,
  data = Buffer.alloc(0),
) => {
  const plugin = plugins.mysql_clear_password;
  if (!plugin) throw new Error("Expected the clear-password plugin");
  return plugin({ connection: {} as never, command: "" as never })(data);
};

it("answers the clear-password request with a fresh token and a NUL", async () => {
  let n = 0;
  const plugins = iamTokenAuthPlugins(async () => `token-${++n}`, "cloudsql");
  expect(Object.keys(plugins)).toEqual(["mysql_clear_password"]);
  expect(await answer(plugins)).toEqual(Buffer.from("token-1\0"));
  expect(await answer(plugins)).toEqual(Buffer.from("token-2\0"));
});

it("refuses to send anything when the token is missing, empty, not a string or has a NUL", async () => {
  for (const bad of [undefined, null, "", 0, "a\0b", {}]) {
    const error = await Promise.resolve(
      answer(iamTokenAuthPlugins(async () => bad as never, "cloudsql")),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MysqlTokenError);
  }
});

it("hides the token source's error text, which can carry credentials", async () => {
  const error = await Promise.resolve(
    answer(
      iamTokenAuthPlugins(async () => {
        throw new Error("secret-bearer-xyz");
      }, "cloudsql"),
    ),
  ).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MysqlTokenError);
  expect((error as Error).message).toBe(
    "Unable to obtain a Cloud SQL login token",
  );
  expect(String(error)).not.toContain("secret-bearer-xyz");
});
