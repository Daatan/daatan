# Get latest Ubuntu 24.04 AMI
data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

# ====================================================================
# PRODUCTION INSTANCE (daatan.com)
# ====================================================================
# t3.medium instance for production workloads (upsized from t3.small, #1133)
# Hosts daatan-app (production) + daatan-postgres (production DB)
# DNS: daatan.com, www.daatan.com
resource "aws_instance" "production" {
  ami                         = data.aws_ami.ubuntu.id
  instance_type               = var.ec2_instance_type_prod
  key_name                    = var.ssh_key_name
  subnet_id                   = aws_subnet.public_a.id
  vpc_security_group_ids      = [aws_security_group.ec2.id]
  iam_instance_profile        = aws_iam_instance_profile.ec2_profile.name
  associate_public_ip_address = true

  root_block_device {
    # 60, not 40: Postgres (~10 GB volume, ~4 GB gzip dump), the kept pre-migrate dump and
    # ~2.9 GB of images per release filled 40 GB and broke backups and a deploy (daatan#2168).
    # Grows in place (ModifyVolume); the partition/filesystem are then grown on the box.
    volume_size           = 60
    volume_type           = "gp3"
    delete_on_termination = true
    encrypted             = true
  }

  user_data = <<-EOF
    #!/bin/bash
    set -e
    exec > >(tee /var/log/user-data.log|logger -t user-data -s 2>/dev/console) 2>&1

    # Update system
    apt-get update
    apt-get upgrade -y
    apt-get install -y ca-certificates curl gnupg unzip jq git

    # Install Docker
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
    chmod a+r /etc/apt/keyrings/docker.gpg

    echo \
      "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \
      $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
      tee /etc/apt/sources.list.d/docker.list > /dev/null

    apt-get update
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

    # Install AWS CLI
    curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip"
    unzip -q awscliv2.zip
    ./aws/install
    rm -rf aws awscliv2.zip

    # Add ubuntu user to docker group
    usermod -aG docker ubuntu

    # Enable Docker service
    systemctl enable docker
    systemctl start docker

    # Swap (daatan#1725 proposal 2): a shock absorber, not a leak fix. Turns "instant
    # page-cache thrash into a global OOM kill" into "gradual slowdown", giving
    # prod-ec2-swap-high (terraform/monitoring.tf, >=25% for 15 min) time to actually
    # fire as an early warning instead of the box going straight from healthy to
    # OOM-killed. This block only runs for an instance created fresh from this
    # user_data (ignore_changes below means it never touches the running instance);
    # see the swap-now runbook in docs/DEPLOYMENT.md for applying it to a live box.
    if [ ! -f /swapfile ]; then
      fallocate -l 2G /swapfile
      chmod 600 /swapfile
      mkswap /swapfile
      swapon /swapfile
      echo '/swapfile none swap sw 0 0' >> /etc/fstab
    fi

    # Bootstrap only (daatan#2022). Restoring prod onto a fresh box (clone, .env from
    # Secrets Manager, ECR login, DB restore from S3 *before* the app starts, migrations via
    # the -migrations image, TLS, EIP) is the runbook Daatan/docs runbooks/prod-restore.md,
    # drilled 2026-10-25 (platform#42). The old "zero touch" block here could not work: no
    # ECR login, a dead `prisma migrate` exec, and it migrated an empty DB before any restore.
    mkdir -p /home/ubuntu/app
    chown ubuntu:ubuntu /home/ubuntu/app

    echo "Bootstrap complete: follow runbooks/prod-restore.md" > /home/ubuntu/setup-complete.txt
  EOF

  user_data_replace_on_change = false

  tags = {
    Name        = "daatan-backend"
    Environment = "prod"
    Project     = "daatan"
    ManagedBy   = "terraform"
  }

  lifecycle {
    ignore_changes  = [ami, user_data]
    prevent_destroy = true
  }
}

# Elastic IP for production instance
resource "aws_eip" "production" {
  instance = aws_instance.production.id
  domain   = "vpc"

  tags = {
    Name = "daatan-production-eip"
  }

  lifecycle {
    prevent_destroy = true
  }
}

# ====================================================================
# STAGING INSTANCE: removed (Daatan/platform#76)
# ====================================================================
# The AWS staging box (i-0406d237ca5d92cdf, EIP 63.180.208.34) is destroyed in the AWS exit.
# Staging has run on the GCE VM `daatan-staging` since 2026-12-04 (Daatan/platform#71), and
# staging.daatan.com points there (route53.tf). Its stop schedule and alarms went with it.
