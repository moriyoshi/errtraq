import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { projectCli } from "./project-cli.js";

let scratch: string | undefined;
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe("projectCli: the CLI a global errtraq hands the command to", () => {
  it("finds the nearest project's CLI and its errtraq program, walking up", async () => {
    const repo = resolve(import.meta.dirname, "../../..");
    await mkdir(join(repo, ".agents-workspace/tmp"), { recursive: true });
    scratch = await mkdtemp(join(repo, ".agents-workspace/tmp/project-cli-"));
    const cli = join(scratch, "node_modules/@moriyoshi/errtraq-cli");
    await mkdir(cli, { recursive: true });
    await writeFile(
      join(cli, "package.json"),
      JSON.stringify({ bin: { errtraq: "./dist/errtraq.js" } }),
    );
    await mkdir(join(scratch, "stacks"));
    expect(projectCli(join(scratch, "stacks"))).toEqual({
      directory: cli,
      bin: join(cli, "dist/errtraq.js"),
    });
  });

  it("is undefined outside any project with the CLI", () => {
    expect(projectCli("/")).toBeUndefined();
  });
});
