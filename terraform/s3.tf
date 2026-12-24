# Get current AWS account ID
data "aws_caller_identity" "current" {}

# The S3 database backup buckets daatan-db-backups-<account> and daatan-db-backups-staging-<account>
# were emptied and deleted on 2026-12-22 (Daatan/platform#76), with their public access blocks,
# versioning, lifecycle, encryption, Object Lock and the EC2 role's S3 policy. Prod backups are in
# GCS daatan-prod-backups-654644841675 since 2026-12-03, staging's in daatan-staging-backups-654644841675
# (Daatan/platform gcp/storage.tf).

# The EC2 role daatan-ec2-role-<env> and its instance profile daatan-ec2-profile-<env> followed on
# Mark's go of 2026-12-24 (Daatan/platform#76): every EC2 box was gone by 2026-12-15, and nothing
# else could assume them. Their policies went with them (iam_ssm.tf, secrets_ssm.tf).
