output "vpc_id" {
  description = "VPC ID"
  value       = aws_vpc.main.id
}

# The production EC2 outputs went with the box (Daatan/platform#76). Production is the GCE VM
# `daatan-prod`: Daatan/platform's gcp module outputs its address.

# The S3 backup buckets went on 2026-12-22 (Daatan/platform#76); prod backups are in GCS
# daatan-prod-backups-654644841675 (Daatan/platform gcp/storage.tf).

output "database_connection_string" {
  description = "PostgreSQL connection string for local Docker"
  value       = "postgresql://daatan:PASSWORD@localhost:5432/daatan"
  sensitive   = true
}
