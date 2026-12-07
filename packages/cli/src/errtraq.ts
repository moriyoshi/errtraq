#!/usr/bin/env node
/**
 * The `errtraq` command. A stack file imports the adapters installed in its project and must load
 * the same `@moriyoshi/errtraq-core` as the CLI, so an `errtraq` installed elsewhere (globally)
 * hands the command to the CLI installed in the project of the working directory, when there is
 * one. That CLI's own `errtraq` finds itself and runs.
 */
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { projectCli } from "./project-cli.js";

const own = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
const local = projectCli(process.cwd());
await import(
  local && local.directory !== own ? pathToFileURL(local.bin).href : "./bin.js"
);
