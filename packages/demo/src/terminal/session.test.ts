import { beforeAll, describe, expect, it } from "vitest";
import type { DemoBackend } from "../backend";
import { createStubBackend } from "../dev/stub-backend";
import { ShellSession } from "./session";

let backend: DemoBackend;
beforeAll(async () => {
  backend = await createStubBackend({ baseUrl: "https://errtraq.test/demo" });
});

describe("ShellSession", () => {
  it("starts in the home directory with the demo environment and files", async () => {
    const session = new ShellSession(backend);
    expect(session.prompt()).toBe("user@errtraq-demo:~$ ");
    const ls = await session.run("ls -A ~");
    expect(ls.stdout.split("\n")).toEqual(
      expect.arrayContaining([".errtraq", "README", "stack.ts"]),
    );
    expect((await session.run("echo $ERRTRAQ_URL")).stdout).toBe(
      "https://errtraq.test/demo\n",
    );
    expect((await session.run("echo $ERRTRAQ_DSN")).stdout).toBe(
      `${backend.dsn}\n`,
    );
    expect((await session.run("echo $ERRTRAQ_TOKEN")).stdout).toBe(
      `${backend.token}\n`,
    );
    const readme = await session.run("cat ~/README");
    expect(readme.stdout).toContain("Four steps");
    expect(readme.stdout).toContain("https://errtraq.test/demo");
  });

  it("keeps exported variables and the working directory between lines", async () => {
    const session = new ShellSession(backend);
    await session.run("export X=1; echo $X");
    expect((await session.run("echo $X")).stdout).toBe("1\n");
    await session.run("unset X");
    expect((await session.run("echo [$X]")).stdout).toBe("[]\n");
    expect((await session.run("cd /tmp && pwd")).stdout).toBe("/tmp\n");
    expect(session.currentDirectory).toBe("/tmp");
    expect(session.prompt()).toBe("user@errtraq-demo:/tmp$ ");
    expect((await session.run("pwd")).stdout).toBe("/tmp\n");
    await session.run("cd ~/.errtraq && pwd");
    expect(session.prompt()).toBe("user@errtraq-demo:~/.errtraq$ ");
    await session.run("cd");
    expect(session.prompt()).toBe("user@errtraq-demo:~$ ");
  });

  it("does not start with a failing cd changing the directory, and tracks $?", async () => {
    const session = new ShellSession(backend);
    const failed = await session.run("cd /nope");
    expect(failed.exitCode).not.toBe(0);
    expect(session.currentDirectory).toBe("/home/user");
    expect(session.lastExitCode).toBe(failed.exitCode);
    await session.run("true");
    expect(session.lastExitCode).toBe(0);
  });

  it("writes files that later lines see", async () => {
    const session = new ShellSession(backend);
    await session.run("echo hello > /tmp/a.txt");
    expect((await session.run("cat /tmp/a.txt")).stdout).toBe("hello\n");
  });

  it("answers help and clear itself", async () => {
    const session = new ShellSession(backend);
    expect((await session.run("help")).stdout).toContain("errtraq token mint");
    expect((await session.run("clear")).clear).toBe(true);
    expect((await session.run("   ")).stdout).toBe("");
  });

  it("reports a missing command like bash", async () => {
    const session = new ShellSession(backend);
    const result = await session.run("nosuchthing");
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain("command not found");
  });

  it("keeps the private key at mode 0600", async () => {
    const session = new ShellSession(backend);
    const stat = await session.bash.fs.stat(
      "/home/user/.errtraq/keys/errtraq-private.jwk",
    );
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("has no real network: curl to another host fails with exit 6", async () => {
    const session = new ShellSession(backend);
    const result = await session.run("curl https://example.com/");
    expect(result.exitCode).toBe(6);
    expect(result.stderr).toBe(
      "curl: (6) the demo has no network: example.com\n",
    );
  });

  it("stops a line that was cancelled", async () => {
    const session = new ShellSession(backend);
    const running = session.run("while true; do sleep 0.01; done");
    // Cancel until it stops: the line may not have started when the first request arrives.
    const timer = setInterval(() => session.cancel(), 20);
    const result = await running.finally(() => clearInterval(timer));
    expect(result.exitCode).not.toBe(0);
  });
});
