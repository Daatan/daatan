# Secrets for Environment Variables (.env)
resource "aws_secretsmanager_secret" "env_vars" {
  name        = "daatan-env-${var.environment}"
  description = "Environment variables for DAATAN ${var.environment} environment"

  # Allow deletion without recovery window for easier cleanup in dev/staging
  recovery_window_in_days = var.environment == "prod" ? 30 : 0

  tags = {
    Name = "daatan-env-${var.environment}"
  }
}

resource "aws_secretsmanager_secret_version" "env_vars" {
  secret_id     = aws_secretsmanager_secret.env_vars.id
  secret_string = "Please update this manually in AWS Console with real .env content"

  lifecycle {
    ignore_changes = [secret_string] # Prevent Terraform from overwriting manual updates
  }
}

# `daatan-deploy-key-<env>` (SSH deploy key) was removed 2026-08-21 (Daatan/docs#122), and
# `daatan-github-token` (the PAT the EC2 boxes cloned with) on Mark's go of 2026-12-24
# (Daatan/platform#76): no box is left to read it. Its config had `recovery_window_in_days = 0`, so a
# Terraform destroy would have been final. Schedule it for deletion with a 30-day window through the
# API first; the next targeted apply then only drops it from the state.
