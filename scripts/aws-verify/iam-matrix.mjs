/**
 * The IAM effective-permission matrix of the Lambda roles: what each role must be allowed and
 * must be denied on the stack's own resources. Data only; `iam.mjs` resolves the resources and
 * asks `iam:SimulatePrincipalPolicy`. One row is `{ effect, action, resource, key?, prefix?, src,
 * inferred? }`:
 *
 * - `resource` names a stack resource (see `resolveResource`): `store`, `store:index:<name>`,
 *   `kv`, `bucket`, `object:<key>`, `queue:<topic>`, `secret:bootstrap`, `secret:other`,
 *   `kms:signer`, `tablebucket` (the archive's S3 table bucket), `table` (any table in it; the
 *   module grants on `<bucket>/table/*`).
 * - `key` is the `dynamodb:LeadingKeys` value of the request (the first partition-key value; the
 *   policies condition on it with `ForAllValues:StringLike` and `Null: false`).
 * - `prefix` is the `s3:prefix` value of a `ListBucket`.
 * - `src` says where the expectation comes from. The module HCL is the grant list; the role to
 *   policy-set mapping is the `functions.<id>.policies` list of the generated `main.tf.json`
 *   (checked against infra/generated/errtraq-r1217, the default four-role stack plus `record`).
 * - `stack: "archive" | "no-archive"` limits a row to stacks with or without an archive role
 *   (some jobs move to the archive role when there is one); rows without it apply to both.
 * - `inferred: true` marks a row that rests on documentation or on an optional feature rather
 *   than on the generated policy list, so a mismatch there may be a stack variant, not a bug.
 *
 * Key shapes used below come from the policies themselves (`EV|*`, `KEY|*`, `PROJECT|*`, ...,
 * infra/modules/aws/dynamodb/main.tf); the suffix after `|` is arbitrary.
 */

const A = (action, resource, extra = {}) => ({
  effect: "allow",
  action,
  resource,
  ...extra,
});
const D = (action, resource, extra = {}) => ({
  effect: "deny",
  action,
  resource,
  ...extra,
});

const TABLE = "infra/modules/aws/dynamodb/main.tf";
const BLOB = "infra/modules/aws/s3/main.tf";
const QUEUE = "infra/modules/aws/sqs/main.tf";
const TABLES = "infra/modules/aws/s3tables/main.tf";
const src = (file, what) => ({ src: `${file}: ${what}` });

const PRIMARY = ["payloads/1/x", "envelopes/x", "artifacts/chunks/x"];
const primaryObjects = (action, source) =>
  PRIMARY.map((key) => A(action, `object:${key}`, source));

/** Denied to every role unless that role's own rows allow the same request (the module policies grant none of these). */
export const COMMON_DENY = [
  D(
    "dynamodb:Scan",
    "store",
    src(
      TABLE,
      "no policy grants Scan: no table scans (CLAUDE.md, no silent degradation)",
    ),
  ),
  D(
    "dynamodb:DeleteTable",
    "store",
    src(TABLE, "no policy grants table administration"),
  ),
  D(
    "dynamodb:UpdateTable",
    "store",
    src(TABLE, "no policy grants table administration"),
  ),
  D(
    "dynamodb:DeleteTable",
    "kv",
    src(TABLE, "no policy grants table administration"),
  ),
  D("s3:DeleteBucket", "bucket", src(BLOB, "object actions only")),
  D("s3:PutBucketPolicy", "bucket", src(BLOB, "object actions only")),
  D(
    "sqs:DeleteQueue",
    "queue:ingest",
    src(QUEUE, "produce and consume policies only"),
  ),
  D(
    "sqs:PurgeQueue",
    "queue:ingest",
    src(QUEUE, "produce and consume policies only"),
  ),
  D(
    "secretsmanager:GetSecretValue",
    "secret:bootstrap",
    src(
      "infra/modules/aws/lambda-app/main.tf",
      "only the bootstrap role reads or writes the bootstrap secret",
    ),
  ),
];

const NOT_KV = D(
  "dynamodb:GetItem",
  "kv",
  src(TABLE, "kv policies are attached to ingest only"),
);

/** The cron role's retention and project-purge rows (see `stack` on the cron rows). */
const CRON_PURGE = [
  A(
    "dynamodb:Query",
    "store:index:issue-last",
    src(
      TABLE,
      "policies.read covers every index ARN; project-purge repeats it",
    ),
  ),
  A("dynamodb:BatchWriteItem", "store", {
    key: "EV|1|x",
    ...src(TABLE, "policies.delete: BatchWriteItem under EV|*"),
  }),
  A("dynamodb:BatchWriteItem", "store", {
    key: "IS|1",
    ...src(TABLE, "policies.project-purge: BatchWriteItem under IS|*"),
  }),
  A("dynamodb:PutItem", "store", {
    key: "PROJECT|1",
    ...src(TABLE, "project-purge: PutItem under PROJECT|*"),
  }),
  A("s3:DeleteObject", "object:subject-index/x", {
    inferred: true,
    ...src(BLOB, "policies.delete.subject-index (project purge host)"),
  }),
  A("s3:ListBucket", "bucket", {
    prefix: "subject-index/",
    inferred: true,
    ...src(BLOB, "policies.list.subject-index (project purge host)"),
  }),
];

export const MATRIX = {
  ingest: [
    A("dynamodb:GetItem", "store", {
      key: "KEY|abc",
      ...src(TABLE, "store policies.key-read: GetItem under KEY|*"),
    }),
    D("dynamodb:GetItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "key-read is confined to KEY|*"),
    }),
    D("dynamodb:GetItem", "store", {
      key: "ORGSLUG|x",
      ...src(TABLE, "key-read is confined to KEY|*"),
    }),
    D("dynamodb:PutItem", "store", {
      key: "KEY|abc",
      ...src(TABLE, "key-read grants GetItem only"),
    }),
    D("dynamodb:Query", "store", {
      key: "KEY|abc",
      ...src(TABLE, "key-read grants GetItem only"),
    }),
    A(
      "dynamodb:GetItem",
      "kv",
      src(TABLE, "kv policies.read (GetItem, BatchGetItem, Query)"),
    ),
    A("dynamodb:Query", "kv", src(TABLE, "kv policies.read")),
    A(
      "dynamodb:PutItem",
      "kv",
      src(TABLE, "kv policies.write (PutItem, UpdateItem, GetItem)"),
    ),
    A("dynamodb:UpdateItem", "kv", src(TABLE, "kv policies.write")),
    D(
      "dynamodb:DeleteItem",
      "kv",
      src(TABLE, "ingest holds no kv delete policy"),
    ),
    ...primaryObjects(
      "s3:PutObject",
      src(BLOB, "policies.write.primary (envelopes/, payloads/, artifacts/)"),
    ),
    A(
      "s3:DeleteObject",
      "object:payloads/1/x",
      src(BLOB, "policies.delete.primary"),
    ),
    A(
      "s3:AbortMultipartUpload",
      "object:payloads/1/x",
      src(BLOB, "policies.write.primary"),
    ),
    D(
      "s3:GetObject",
      "object:payloads/1/x",
      src(BLOB, "ingest holds write and delete, not read"),
    ),
    D(
      "s3:PutObject",
      "object:cron/state",
      src(BLOB, "cron/ is the cron purpose, not primary"),
    ),
    D("s3:ListBucket", "bucket", {
      prefix: "payloads/",
      ...src(BLOB, "ingest holds no list or read policy"),
    }),
    A("sqs:SendMessage", "queue:ingest", src(QUEUE, "policies.produce.ingest")),
    D(
      "sqs:SendMessage",
      "queue:record",
      src(QUEUE, "ingest produces to the ingest topic only"),
    ),
    D(
      "sqs:ReceiveMessage",
      "queue:ingest",
      src(QUEUE, "ingest holds no consume policy"),
    ),
  ],
  api: [
    A("dynamodb:GetItem", "store", {
      key: "PROJECT|1",
      ...src(TABLE, "store policies.read (no key condition)"),
    }),
    A("dynamodb:BatchGetItem", "store", {
      key: "PROJECT|1",
      ...src(TABLE, "policies.read"),
    }),
    A(
      "dynamodb:Query",
      "store:index:entity-list",
      src(TABLE, "policies.read covers every index ARN"),
    ),
    A(
      "dynamodb:Query",
      "store:index:event-project-time",
      src(TABLE, "policies.read covers every index ARN"),
    ),
    A("dynamodb:PutItem", "store", {
      key: "IS|1",
      ...src(TABLE, "policies.write (PutItem, UpdateItem, GetItem)"),
    }),
    A("dynamodb:UpdateItem", "store", {
      key: "IS|1",
      ...src(TABLE, "policies.write"),
    }),
    A("dynamodb:DeleteItem", "store", {
      key: "TOKEN|x",
      ...src(TABLE, "policies.metadata-delete: TOKEN|*"),
    }),
    A("dynamodb:DeleteItem", "store", {
      key: "KEYID|x",
      ...src(TABLE, "policies.metadata-delete: KEYID|*"),
    }),
    D("dynamodb:DeleteItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "metadata-delete excludes events"),
    }),
    D("dynamodb:DeleteItem", "store", {
      key: "IS|1",
      ...src(TABLE, "metadata-delete excludes issues"),
    }),
    D("dynamodb:BatchWriteItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "api holds no store delete policy"),
    }),
    NOT_KV,
    D(
      "dynamodb:PutItem",
      "kv",
      src(TABLE, "kv policies are attached to ingest only"),
    ),
    ...primaryObjects("s3:GetObject", src(BLOB, "policies.read.primary")),
    A("s3:ListBucket", "bucket", {
      prefix: "payloads/",
      ...src(
        BLOB,
        "policies.read.primary includes ListBucket under the primary prefixes",
      ),
    }),
    D(
      "s3:PutObject",
      "object:payloads/1/x",
      src(BLOB, "api holds no blob write (release role uploads)"),
    ),
    D(
      "s3:DeleteObject",
      "object:payloads/1/x",
      src(BLOB, "api holds no blob delete"),
    ),
    D("s3:GetObject", "object:cron/state", src(BLOB, "cron/ is not primary")),
    D(
      "s3:GetObject",
      "object:subject-index/x",
      src(BLOB, "subject-index/ is its own purpose"),
    ),
    D(
      "s3:GetObject",
      "object:archive-overflow/x",
      src(BLOB, "archive-overflow/ is its own purpose"),
    ),
    D("s3:ListBucket", "bucket", {
      prefix: "cron/",
      ...src(BLOB, "ListBucket is conditioned on s3:prefix"),
    }),
    D(
      "sqs:SendMessage",
      "queue:ingest",
      src(QUEUE, "api holds no queue policy"),
    ),
    D(
      "sqs:ReceiveMessage",
      "queue:ingest",
      src(QUEUE, "api holds no queue policy"),
    ),
    // With an archive the api holds the archive's read policy (r1216); these rows resolve only
    // when the stack has a table bucket.
    ...["s3tables:GetTableBucket", "s3tables:ListNamespaces"].map((a) =>
      A(a, "tablebucket", src(TABLES, "policies.read: bucket actions")),
    ),
    ...["s3tables:GetTableMetadataLocation", "s3tables:GetTableData"].map((a) =>
      A(a, "table", src(TABLES, "policies.read: table actions")),
    ),
    ...["s3tables:PutTableData", "s3tables:UpdateTableMetadataLocation"].map(
      (a) =>
        D(a, "table", src(TABLES, "api holds the archive read policy only")),
    ),
    D(
      "s3tables:CreateTable",
      "tablebucket",
      src(TABLES, "api holds the archive read policy only"),
    ),
  ],
  consumer: [
    A("dynamodb:GetItem", "store", {
      key: "DEBUG|x",
      ...src(TABLE, "policies.release-read: DEBUG|*, BUNDLE|*"),
    }),
    A("dynamodb:GetItem", "store", {
      key: "BUNDLE|x",
      ...src(TABLE, "policies.release-read"),
    }),
    D("dynamodb:GetItem", "store", {
      key: "KEY|x",
      ...src(TABLE, "release-read is confined to DEBUG|* and BUNDLE|*"),
    }),
    D(
      "dynamodb:Query",
      "store:index:entity-list",
      src(TABLE, "consumer holds no index read"),
    ),
    D("dynamodb:PutItem", "store", {
      key: "IS|1",
      ...src(TABLE, "writes belong to the record role"),
    }),
    D("dynamodb:UpdateItem", "store", {
      key: "IS|1",
      ...src(TABLE, "writes belong to the record role"),
    }),
    NOT_KV,
    ...primaryObjects("s3:GetObject", src(BLOB, "policies.read.primary")),
    A(
      "s3:PutObject",
      "object:payloads/1/x",
      src(BLOB, "policies.write.primary"),
    ),
    A(
      "s3:DeleteObject",
      "object:payloads/1/x",
      src(BLOB, "policies.delete.primary"),
    ),
    A("s3:ListBucket", "bucket", {
      prefix: "payloads/",
      ...src(BLOB, "policies.read.primary includes ListBucket"),
    }),
    D("s3:PutObject", "object:cron/state", src(BLOB, "cron/ is not primary")),
    ...[
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility",
      "sqs:GetQueueAttributes",
    ].map((a) => A(a, "queue:ingest", src(QUEUE, "policies.consume.ingest"))),
    A("sqs:SendMessage", "queue:record", src(QUEUE, "policies.produce.record")),
    D(
      "sqs:SendMessage",
      "queue:ingest",
      src(QUEUE, "consumer produces to record only"),
    ),
    D(
      "sqs:ReceiveMessage",
      "queue:record",
      src(QUEUE, "consumer consumes ingest only"),
    ),
  ],
  record: [
    A("dynamodb:GetItem", "store", {
      key: "IS|1",
      ...src(TABLE, "policies.read"),
    }),
    A(
      "dynamodb:Query",
      "store:index:event-project-time",
      src(TABLE, "policies.read covers every index ARN"),
    ),
    A("dynamodb:PutItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "policies.write"),
    }),
    A("dynamodb:UpdateItem", "store", {
      key: "IS|1",
      ...src(TABLE, "policies.write"),
    }),
    D("dynamodb:DeleteItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "record holds no delete policy"),
    }),
    D("dynamodb:BatchWriteItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "record holds no delete policy"),
    }),
    NOT_KV,
    A(
      "s3:GetObject",
      "object:payloads/1/x",
      src(BLOB, "policies.read.primary"),
    ),
    A("s3:ListBucket", "bucket", {
      prefix: "payloads/",
      ...src(BLOB, "policies.list.primary"),
    }),
    D(
      "s3:PutObject",
      "object:payloads/1/x",
      src(BLOB, "record holds no blob write"),
    ),
    D(
      "s3:DeleteObject",
      "object:payloads/1/x",
      src(BLOB, "record holds no blob delete"),
    ),
    A(
      "sqs:ReceiveMessage",
      "queue:record",
      src(QUEUE, "policies.consume.record"),
    ),
    A(
      "sqs:DeleteMessage",
      "queue:record",
      src(QUEUE, "policies.consume.record"),
    ),
    D("sqs:SendMessage", "queue:record", src(QUEUE, "record only consumes")),
    D(
      "sqs:ReceiveMessage",
      "queue:ingest",
      src(QUEUE, "record consumes the record topic only"),
    ),
  ],
  cron: [
    A("dynamodb:GetItem", "store", {
      key: "PROJECT|1",
      ...src(TABLE, "policies.read"),
    }),
    // The retention and project purge grants: the cron role's without an archive; with one they
    // run on the archive role, so cron must not hold them (generated main.tf.json, r1219).
    ...CRON_PURGE.map((row) => ({ ...row, stack: "no-archive" })),
    ...CRON_PURGE.map((row) => ({
      ...row,
      effect: "deny",
      stack: "archive",
      src: `${row.src}; with an archive the archive role hosts retention and project-delete`,
    })),
    A("dynamodb:PutItem", "store", {
      key: "BUNDLE|x",
      ...src(TABLE, "bundle-cleanup: PutItem under BUNDLE|*"),
    }),
    A("dynamodb:DeleteItem", "store", {
      key: "DEBUG|x",
      ...src(TABLE, "bundle-cleanup: DeleteItem under DEBUG|*"),
    }),
    D("dynamodb:PutItem", "store", {
      key: "EV|1|x",
      ...src(
        TABLE,
        "PutItem is confined to PROJECT|, PROJECTSLUG|, KEY|, KEYID|, BUNDLE|, DEBUG|",
      ),
    }),
    D("dynamodb:PutItem", "store", {
      key: "TOKEN|x",
      ...src(TABLE, "no token namespace for cron"),
    }),
    D("dynamodb:UpdateItem", "store", {
      key: "PROJECT|1",
      ...src(TABLE, "cron holds no UpdateItem (write policy is not attached)"),
    }),
    D("dynamodb:DeleteItem", "store", {
      key: "TOKEN|x",
      ...src(TABLE, "no token namespace for cron"),
    }),
    D("dynamodb:DeleteItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "events go through BatchWriteItem (delete policy)"),
    }),
    D("dynamodb:BatchWriteItem", "store", {
      key: "TOKEN|x",
      ...src(
        TABLE,
        "project-purge and delete name their prefixes; TOKEN| is in neither",
      ),
    }),
    D("dynamodb:BatchWriteItem", "store", {
      key: "ORGSLUG|x",
      ...src(TABLE, "ORGSLUG| is in neither list"),
    }),
    NOT_KV,
    A(
      "s3:GetObject",
      "object:payloads/1/x",
      src(BLOB, "policies.read.primary"),
    ),
    A("s3:ListBucket", "bucket", {
      prefix: "payloads/",
      ...src(BLOB, "policies.list.primary"),
    }),
    A(
      "s3:DeleteObject",
      "object:payloads/1/x",
      src(BLOB, "policies.delete.primary"),
    ),
    A("s3:GetObject", "object:cron/state", src(BLOB, "policies.read.cron")),
    A("s3:PutObject", "object:cron/state", src(BLOB, "policies.write.cron")),
    A(
      "s3:DeleteObject",
      "object:cron/state",
      src(BLOB, "policies.delete.cron"),
    ),
    D(
      "s3:PutObject",
      "object:payloads/1/x",
      src(BLOB, "cron holds blob write on cron/ only"),
    ),
    D("s3:PutObject", "object:subject-index/x", {
      inferred: true,
      ...src(BLOB, "subject-index: list and delete only for cron"),
    }),
    D("s3:GetObject", "object:archive-overflow/x", {
      inferred: true,
      ...src(BLOB, "archive-overflow/ belongs to the archive role"),
    }),
    A("sqs:SendMessage", "queue:ingest", src(QUEUE, "policies.produce.ingest")),
    D(
      "sqs:SendMessage",
      "queue:record",
      src(QUEUE, "cron produces to ingest only"),
    ),
    D(
      "sqs:ReceiveMessage",
      "queue:ingest",
      src(QUEUE, "cron holds no consume policy"),
    ),
  ],
  // Policy list (generated main.tf.json, r1218 stack): store read, write, metadata-delete; blob read, write, delete (all primary). RELEASE_ROWS in packages/core/src/stack-requirements.ts.
  release: [
    A("dynamodb:GetItem", "store", {
      key: "KEY|abc",
      ...src(TABLE, "policies.read (no key condition): auth path lookups"),
    }),
    A("dynamodb:BatchGetItem", "store", {
      key: "PROJECT|1",
      ...src(TABLE, "policies.read"),
    }),
    A(
      "dynamodb:Query",
      "store:index:entity-list",
      src(TABLE, "policies.read covers every index ARN"),
    ),
    A("dynamodb:PutItem", "store", {
      key: "BUNDLE|x",
      ...src(TABLE, "policies.write (PutItem, UpdateItem, GetItem)"),
    }),
    A("dynamodb:UpdateItem", "store", {
      key: "REL|1",
      ...src(TABLE, "policies.write"),
    }),
    A("dynamodb:DeleteItem", "store", {
      key: "BUNDLE|x",
      ...src(TABLE, "policies.metadata-delete: BUNDLE|*"),
    }),
    A("dynamodb:DeleteItem", "store", {
      key: "TOKEN|x",
      ...src(TABLE, "policies.metadata-delete: TOKEN|*"),
    }),
    D("dynamodb:DeleteItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "metadata-delete excludes events"),
    }),
    D("dynamodb:DeleteItem", "store", {
      key: "IS|1",
      ...src(TABLE, "metadata-delete excludes issues"),
    }),
    D("dynamodb:BatchWriteItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "release holds no store delete policy"),
    }),
    NOT_KV,
    D(
      "dynamodb:PutItem",
      "kv",
      src(TABLE, "kv policies are attached to ingest only"),
    ),
    ...primaryObjects("s3:GetObject", src(BLOB, "policies.read.primary")),
    ...primaryObjects("s3:PutObject", src(BLOB, "policies.write.primary")),
    A(
      "s3:DeleteObject",
      "object:payloads/1/x",
      src(BLOB, "policies.delete.primary"),
    ),
    A("s3:ListBucket", "bucket", {
      prefix: "payloads/",
      ...src(BLOB, "policies.read.primary includes ListBucket"),
    }),
    D("s3:GetObject", "object:cron/state", src(BLOB, "cron/ is not primary")),
    D("s3:PutObject", "object:cron/state", src(BLOB, "cron/ is not primary")),
    D(
      "s3:GetObject",
      "object:subject-index/x",
      src(BLOB, "subject-index/ is its own purpose"),
    ),
    D(
      "s3:DeleteObject",
      "object:archive-overflow/x",
      src(BLOB, "archive-overflow/ is its own purpose"),
    ),
    D("s3:ListBucket", "bucket", {
      prefix: "cron/",
      ...src(BLOB, "ListBucket is conditioned on s3:prefix"),
    }),
    D(
      "sqs:SendMessage",
      "queue:ingest",
      src(QUEUE, "release holds no queue policy"),
    ),
    D(
      "sqs:ReceiveMessage",
      "queue:ingest",
      src(QUEUE, "release holds no queue policy"),
    ),
  ],
  // Policy list (generated main.tf.json, r1216 stack, function `archive`): blob list/delete subject-index; store project-purge, read, write, delete; blob read, delete, list primary; blob read, write, delete, list archive-overflow; archive (S3 Tables) read, write, delete; queue produce and consume archive_project. The S3 Tables grants are not in the matrix (no resource kind for the table bucket yet).
  archive: [
    A("dynamodb:GetItem", "store", {
      key: "PROJECT|1",
      ...src(TABLE, "policies.read (no key condition)"),
    }),
    A("dynamodb:BatchGetItem", "store", {
      key: "ARCHIVE|1",
      ...src(TABLE, "policies.read"),
    }),
    A(
      "dynamodb:Query",
      "store:index:erasure-project",
      src(TABLE, "policies.read covers every index ARN"),
    ),
    A(
      "dynamodb:Query",
      "store:index:issue-last",
      src(TABLE, "policies.read covers every index ARN"),
    ),
    A("dynamodb:PutItem", "store", {
      key: "ARCHIVE|1",
      ...src(
        TABLE,
        "policies.write (PutItem, UpdateItem, GetItem; no key condition)",
      ),
    }),
    A("dynamodb:UpdateItem", "store", {
      key: "IS|1",
      ...src(TABLE, "policies.write"),
    }),
    // read and write carry no key condition, so these hold on every namespace; the keys are the
    // ones other roles' denies use, so a merged host does not report those denies as violated.
    ...["EV|1|x", "KEY|x", "ORGSLUG|x"].map((key) =>
      A("dynamodb:GetItem", "store", {
        key,
        ...src(TABLE, "policies.read has no key condition"),
      }),
    ),
    ...["EV|1|x", "TOKEN|x", "KEY|abc", "IS|1"].map((key) =>
      A("dynamodb:PutItem", "store", {
        key,
        ...src(TABLE, "policies.write has no key condition"),
      }),
    ),
    A("dynamodb:UpdateItem", "store", {
      key: "PROJECT|1",
      ...src(TABLE, "policies.write has no key condition"),
    }),
    A("dynamodb:BatchWriteItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "policies.delete: BatchWriteItem under EV|*"),
    }),
    A("dynamodb:BatchWriteItem", "store", {
      key: "IS|1",
      ...src(TABLE, "policies.project-purge: BatchWriteItem under IS|*"),
    }),
    A("dynamodb:BatchWriteItem", "store", {
      key: "SUBJECTMANIFEST|x",
      ...src(
        TABLE,
        "policies.project-purge: BatchWriteItem under SUBJECTMANIFEST|*",
      ),
    }),
    D("dynamodb:DeleteItem", "store", {
      key: "TOKEN|x",
      ...src(TABLE, "archive holds no metadata-delete policy"),
    }),
    D("dynamodb:DeleteItem", "store", {
      key: "EV|1|x",
      ...src(TABLE, "events go through BatchWriteItem (delete policy)"),
    }),
    D("dynamodb:BatchWriteItem", "store", {
      key: "TOKEN|x",
      ...src(
        TABLE,
        "delete names EV|*, project-purge its own prefixes; TOKEN| is in neither",
      ),
    }),
    D("dynamodb:BatchWriteItem", "store", {
      key: "ORGSLUG|x",
      ...src(TABLE, "ORGSLUG| is in neither list"),
    }),
    NOT_KV,
    D(
      "dynamodb:PutItem",
      "kv",
      src(TABLE, "kv policies are attached to ingest only"),
    ),
    A(
      "s3:GetObject",
      "object:payloads/1/x",
      src(BLOB, "policies.read.primary"),
    ),
    A(
      "s3:DeleteObject",
      "object:payloads/1/x",
      src(BLOB, "policies.delete.primary"),
    ),
    A("s3:ListBucket", "bucket", {
      prefix: "payloads/",
      ...src(BLOB, "policies.list.primary"),
    }),
    A("s3:DeleteObject", "object:subject-index/x", {
      inferred: true,
      ...src(BLOB, "policies.delete.subject-index (project purge host)"),
    }),
    A("s3:ListBucket", "bucket", {
      prefix: "subject-index/",
      inferred: true,
      ...src(BLOB, "policies.list.subject-index (project purge host)"),
    }),
    ...["s3:GetObject", "s3:PutObject", "s3:DeleteObject"].map((action) =>
      A(action, "object:archive-overflow/x", {
        inferred: true,
        ...src(BLOB, "policies.{read,write,delete}.archive-overflow"),
      }),
    ),
    A("s3:AbortMultipartUpload", "object:archive-overflow/x", {
      inferred: true,
      ...src(BLOB, "policies.write.archive-overflow"),
    }),
    A("s3:ListBucket", "bucket", {
      prefix: "archive-overflow/",
      inferred: true,
      ...src(BLOB, "policies.list.archive-overflow"),
    }),
    D(
      "s3:PutObject",
      "object:payloads/1/x",
      src(BLOB, "archive holds no primary write"),
    ),
    D("s3:GetObject", "object:cron/state", src(BLOB, "cron/ is not primary")),
    D("s3:PutObject", "object:cron/state", src(BLOB, "cron/ is not primary")),
    D(
      "s3:DeleteObject",
      "object:cron/state",
      src(BLOB, "cron/ is not primary"),
    ),
    D("s3:GetObject", "object:subject-index/x", {
      inferred: true,
      ...src(BLOB, "subject-index: list and delete only for archive"),
    }),
    D("s3:PutObject", "object:subject-index/x", {
      inferred: true,
      ...src(BLOB, "subject-index: list and delete only for archive"),
    }),
    D("s3:ListBucket", "bucket", {
      prefix: "cron/",
      ...src(BLOB, "ListBucket is conditioned on s3:prefix"),
    }),
    A("sqs:SendMessage", "queue:archive_project", {
      inferred: true,
      ...src(QUEUE, "policies.produce.archive_project"),
    }),
    ...[
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility",
      "sqs:GetQueueAttributes",
    ].map((a) =>
      A(a, "queue:archive_project", {
        inferred: true,
        ...src(QUEUE, "policies.consume.archive_project"),
      }),
    ),
    D(
      "sqs:SendMessage",
      "queue:ingest",
      src(QUEUE, "archive produces to archive_project only"),
    ),
    D(
      "sqs:ReceiveMessage",
      "queue:ingest",
      src(QUEUE, "archive consumes archive_project only"),
    ),
    // The S3 Tables grants: read, write and delete (the module's `actions`); drops, namespace
    // changes and bucket policy are operator actions granted to no function role.
    ...[
      "s3tables:GetTableBucket",
      "s3tables:ListNamespaces",
      "s3tables:GetNamespace",
      "s3tables:ListTables",
    ].map((a) =>
      A(a, "tablebucket", src(TABLES, "policies.read: bucket actions")),
    ),
    ...[
      "s3tables:GetTable",
      "s3tables:GetTableMetadataLocation",
      "s3tables:GetTableData",
    ].map((a) => A(a, "table", src(TABLES, "policies.read: table actions"))),
    A(
      "s3tables:CreateTable",
      "tablebucket",
      src(TABLES, "policies.write: CreateTable on the bucket"),
    ),
    ...[
      "s3tables:CreateTable",
      "s3tables:PutTableData",
      "s3tables:UpdateTableMetadataLocation",
    ].map((a) =>
      A(a, "table", src(TABLES, "policies.write and delete: table actions")),
    ),
    D(
      "s3tables:DeleteTable",
      "table",
      src(TABLES, "dropping is an operator action"),
    ),
    ...[
      "s3tables:DeleteTableBucket",
      "s3tables:DeleteNamespace",
      "s3tables:CreateNamespace",
      "s3tables:PutTableBucketPolicy",
    ].map((a) =>
      D(a, "tablebucket", src(TABLES, "granted to no function role")),
    ),
  ],
  // Rests on docs/content/docs/aws/token-issuer.mdx ("What the issuer function can do"), not on a generated policy list.
  issuer: [
    A("kms:Sign", "kms:signer", {
      inferred: true,
      src: "token-issuer.mdx: kms:Sign and kms:GetPublicKey on that one key",
    }),
    A("kms:GetPublicKey", "kms:signer", {
      inferred: true,
      src: "token-issuer.mdx",
    }),
    D("dynamodb:GetItem", "store", {
      key: "KEY|abc",
      inferred: true,
      src: "token-issuer.mdx: no DynamoDB access",
    }),
    D("s3:GetObject", "object:payloads/1/x", {
      inferred: true,
      src: "token-issuer.mdx: no S3 access",
    }),
    D("sqs:SendMessage", "queue:ingest", {
      inferred: true,
      src: "token-issuer.mdx: no SQS access",
    }),
  ],
  // lambda-app main.tf `bootstrap_secret_policies`: the five actions on `secret:<name>-??????` only.
  bootstrap: [
    ...[
      "secretsmanager:CreateSecret",
      "secretsmanager:PutSecretValue",
      "secretsmanager:UpdateSecretVersionStage",
      "secretsmanager:DescribeSecret",
      "secretsmanager:GetSecretValue",
    ].map((a) =>
      A(
        a,
        "secret:bootstrap",
        src(
          "infra/modules/aws/lambda-app/main.tf",
          "bootstrap_secret_policies",
        ),
      ),
    ),
    D(
      "secretsmanager:DeleteSecret",
      "secret:bootstrap",
      src(
        "infra/modules/aws/lambda-app/main.tf",
        "bootstrap_secret_policies lists five actions",
      ),
    ),
    D(
      "secretsmanager:GetSecretValue",
      "secret:other",
      src(
        "infra/modules/aws/lambda-app/main.tf",
        "the grant is the one secret only",
      ),
    ),
  ],
};

/** The identity of a request, so an allow row cancels a deny row for the same request. */
export const rowKey = (row) =>
  JSON.stringify([
    row.action,
    row.resource,
    row.key ?? null,
    row.prefix ?? null,
  ]);

/**
 * Rows for a function hosting `roles` on a stack with or without an archive role: the union of the roles' allows, and the denies (the roles'
 * own plus `COMMON_DENY`) that no hosted role allows. `unknown` lists roles without a matrix.
 */
export function rowsFor(roles, { archive = false } = {}) {
  const known = roles.filter((role) => MATRIX[role]);
  const unknown = roles.filter((role) => !MATRIX[role]);
  const variant = archive ? "archive" : "no-archive";
  const all = known
    .flatMap((role) => MATRIX[role])
    .filter((row) => !row.stack || row.stack === variant);
  const allowed = new Set(all.filter((r) => r.effect === "allow").map(rowKey));
  const seen = new Set();
  const rows = [];
  for (const row of [...all, ...COMMON_DENY]) {
    const key = `${row.effect}:${rowKey(row)}`;
    if (seen.has(key)) continue;
    if (row.effect === "deny" && allowed.has(rowKey(row))) continue;
    seen.add(key);
    rows.push(row);
  }
  return { rows, unknown };
}

/** The resource ARN of `spec`, or `undefined` when the stack has no such resource. */
export function resolveResource(spec, facts) {
  const { partition = "aws", region, account } = facts;
  const [kind, ...rest] = spec.split(":");
  switch (kind) {
    case "store":
      if (!facts.storeTable) return undefined;
      return rest[0] === "index"
        ? `arn:${partition}:dynamodb:${region}:${account}:table/${facts.storeTable}/index/${rest[1]}`
        : `arn:${partition}:dynamodb:${region}:${account}:table/${facts.storeTable}`;
    case "kv":
      return facts.kvTable
        ? `arn:${partition}:dynamodb:${region}:${account}:table/${facts.kvTable}`
        : undefined;
    case "bucket":
      return facts.bucket ? `arn:${partition}:s3:::${facts.bucket}` : undefined;
    case "object":
      return facts.bucket
        ? `arn:${partition}:s3:::${facts.bucket}/${rest.join(":")}`
        : undefined;
    case "queue": {
      const name = facts.queues?.[rest[0]];
      return name
        ? `arn:${partition}:sqs:${region}:${account}:${name}`
        : undefined;
    }
    case "secret": {
      // Secrets Manager appends a hyphen and six characters to the name in the ARN.
      const name =
        rest[0] === "bootstrap" ? facts.secretName : "errtraq/verify-other";
      return name
        ? `arn:${partition}:secretsmanager:${region}:${account}:secret:${name}-AbCdEf`
        : undefined;
    }
    case "kms":
      return facts.signerKeyArn;
    case "tablebucket":
      return facts.tableBucketArn;
    case "table":
      return facts.tableBucketArn
        ? `${facts.tableBucketArn}/table/verify`
        : undefined;
    default:
      return undefined;
  }
}
