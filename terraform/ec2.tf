# ====================================================================
# PRODUCTION INSTANCE: removed (Daatan/platform#76)
# ====================================================================
# The AWS prod box (i-04ea44d4243d35624, t3.medium, 60 GB gp3 root volume deleted with it, its
# EIP released) is destroyed in the AWS exit. Production has run on the GCE VM
# `daatan-prod` since 2026-12-07 (Daatan/platform#74); the box was stopped on 2026-12-08 and kept
# for a rollback through the soak. Its three EventBridge schedules (db backup, external market
# sync, snapshot strip: all DISABLED since the cutover), their scheduler role, the CI role's
# SendCommand grant and its outputs went with it. There is no AWS box to roll back to any more:
# recovery is the GCE runbook, Daatan/docs runbooks/prod-restore-gce.md.
#
# Kept: the VPC, subnet, security group, key pair and the EC2 role/instance profile (no running
# cost; the role is still named in Daatan/elections' ECR repository policy), and the prod backup
# bucket (Object Lock on its newest dump; removed separately in Daatan/platform#76).

# ====================================================================
# STAGING INSTANCE: removed (Daatan/platform#76)
# ====================================================================
# The AWS staging box (i-0406d237ca5d92cdf, EIP 63.180.208.34) is destroyed in the AWS exit.
# Staging has run on the GCE VM `daatan-staging` since 2026-12-04 (Daatan/platform#71), and
# staging.daatan.com points there (route53.tf). Its stop schedule and alarms went with it.
