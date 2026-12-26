terraform {
  required_version = ">= 1.5"

  backend "s3" {
    bucket  = "daatan-terraform-state"
    region  = "eu-central-1"
    encrypt = true
    # key and dynamodb_table are provided via backend-*.hcl config files
    # Use: terraform init -backend-config=backend-staging.hcl
  }

  required_providers {
    aws = {
      source = "hashicorp/aws"
      # nodejs24.x (ses.tf, telegram_alerts.tf) is unknown to 5.x providers (daatan#2500).
      version = "~> 6.22"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.0"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = "daatan"
      Environment = var.environment
      ManagedBy   = "terraform"
    }
  }

  ignore_tags {
    key_prefixes = ["awsApplication"]
  }
}

# Billing alarms must live in us-east-1 regardless of infrastructure region
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = {
      Project     = "daatan"
      Environment = var.environment
      ManagedBy   = "terraform"
    }
  }
}

