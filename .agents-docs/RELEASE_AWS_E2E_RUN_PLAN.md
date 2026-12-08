# Release end-to-end run on real AWS (2026-12-08)

The last check before tagging v0.1.0: deploy the **published 0.0.0 packages**, installed in a fresh project outside the
checkout (`.agents-workspace/tmp/release-e2e`), to the sandbox account, and drive them as a user would. Profile
`errtraq-sandbox` (account 672201894867, SSO administrator). Everything is created for this run and destroyed at the end.

Stop time: 18:00 JST (owner, 2026-12-08). Rules (as in earlier real runs): one Terraform root per command, each plan shown to the owner and applied only on their
go-ahead as a saved plan; the minutes left to the stop time are printed before every cloud step; past the stop time the
default is teardown.

## Run A: Lambda with the UI on CloudFront

Root: `infra/generated/aws-dynamodb-ui` in the test project, from a copy of `stacks/aws-dynamodb-ui.ts` (DynamoDB store
and KV, shared SQS queue, S3 blobs, Lambda function URLs, the UI on S3 + CloudFront; us-east-1).

1. `errtraq build` and `errtraq infra generate` (local).
2. `terraform plan -out` → owner review → `terraform apply` of that plan.
3. `errtraq bootstrap` (direct) for an org and project; the DSN goes to a Secrets Manager secret.
4. `errtraq token mint` with a key generated for the run; `@sentry/node` sends an event to the ingest URL.
5. Read the issue back through the API URL; open the CloudFront UI, sign in with the pasted JWT, open the issue and
   the event.
6. Teardown: `terraform plan -destroy -out` → owner review → apply; delete the bootstrap secret.

## Run B: the Helm chart on a temporary EKS cluster

Scaffold root (written for this run, under `.agents-workspace/tmp/release-e2e-eks`): a VPC with public subnets only (no
NAT gateway), an EKS cluster, one managed node group (2 × t3.medium), an ECR repository and an S3 bucket for blobs with
an EKS Pod Identity association for the release's service accounts; ap-northeast-1.

1. Scaffold `terraform plan -out` → owner review → apply.
2. `errtraq build` of a copy of `stacks/kubernetes.ts` pointed at the ECR repository and the bucket; build and push the
   image (linux/amd64); `errtraq infra generate --image-digest`.
3. `helm upgrade --install` of `oci://ghcr.io/moriyoshi/charts/errtraq --version 0.0.0` with the generated values and
   the chart's quick-start Postgres, Valkey and NATS; `--wait`.
4. Through `kubectl port-forward`: an event in, the issue out through the API, the UI served by the API workload.
5. Teardown: `helm uninstall`, then the scaffold `terraform plan -destroy -out` → owner review → apply.

## Cost

EKS control plane about $0.10/h, two t3.medium nodes about $0.11/h, public IPv4 addresses about $0.005/h each;
Lambda, DynamoDB, SQS, S3 and CloudFront at test volume are cents. Under $2 for a three-hour window.

## Outcome (12:10 to about 13:00 JST)

The owner approved both runs and then gave standing approval for the rest ("You can do without my permissions").

**Run A passed.** 143 resources applied; `errtraq bootstrap` (direct, with `ERRTRAQ_STORE_TABLE` and `ERRTRAQ_KV_TABLE`
from `validate`'s binding list) wrote the DSN secret; an `@sentry/node` event sent to the ingest function URL came back
through the API URL with a minted JWT; the CloudFront UI signed in with the pasted JWT and showed the issue and the
event (environment, release and tag pills). Teardown needed a detour: the stack was left at the default
`protection: "production"`, whose store metadata item has `prevent_destroy`. Recovery: back up the state,
`terraform state rm` of `module.store.aws_dynamodb_table_item.store_production_metadata[0]`, switch the stack to
`disposable`, regenerate (the generator refuses a directory holding foreign files: move plan and log files out first),
apply (the table and bucket updates applied; creating the disposable metadata item failed with
`ConditionalCheckFailedException` because the item already exists), then destroy: 142 destroyed, the bootstrap secret
deleted by hand.

**Run B passed.** The scaffold switched from t3.medium to t4g.medium (`AL2023_ARM_64_STANDARD`) because the local
Docker (Colima, arm64) has no amd64 emulation; the image was built natively and pushed to ECR. The published chart
installed from `oci://ghcr.io/moriyoshi/charts/errtraq` 0.0.0 with the quick-start Postgres, Valkey and NATS
(`bootstrap.hook: false`, as the local lane does) and a real S3 bucket through a bucket-scoped IAM user. The first
bootstrap attempt and the first ingest and consumer starts failed with `ENOTFOUND` (the quick-start services were not
resolvable yet) and recovered on retry. An event through the ingest port-forward came back through the API, and the UI
served by the API workload showed it. Uninstalled, then the scaffold destroyed (21).

One stray request: a local Python process already listened on `127.0.0.1:18080`, so the first ingest port-forward bound
`[::1]` only and the first test envelope went to that process. The port-forward moved to 18090 with `--address 127.0.0.1`.
