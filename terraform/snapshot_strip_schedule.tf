# --------------------------------------------------------------------
# Daily archive + strip of superseded snapshot pools (daatan#2434)
#
# Every context_snapshots row used to carry its forecast's whole Oracul pool
# (`oracle_snapshot.sources`): 14 of the 15 GB database on 2026-12-01, which
# filled prod's disk (daatan#2421). The one-off run that day took the table to
# about 1 GB. Without a repeat, new rows would grow it by about 0.8 GB a day:
# the APPLY=0 dry run at 23:15 UTC on 2026-12-01 found 169 new rows holding
# 190 MB in the 5.5 h since the backfill's cutoff.
#
# EventBridge Scheduler sends an SSM Run Command (AWS-RunShellScript) to the
# prod instance at 10:00 UTC, midway between the 04:00 and 16:00 DB backups.
# The command runs the copy of scripts/strip-snapshot-sources.sh that
# deploy.yml ships to ~/app/scripts. The script archives each superseded pool
# created before (now - 1 h) to S3, verifies the archive, and only then
# removes the pool from the row. It fingerprints the trigger-maintained
# mirrors before and after. Runbook: docs/DATABASE.md "Stripping superseded
# snapshot pools".
#
# Alerts come from the script itself (STRIP_NOTIFY=1). A failure the script
# sees posts to the clean Telegram channel, and a finished run posts one line
# to the noisy one. A failure in the wrapper lines below, or SSM killing the
# run at its limit, sends nothing. Only the SSM history and the watchdog
# below show those.
# The script takes the backup lock. At 10:00 UTC no backup should hold it, so
# a held lock counts as a failure here, not a skip.
#
# watchdog.yml covers the case where nothing runs at all (schedule disabled,
# SSM agent down): it alerts when the newest archive is more than 3 days old.
# It lists archive/context-snapshot-sources/ through
# aws_iam_role_policy.github_actions_backup_freshness (oidc_github.tf).
#
# Reuses aws_iam_role.backup_scheduler (backup_schedule.tf). Its policy
# already allows exactly ssm:SendCommand of AWS-RunShellScript on this
# instance.
#
# Apply only once a prod deploy has shipped a script that knows STRIP_NOTIFY
# (v1.93.5+). The command checks for it and fails if it is missing.
# Lives in the PROD state. Target by name:
#   terraform apply -target=aws_scheduler_schedule.snapshot_strip \
#                   -target=aws_iam_role_policy.github_actions_backup_freshness
# --------------------------------------------------------------------

locals {
  # A daily run takes minutes. The 2026-12-01 backfill archived about 220 rows
  # a minute, so 3 h covers catching up on several missed days. SSM stops the
  # run at 13:00 UTC at the latest, well before the 16:00 backup needs the
  # lock. A stopped run strips nothing that it has not archived, and the next
  # run continues.
  snapshot_strip_execution_timeout = 10800
}

resource "aws_scheduler_schedule" "snapshot_strip" {
  name        = "daatan-prod-snapshot-strip"
  description = "Daily archive + strip of superseded context_snapshots pools via SSM at 10:00 UTC (daatan#2434)"
  # DISABLED since the GCE cutover (Daatan/platform#74): prod runs on the GCE VM, where
  # the systemd timer daatan-snapshot-strip.timer (infra/gcp/systemd) does this job. Switched off by
  # hand in the window (W1); this line makes the code agree. Rollback to EC2: ENABLED.
  state = "DISABLED"

  schedule_expression          = "cron(0 10 * * ? *)"
  schedule_expression_timezone = "UTC"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = "arn:aws:scheduler:::aws-sdk:ssm:sendCommand"
    role_arn = aws_iam_role.backup_scheduler.arn

    input = jsonencode({
      DocumentName = "AWS-RunShellScript"
      InstanceIds  = [aws_instance.production.id]
      Comment      = "Daily snapshot strip (EventBridge, daatan#2434)"
      Parameters = {
        executionTimeout = [tostring(local.snapshot_strip_execution_timeout)]
        commands = [
          "set -e",
          # Same environment as the backup schedule. HOME lets the script read
          # the Telegram credentials from ~/app/.env.
          "export HOME=/home/ubuntu",
          "export PATH=$PATH:/usr/local/bin:/usr/bin",
          "cd /home/ubuntu/app",
          "grep -q STRIP_NOTIFY scripts/strip-snapshot-sources.sh || { echo 'scripts/strip-snapshot-sources.sh predates STRIP_NOTIFY (v1.93.5): deploy first'; exit 1; }",
          # Run a private copy, so a deploy that rewrites ~/app/scripts
          # mid-run can't change a script bash is still reading.
          "RUN_DIR=$(mktemp -d)",
          "trap 'rm -rf \"$RUN_DIR\"' EXIT",
          "cp scripts/strip-snapshot-sources.sh \"$RUN_DIR\"/",
          # STATE_ROOT: the same small id lists as the 2026-12-01 manual run,
          # which ran with HOME=/root.
          "APPLY=1 STRIP_NOTIFY=1 STATE_ROOT=/root/strip-runs bash \"$RUN_DIR/strip-snapshot-sources.sh\"",
        ]
      }
    })

    retry_policy {
      # As for the backup, one retry covers a transient SendCommand error.
      # A second run in the same day would only find nothing new.
      maximum_retry_attempts       = 1
      maximum_event_age_in_seconds = 3600
    }
  }
}
