#!/usr/bin/env node
// The scrub checker of section 3.4 of .agents-docs/ALB_B_RUN_PLAN.md: scans candidate capture files against the
// deny patterns and the run's own values, and exits non-zero on any hit. It reports the rule, the file and the
// line only, never the text that matched (the files are candidates for the repository, and the values it
// compares against are the owner's).
//
//   node check-clean.mjs [--secret-file PATH]... [--env NAME]... FILE...
//
// Run values come from the environment: every ALB_* and POOL_* variable, AWS_REGION and GRANT_SUB, plus any
// --env NAME. Values shorter than 4 characters are skipped (their names are listed, so a short value is
// visible without being echoed). A --secret-file (the cookie file, the user sub) is compared as a whole and
// token by token (tokens of 8 or more characters).
import { readFileSync } from "node:fs";
import { scan } from "./lambda/patterns.mjs";

const MIN_VALUE = 4;
const MIN_TOKEN = 8;

/** The run's values to look for: `[{ name, value }]`. Never printed. */
export function runValues(env, extraNames = []) {
  const names = new Set([
    ...Object.keys(env).filter((name) => /^(?:ALB|POOL)_/.test(name)),
    "AWS_REGION",
    "GRANT_SUB",
    ...extraNames,
  ]);
  const values = [];
  const skipped = [];
  for (const name of names) {
    const value = env[name];
    if (value === undefined || value === "") continue;
    if (value.length < MIN_VALUE) skipped.push(name);
    else values.push({ name, value });
  }
  return { values, skipped };
}

/**
 * The values in a secret file that are distinctive enough to look for: the value column of a Netscape cookie
 * file, the part after the first `=` of a `name=value` line (cookie names are kept in captures, so they are
 * not secrets), or the whole line otherwise (the user sub). Values of 8 or more characters, and the whole
 * value of any length of 4 or more when it is a single line.
 */
export function secretTokens(content) {
  const out = new Set();
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^#(?!HttpOnly_)/.test(line));
  for (const line of lines) {
    const fields = line.split("\t");
    const value =
      fields.length >= 7
        ? fields[6]
        : line.includes("=")
          ? line.slice(line.indexOf("=") + 1)
          : line;
    for (const part of [value, ...value.split(/[\s;,"']+/)]) {
      const token = part.trim();
      if (
        token.length >= MIN_TOKEN ||
        (lines.length === 1 && token.length >= MIN_VALUE)
      )
        out.add(token);
    }
  }
  return [...out];
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** Hits as `{ rule, line }`: the static deny rules, then the run values and secret tokens. */
export function checkText(text, { values = [], secrets = [] } = {}) {
  const hits = scan(text).map((hit) => ({
    rule: hit.rule,
    line: lineOf(text, hit.index),
  }));
  const lower = text.toLowerCase();
  for (const { name, value } of values) {
    for (const needle of new Set([value, value.toLowerCase()])) {
      const index = lower.indexOf(needle.toLowerCase());
      if (index >= 0) {
        hits.push({ rule: `run-value:${name}`, line: lineOf(text, index) });
        break;
      }
    }
  }
  for (const [at, token] of secrets.entries()) {
    const index = text.indexOf(token);
    if (index >= 0)
      hits.push({ rule: `secret-file-token:${at}`, line: lineOf(text, index) });
  }
  return hits;
}

function main(argv) {
  const files = [];
  const secretFiles = [];
  const extra = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--secret-file") secretFiles.push(argv[++i]);
    else if (argv[i] === "--env") extra.push(argv[++i]);
    else files.push(argv[i]);
  }
  if (files.length === 0 || [...secretFiles, ...extra].some((v) => !v)) {
    console.error(
      "usage: check-clean.mjs [--secret-file PATH]... [--env NAME]... FILE...",
    );
    return 2;
  }
  const { values, skipped } = runValues(process.env, extra);
  let secrets = [];
  try {
    secrets = secretFiles.flatMap((path) =>
      secretTokens(readFileSync(path, "utf8")),
    );
  } catch {
    console.error("cannot read a secret file");
    return 2;
  }
  if (skipped.length > 0)
    console.error(
      `skipped (value under ${MIN_VALUE} characters): ${skipped.join(", ")}`,
    );
  let dirty = 0;
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      console.error(`${file}: cannot read`);
      return 2;
    }
    const hits = checkText(text, { values, secrets });
    for (const hit of hits) console.log(`${file}:${hit.line}: ${hit.rule}`);
    if (hits.length > 0) dirty++;
    else console.log(`${file}: clean`);
  }
  return dirty > 0 ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`)
  process.exitCode = main(process.argv.slice(2));
