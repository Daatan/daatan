output "vpc_id" {
  description = "VPC ID"
  value       = aws_vpc.main.id
}

# The production EC2 outputs went with the box (Daatan/platform#76). Production is the GCE VM
# `daatan-prod`: Daatan/platform's gcp module outputs its address.

# ====================================================================
# DATABASE BACKUPS
# ====================================================================
output "s3_backup_bucket_production" {
  description = "S3 bucket for production database backups"
  value       = aws_s3_bucket.backups.bucket
}

output "s3_backup_bucket_staging" {
  description = "S3 bucket for staging database backups"
  value       = aws_s3_bucket.backups_staging.bucket
}

# ====================================================================
# DNS & NETWORKING
# ====================================================================
output "route53_zone_id" {
  description = "Route 53 hosted zone ID"
  value       = data.aws_route53_zone.main.zone_id
}

output "route53_name_servers" {
  description = "Name servers to configure in Namecheap"
  value       = data.aws_route53_zone.main.name_servers
}

output "database_connection_string" {
  description = "PostgreSQL connection string for local Docker"
  value       = "postgresql://daatan:PASSWORD@localhost:5432/daatan"
  sensitive   = true
}
