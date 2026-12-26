# Infra Alerts → Telegram

> **This page is about the AWS relay only.** Production, staging, the Oracul and the news-indexer
> run on Google Cloud, and their alerts do not pass through it. Those are Cloud Monitoring policies
> (Daatan/platform `gcp/monitoring.tf`), sent by email and to Telegram through Pub/Sub and the
> `alert-relay` function (`gcp/alert_relay.tf`). The full list is in Daatan/docs `monitoring.md`.

CloudWatch infra alarms (`daatan-infra-alerts` SNS topic, `terraform/monitoring.tf`) reached only
a single email inbox until daatan#1726 — a 3+ hour prod outage on 2026-09-04 sat unactioned
because nobody saw the alert in time. This Lambda mirrors `infra/mail-forwarder`'s
SNS-topic-to-Lambda pattern to also post every alarm/OK transition to Telegram (prod → clean channel, staging → noisy).

## Architecture

```
CloudWatch alarm → SNS (daatan-infra-alerts, eu-central-1) → email (unchanged)
                                                            → Lambda (daatan-infra-alerts-telegram-<env>)
                                                                    ↓
                                                              Telegram clean (prod) / noisy (staging)
```

**Terraform**: `terraform/telegram_alerts.tf`
**Lambda source**: `infra/telegram-alerts/index.mjs` (runtime `nodejs24.x`)

To send a test alert, force the forwarder's own error alarm; it goes back to OK at its next
evaluation, so expect both messages (and the matching emails):

```bash
aws cloudwatch set-alarm-state --region eu-central-1 \
  --alarm-name daatan-infra-alerts-telegram-errors \
  --state-value ALARM --state-reason "test"
```

Both infra topics feed the same function: `daatan-infra-alerts` (eu-central-1; it carried the EC2
host alarms, which went with the boxes in the AWS exit, Daatan/platform#76) and `daatan-infra-alerts-us-east-1` (region-locked metrics — retro's `retro-extractor-*` Bedrock
alarms; the Route 53 uptime probe of daatan#1956 used it until it was deleted on 2026-12-22, Daatan/platform#76). SNS delivers
cross-region to Lambda between default-enabled regions
([AWS docs](https://docs.aws.amazon.com/sns/latest/dg/sns-cross-region-delivery.html)), so the
us-east-1 subscription (created with the `aws.us_east_1` provider) points at the eu-central-1
function; no second function is needed.

## What the Lambda does

1. Reads the CloudWatch alarm JSON out of the SNS message (`AlarmName`, `NewStateValue`,
   `NewStateReason`, `Region`).
2. Fetches `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CLEAN_CHAT_ID` (falling back to `TELEGRAM_CHAT_ID`)
   from the app's own `daatan-env-<environment>` Secrets Manager secret — no separate secret is
   provisioned for this Lambda, and credentials are cached for the life of the warm container.
   Staging alarms (`staging-*` / `daatan-staging-*` names) go to the **noisy** channel
   (`TELEGRAM_CHAT_ID`) instead, so staging's stop/wake transitions don't page the
   clean channel (#1980).
3. Posts `🔴 ALARM: <name> (<region>)\n<reason>` or `🟢 OK: ...` (`⚪ INSUFFICIENT_DATA: ...`
   for that state) to `https://api.telegram.org/bot<token>/sendMessage`.
4. Rethrows on a non-2xx Telegram response, which counts against the Lambda's own `Errors` metric.

## Monitoring the forwarder itself

`daatan-infra-alerts-telegram-errors` alarms on that `Errors` metric — deliberately routed back
through the existing **email** subscription on `daatan-infra-alerts`, not through Telegram, so a
broken forwarder can't mask its own failure (same rationale as `docs/MAIL_FORWARDER.md`'s
`daatan-mail-forwarder-errors-prod`).

## Deploying changes

Initialise against the right backend and pass `-var environment=<env>` explicitly
(`var.environment` defaults to `prod`; the Lambda and its role are env-suffixed and it
reads that env's `daatan-env-<env>` secret — see `terraform/README.md`):

```bash
cd terraform
terraform plan  -target=aws_lambda_function.telegram_alerts -target=aws_sns_topic_subscription.infra_alerts_telegram -target=aws_cloudwatch_metric_alarm.telegram_alerts_errors -target=aws_iam_role.lambda_telegram_alerts -target=aws_iam_role_policy.lambda_telegram_alerts -target=aws_lambda_permission.allow_sns_infra_alerts -target=aws_lambda_permission.allow_sns_infra_alerts_us_east_1 -target=aws_sns_topic_subscription.infra_alerts_us_east_1_telegram
terraform apply <same -target flags>
```

Run tests with `npm test`, or just this file with `npx vitest run infra/telegram-alerts/index.test.mjs` (covers `infra/telegram-alerts/index.test.mjs`, same pattern as
`infra/mail-forwarder/index.test.mjs` — the AWS SDK import means the pure helpers are re-declared
in the test file rather than imported from `index.mjs`).
