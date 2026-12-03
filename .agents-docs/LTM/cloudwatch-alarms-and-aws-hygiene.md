# CloudWatch Alarms

## Summary

The AWS Terraform modules create a fixed set of CloudWatch alarms (DLQ depth, queue age, function errors) that notify an optional operator-owned SNS topic. This document records their definitions, the emulator readback gap and its named exception, the verification shape, and what real AWS showed. Module layout is in [aws-terraform-modules-and-generator.md](aws-terraform-modules-and-generator.md); real-run timings are also in [aws-real-run-lessons.md](aws-real-run-lessons.md).

## Key Facts

- Alarms live in the modules: `infra/modules/aws/sqs` and `infra/modules/aws/lambda-app`.

| Alarm | Where | Metric | Condition |
|---|---|---|---|
| `<stack>-<queue>-dlq-messages` | sqs, per enabled DLQ | DLQ visible messages | > 0, Maximum, 300 s, 1 of 1 |
| `<stack>-<queue>-queue-age` | sqs, per physical source queue | `ApproximateAgeOfOldestMessage` | > 900 s, Maximum, 300 s, 3 of 3 |
| `<stack>-<fn>-errors` | lambda-app, per function | `Errors` | > 0, Sum, 300 s, 1 of 1 |

- All use `TreatMissingData=notBreaching` (SQS emits nothing for an idle queue, Lambda nothing without invocations), dimensions from the resource's own `name` / `function_name` (FIFO `.fifo` is automatic) and `var.tags`.
- Alarms hang off the physical resource maps: a shared queue never gets duplicates; a queue without a DLQ gets only the age alarm.
- The 900 s age threshold is deliberately above the default redrive time (5 receives x 180 s) so poison messages reach the DLQ alarm first; the age alarm then means a stuck or throttled consumer.
- Optional topic: `alarmTopicArn` (zod-validated SNS ARN) on `sqsQueue` and `awsLambda` becomes `alarm_topic_arn` (null default, regex-validated in HCL) and is the sole `alarm_actions` entry. No OK or insufficient-data actions; no topic or subscription is created. The cron DLQ named by `cronDlqArn` is not stack-owned and gets no alarm.

## Details

### Emulator readback gap

Terraform AWS provider 6.73.0 applies alarms against winterbaume (the `cloudwatch` endpoint) and `DescribeAlarms` returns name, namespace, metric, dimensions, statistic, period, evaluation periods, threshold, comparison, actions and tags. It never returns `DatapointsToAlarm` or `TreatMissingData`, so a repeat plan drifts on `datapoints_to_alarm` (0 to n) and `treat_missing_data` ("missing" to "notBreaching"). This is the named, self-verifying exception `cloudwatch-alarm-readback`: plan-check requires the exact before and after values and apply-emulated fails if the drift stops reproducing. This was winterbaume issue #68 (emulator-only; real AWS reads `TreatMissingData=notBreaching` back). Fixed upstream: since the v0.2.10 pin `scripts/aws-emulated/gaps.json` is `{}`, so the exception no longer applies; the paragraph records why it existed. See [../WINTERBAUME_GAPS.md](../WINTERBAUME_GAPS.md).

### Verification shape

Module contract suites assert counts, keys, metric, dimensions, thresholds, periods, missing data, tags and actions, plus invalid-topic rejection. `infra-roots.mjs` derives expected alarms from the deployment view (probe outputs injected into scratch copies of both modules) and has an `alarm-topic` grouped per-topic fixture with both topics set. 31 mutations cover the alarms. The first mutation run missed dropped tags on DLQ alarms because every contract run used empty tags; tag assertions now use non-empty tags.

### Real AWS behaviour (run 2)

All nine alarms started in OK with `TreatMissingData=notBreaching` read back. Function errors reached ALARM about 40 s after a forced failure; DLQ depth about 3 min after arrival (the 5-minute Maximum still sees a message that stayed about 80 s); queue age needs three periods above 900 s and fired about 28 min after the stuck message. Every transition reached the SNS probe queue.

### Queue hygiene note

Winterbaume VPC readback was filed as emulator issue 62; the emulator override stays until a fixed revision is pinned. The staged DynamoDB layout, grouped FIFO pipeline and local contention measurement were reconciled as complete; direct-mode contention and AWS verification were then closed in real runs.

## Files

- `infra/modules/aws/sqs`, `infra/modules/aws/lambda-app` (alarm resources and `alarm_topic_arn`).
- `scripts/infra-roots.mjs`, `scripts/infra-mutate.mjs`, `scripts/infra-validate.mjs` (alarm expectations, mutations, the `cloudwatch-alarm-readback` exception).

## Test Coverage

Module contract suites and `infra:mutate` (alarm mutations), `infra-roots.mjs` generated-root checks, `pnpm test:aws-emulated` with the named gap. Real alarm evaluation and SNS delivery were exercised only in M3h run 2.

## Pitfalls

- A hand-built query-API `PutMetricAlarm` against winterbaume drops Period and EvaluationPeriods (300 / 3 came back as 60 / 1) while the provider's request keeps them, so a direct API probe is not a valid way to test the gap; go through the provider. An earlier note that only `TreatMissingData` was missing came from that probe and is wrong.
- Tag assertions with empty tags let dropped-tag bugs through.
- DLQ alarms trip late because of the 5-minute Maximum period; do not expect sub-minute alerts.

Sources: CloudWatch alarm emulator probe; M3 CloudWatch alarms; M3 remaining-work hygiene.
