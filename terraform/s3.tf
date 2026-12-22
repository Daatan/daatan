# Get current AWS account ID
data "aws_caller_identity" "current" {}

# The S3 database backup buckets daatan-db-backups-<account> and daatan-db-backups-staging-<account>
# were emptied and deleted on 2026-12-22 (Daatan/platform#76), with their public access blocks,
# versioning, lifecycle, encryption, Object Lock and the EC2 role's S3 policy. Prod backups are in
# GCS daatan-prod-backups-654644841675 since 2026-12-03, staging's in daatan-staging-backups-654644841675
# (Daatan/platform gcp/storage.tf).

# IAM role for EC2 instances to access S3 backups
# Used by both production and staging instances
resource "aws_iam_role" "ec2_role" {
  name = "daatan-ec2-role-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "ec2.amazonaws.com"
        }
      }
    ]
  })

  tags = {
    Name        = "daatan-ec2-s3-access-${var.environment}"
    Environment = var.environment
    Purpose     = "s3-backup-access"
  }
}

# Instance profile to attach role to EC2
resource "aws_iam_instance_profile" "ec2_profile" {
  name = "daatan-ec2-profile-${var.environment}"
  role = aws_iam_role.ec2_role.name
}

