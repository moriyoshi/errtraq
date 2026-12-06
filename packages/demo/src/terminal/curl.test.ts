import { beforeEach, describe, expect, it } from "vitest";
import type { DemoBackend } from "../backend";
import { createStubBackend } from "../dev/stub-backend";
import { ShellSession } from "./session";

const BASE = "https://errtraq.test/demo";
interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}
let seen: Seen[];
let session: ShellSession;

/** An echo backend: records the request and answers by path. */
async function fixture(): Promise<DemoBackend> {
  const real = await createStubBackend({ baseUrl: BASE });
  return {
    ...real,
    async fetch(request: Request) {
      const { pathname } = new URL(request.url);
      seen.push({
        method: request.method,
        url: request.url,
        headers: Object.fromEntries(request.headers),
        body: await request.clone().text(),
      });
      if (pathname.endsWith("/missing"))
        return Response.json({ detail: "Not found." }, { status: 404 });
      if (pathname.endsWith("/text"))
        return new Response("one\ntwo\nthree\n", {
          headers: { "content-type": "text/plain" },
        });
      if (pathname.endsWith("/empty"))
        return new Response(null, { status: 204 });
      return real.fetch(request);
    },
  };
}

beforeEach(async () => {
  seen = [];
  session = new ShellSession(await fixture());
});

const run = (line: string) => session.run(line);

describe("curl", () => {
  it("GETs the API with a header and prints the body", async () => {
    const result = await run(
      `curl -s -H "authorization: Bearer $ERRTRAQ_TOKEN" $ERRTRAQ_URL/api/0/`,
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).user.id).toBe("demo");
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.headers.authorization).toBe(
      `Bearer ${(await run("echo $ERRTRAQ_TOKEN")).stdout.trim()}`,
    );
  });

  it("-w '%{http_code}' prints the status after the body", async () => {
    const ok = await run(
      `curl -s -o /dev/null -w '%{http_code}' $ERRTRAQ_URL/text`,
    );
    expect(ok.stdout).toBe("200");
    const missing = await run(
      `curl -s -o /dev/null -w '%{http_code}\\n' $ERRTRAQ_URL/missing`,
    );
    expect(missing.stdout).toBe("404\n");
    expect(missing.exitCode).toBe(0);
    const both = await run(
      `curl -s -w '[%{http_code} %{content_type} %{size_download}]' $ERRTRAQ_URL/text`,
    );
    expect(both.stdout).toBe("one\ntwo\nthree\n[200 text/plain 14]");
  });

  it("pipes into grep and head", async () => {
    expect((await run(`curl -s $ERRTRAQ_URL/text | grep t`)).stdout).toBe(
      "two\nthree\n",
    );
    expect((await run(`curl -s $ERRTRAQ_URL/text | head -n 1`)).stdout).toBe(
      "one\n",
    );
    expect((await run(`curl -s $ERRTRAQ_URL/text | head -c 5`)).stdout).toBe(
      "one\nt",
    );
  });

  it("-f fails with exit 22, no body, and the message unless silent", async () => {
    const loud = await run(`curl -f $ERRTRAQ_URL/missing`);
    expect(loud.exitCode).toBe(22);
    expect(loud.stdout).toBe("");
    expect(loud.stderr).toBe(
      "curl: (22) The requested URL returned error: 404\n",
    );
    const quiet = await run(`curl -sf $ERRTRAQ_URL/missing`);
    expect(quiet.exitCode).toBe(22);
    expect(quiet.stderr).toBe("");
    const shown = await run(`curl -sSf $ERRTRAQ_URL/missing`);
    expect(shown.stderr).toBe(
      "curl: (22) The requested URL returned error: 404\n",
    );
    expect((await run(`curl -s $ERRTRAQ_URL/missing`)).stdout).toContain(
      "Not found.",
    );
    expect(
      (await run(`curl -s --fail-with-body $ERRTRAQ_URL/missing`)).stdout,
    ).toContain("Not found.");
    expect(
      (await run(`curl -sf -w '%{http_code}' $ERRTRAQ_URL/missing`)).stdout,
    ).toBe("404");
  });

  it("posts data: -d, --data-raw, --data-binary, @file and @- stdin", async () => {
    await run(`curl -s -d 'a=1' -d 'b=2' $ERRTRAQ_URL/x`);
    expect(seen[0]).toMatchObject({ method: "POST", body: "a=1&b=2" });
    expect(seen[0]?.headers["content-type"]).toBe(
      "application/x-www-form-urlencoded",
    );

    await run(
      `curl -s -X PUT -H 'content-type: application/json' --data-raw '{"@":"literal"}' $ERRTRAQ_URL/x`,
    );
    expect(seen[1]).toMatchObject({ method: "PUT", body: '{"@":"literal"}' });
    expect(seen[1]?.headers["content-type"]).toBe("application/json");

    await run(`printf 'line1\\nline2\\n' > /tmp/body.txt`);
    await run(`curl -s -d @/tmp/body.txt $ERRTRAQ_URL/x`);
    expect(seen[2]?.body).toBe("line1line2");
    await run(`curl -s --data-binary @/tmp/body.txt $ERRTRAQ_URL/x`);
    expect(seen[3]?.body).toBe("line1\nline2\n");
    await run(`echo '{"k":"é"}' | curl -s --data-binary @- $ERRTRAQ_URL/x`);
    expect(seen[4]?.body).toBe('{"k":"é"}\n');
    const missing = await run(`curl -s -d @/tmp/none $ERRTRAQ_URL/x`);
    expect(missing.exitCode).toBe(26);
  });

  it("-X overrides the method, clustered short options work", async () => {
    await run(`curl -sSXDELETE $ERRTRAQ_URL/x`);
    expect(seen[0]?.method).toBe("DELETE");
    await run(`curl -s -XPATCH -d@- $ERRTRAQ_URL/x <<< body`);
    expect(seen[1]).toMatchObject({ method: "PATCH" });
    await run(`curl -s --request=POST $ERRTRAQ_URL/x`);
    expect(seen[2]?.method).toBe("POST");
  });

  it("-i includes the response headers, -I sends HEAD and prints them only", async () => {
    const include = await run(`curl -si $ERRTRAQ_URL/text`);
    expect(include.stdout.startsWith("HTTP/1.1 200 OK\r\n")).toBe(true);
    expect(include.stdout).toContain(
      "content-type: text/plain\r\n\r\none\ntwo",
    );
    const head = await run(`curl -sI $ERRTRAQ_URL/text`);
    expect(seen.at(-1)?.method).toBe("HEAD");
    expect(head.stdout.startsWith("HTTP/1.1 200 OK\r\n")).toBe(true);
    expect(head.stdout).not.toContain("one");
    const none = await run(`curl -si $ERRTRAQ_URL/empty`);
    expect(none.stdout).toBe("HTTP/1.1 204 No Content\r\n\r\n");
  });

  it("-o writes a file instead of stdout; -o - and /dev/null", async () => {
    const result = await run(`curl -s -o /tmp/out.txt $ERRTRAQ_URL/text`);
    expect(result.stdout).toBe("");
    expect((await run("cat /tmp/out.txt")).stdout).toBe("one\ntwo\nthree\n");
    expect((await run(`curl -s -o - $ERRTRAQ_URL/text`)).stdout).toBe(
      "one\ntwo\nthree\n",
    );
    expect(
      (await run(`cd /tmp && curl -sO $ERRTRAQ_URL/text && cat text`)).stdout,
    ).toBe("one\ntwo\nthree\n");
  });

  it("-v prints the request and response headers on stderr", async () => {
    const result = await run(`curl -sv -H 'x-test: 1' $ERRTRAQ_URL/text`);
    expect(result.stdout).toBe("one\ntwo\nthree\n");
    expect(result.stderr).toContain("> GET /demo/text HTTP/1.1");
    expect(result.stderr).toContain("> Host: errtraq.test");
    expect(result.stderr).toContain("> x-test: 1");
    expect(result.stderr).toContain("< HTTP/1.1 200 OK");
    expect(result.stderr).toContain("< content-type: text/plain");
  });

  it("accepts -L and --compressed as no-ops", async () => {
    expect((await run(`curl -sL --compressed $ERRTRAQ_URL/text`)).stdout).toBe(
      "one\ntwo\nthree\n",
    );
  });

  it("refuses everything outside $ERRTRAQ_URL with exit 6", async () => {
    const result = await run(`curl https://api.github.com/zen`);
    expect(result).toMatchObject({
      exitCode: 6,
      stdout: "",
      stderr: "curl: (6) the demo has no network: api.github.com\n",
    });
    expect((await run(`curl -s https://example.com`)).stderr).toBe("");
    expect((await run(`curl -s https://example.com`)).exitCode).toBe(6);
    expect((await run(`curl -sS example.org:8080/x`)).stderr).toBe(
      "curl: (6) the demo has no network: example.org:8080\n",
    );
    // Same origin but outside the demo's path, and a look-alike prefix
    expect((await run(`curl -s https://errtraq.test/other`)).exitCode).toBe(6);
    expect((await run(`curl -s https://errtraq.test/demox/api`)).exitCode).toBe(
      6,
    );
    expect(seen).toHaveLength(0);
  });

  it("reports usage errors", async () => {
    expect((await run("curl")).exitCode).toBe(2);
    const unknown = await run("curl --nope $ERRTRAQ_URL");
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain("option --nope: is unknown");
    expect((await run("curl -X")).stderr).toContain(
      "option -X: requires parameter",
    );
  });

  it("posts an envelope through the real stub ingest and the issue shows up", async () => {
    const envelope = [
      '{"event_id":"fc6d8c0c43fc4630ad850ee518f1b9d0"}',
      '{"type":"event"}',
      '{"message":"hello from the terminal","level":"info"}',
    ].join("\\n");
    const post = await run(
      `printf '${envelope}\\n' | curl -s -X POST "$ERRTRAQ_URL/api/1/envelope/" --data-binary @-`,
    );
    expect(post.exitCode).toBe(0);
    expect(JSON.parse(post.stdout).id).toMatch(/^[0-9a-f]{32}$/);
    const issues = await run(
      `curl -s -H "authorization: Bearer $ERRTRAQ_TOKEN" $ERRTRAQ_URL/api/0/projects/default/default/issues/`,
    );
    expect(JSON.parse(issues.stdout)[0].title).toBe("hello from the terminal");
    const status = await run(
      `curl -s -o /dev/null -w '%{http_code}' $ERRTRAQ_URL/api/0/projects/default/default/issues/`,
    );
    expect(status.stdout).toBe("401");
  });
});
