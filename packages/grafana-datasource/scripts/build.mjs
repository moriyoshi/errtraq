// Builds the plugin directory Grafana loads: dist/ with plugin.json, module.js, the logo and the
// backend executables. `--all` builds the backend for every released platform, `--target=os/arch`
// (repeatable) for those named; otherwise the host's and linux of the host's architecture.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch, platform } from "node:os";
import { resolve } from "node:path";

const here = resolve(import.meta.dirname, "..");
const dist = resolve(here, "dist");
const manifest = JSON.parse(
  readFileSync(resolve(here, "package.json"), "utf8"),
);
const version = process.env.ERRTRAQ_PLUGIN_VERSION ?? manifest.version;

function run(command, args, env = {}) {
  const result = spawnSync(command, args, {
    cwd: here,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
run(process.execPath, [
  resolve(here, "node_modules/vite/bin/vite.js"),
  "build",
]);
writeFileSync(
  resolve(dist, "plugin.json"),
  readFileSync(resolve(here, "src/plugin.json"), "utf8")
    .replace("%VERSION%", version)
    .replace("%TODAY%", new Date().toISOString().slice(0, 10)),
);
cpSync(resolve(here, "src/img"), resolve(dist, "img"), { recursive: true });
// The plugin ships on its own (a zip, or a directory in Grafana), so it carries the licence.
cpSync(resolve(here, "../../LICENSE"), resolve(dist, "LICENSE"));

const goArch = { x64: "amd64", arm64: "arm64" }[arch()] ?? arch();
const named = process.argv
  .filter((a) => a.startsWith("--target="))
  .map((a) => a.slice("--target=".length).split("/"));
const targets = process.argv.includes("--all")
  ? [
      ["linux", "amd64"],
      ["linux", "arm64"],
      ["darwin", "amd64"],
      ["darwin", "arm64"],
    ]
  : named.length
    ? named
    : [...new Set([`linux/${goArch}`, `${platform()}/${goArch}`])].map((t) =>
        t.split("/"),
      );
for (const [os, cpu] of targets)
  run(
    "go",
    [
      "build",
      "-trimpath",
      "-ldflags",
      "-s -w",
      "-o",
      `dist/gpx_errtraq_${os}_${cpu}`,
      "./pkg",
    ],
    { GOOS: os, GOARCH: cpu, CGO_ENABLED: "0" },
  );
// `--zip`: the release archive Grafana's plugin installer takes, with the plugin under a folder
// named by its id (grafana cli --pluginUrl, or unzip into the plugins directory).
const plugin = JSON.parse(
  readFileSync(resolve(here, "src/plugin.json"), "utf8"),
).id;
if (process.argv.includes("--zip")) {
  const stage = resolve(here, "release");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  cpSync(dist, resolve(stage, plugin), { recursive: true });
  const archive = `${plugin}-${version}.zip`;
  const zip = spawnSync("zip", ["-qr", archive, plugin], {
    cwd: stage,
    stdio: "inherit",
  });
  if (zip.status !== 0) process.exit(zip.status ?? 1);
  console.log(`Packed ${resolve(stage, archive)}`);
}
console.log(
  `Built ${dist} (version ${version}, ${targets.map((t) => t.join("_")).join(", ")})`,
);
