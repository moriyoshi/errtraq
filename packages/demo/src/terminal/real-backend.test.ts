import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBackend, type DemoBackend } from "../backend";
import { ShellSession } from "./session";

let backend: DemoBackend;
let session: ShellSession;
beforeAll(async () => {
  backend = await createBackend({ baseUrl: "https://errtraq.test/demo" });
  session = new ShellSession(backend);
});
afterAll(() => backend.stop());

describe("the terminal against the in-memory Errtraq", () => {
  it("lists the seeded issues with curl", async () => {
    const result = await session.run(
      `curl -s -H "authorization: Bearer $ERRTRAQ_TOKEN" $ERRTRAQ_URL/api/0/projects/default/default/issues/`,
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).length).toBeGreaterThan(3);
    expect(
      (
        await session.run(
          `curl -s -o /dev/null -w '%{http_code}' $ERRTRAQ_URL/api/0/`,
        )
      ).stdout,
    ).toBe("401");
  });

  it("mints a token the API accepts", async () => {
    const minted = await session.run(
      "TOKEN=$(errtraq token mint --key ~/.errtraq/keys/errtraq-private.jwk --stack ~/stack.ts --org default 2>/dev/null); curl -s -o /dev/null -w '%{http_code}' -H \"authorization: Bearer $TOKEN\" $ERRTRAQ_URL/api/0/organizations/",
    );
    expect(minted.stdout).toBe("200");
  });

  it("sets and shows project rate limits on the store", async () => {
    const set = await session.run(
      "errtraq project rate-limits --stack ~/stack.ts --org default --project default --issue-events 50",
    );
    expect(set.stderr).toBe("");
    expect(set.stdout).toBe(
      "issue events per window: 50\nnew issues per window: stack limit\n",
    );
    const cleared = await session.run(
      "errtraq project rate-limits --stack ~/stack.ts --org default --project default --issue-events none",
    );
    expect(cleared.stdout).toContain("issue events per window: stack limit");
  });
});
