import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

// Opt-in lane (`pnpm test:mysql`): the SQL store (and the per-role users' grants: IAM modes and `secret` mode) against MySQL 8.4 and
// the `lts` tag, each in a throwaway container on a random loopback port. `pnpm test:mysql 8.4` or `... lts` runs one.
// Skips, exit 0, when Docker is unavailable or an image is absent and cannot be pulled.
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" });
if (docker("info").status !== 0) {
  console.log("SKIP: Docker is unavailable; MySQL integration tests not run");
  process.exit(0);
}
// Pinned by digest (the multi-arch index); the tag is only a label for the reader.
const images = {
  8.4: "mysql:8.4@sha256:8c233bad33d520a7aae1c1e619c3a9775f4a1ba2d463d692fada04ec7f40be00",
  lts: "mysql:lts@sha256:1f2ca53a9e94ff9f1f313099fa7dc7fb2f72e180ca5b2ef83574031e451bbbf1",
};
const wanted = process.argv.slice(2).filter((arg) => arg !== "--");
const versions = wanted.length ? wanted : Object.keys(images);
for (const version of versions)
  if (!images[version]) throw new Error(`Unknown MySQL version ${version}`);
const password = "errtraq-test";
for (const version of versions) {
  const image = images[version];
  if (docker("image", "inspect", image).status !== 0) {
    const pull = docker("pull", image);
    if (pull.status !== 0) {
      console.log(
        `SKIP: the MySQL ${version} image is absent and cannot be pulled: ${pull.stderr.trim()}`,
      );
      continue;
    }
  }
  const created = docker(
    "run",
    "-d",
    "--rm",
    "-e",
    `MYSQL_ROOT_PASSWORD=${password}`,
    "-p",
    "127.0.0.1::3306",
    "--tmpfs",
    "/var/lib/mysql",
    image,
    "--skip-log-bin",
    "--innodb-flush-log-at-trx-commit=2",
    "--max-connections=500",
  );
  if (created.status !== 0) {
    console.log(
      `SKIP: cannot start MySQL ${version}: ${created.stderr.trim()}`,
    );
    continue;
  }
  const id = created.stdout.trim();
  try {
    let ready = false;
    // Over TCP, so the temporary bootstrap server (socket only) does not count as ready.
    for (let attempt = 0; attempt < 120; attempt++) {
      const ping = docker(
        "exec",
        id,
        "mysql",
        "-uroot",
        `-p${password}`,
        "-h127.0.0.1",
        "-e",
        "select 1",
      );
      if (ping.status === 0) {
        ready = true;
        break;
      }
      await sleep(1000);
    }
    if (!ready) throw new Error(`MySQL ${version} did not become ready`);
    const port = docker("port", id, "3306/tcp")
      .stdout.trim()
      .match(/:(\d+)$/)?.[1];
    if (!port) throw new Error("MySQL loopback port missing");
    console.log(`MySQL ${version} (${image})`);
    const result = spawnSync(
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        "packages/adapters/store-sql/src/mysql.integration.test.ts",
        "packages/adapters/store-sql/src/mysql-iam-roles.integration.test.ts",
        "packages/adapters/store-sql/src/mysql-secret-roles.integration.test.ts",
      ],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          ERRTRAQ_TEST_MYSQL: `mysql://root:${password}@127.0.0.1:${port}`,
          ERRTRAQ_TEST_MYSQL_VERSION: version,
        },
      },
    );
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  } finally {
    docker("stop", "-t", "2", id);
  }
}
