# Route 53 Hosted Zone — now owned by the platform/foundation stack, not here.
# This app stack only manages records; it looks the zone up by id so a service
# repo never reaches "up" into an app's state and the staging backend can't
# create a duplicate zone. See Daatan/platform foundation/route53.tf.
data "aws_route53_zone" "main" {
  zone_id = "Z0878807J7QMMQ2P8AA2" # daatan.com
}

# ====================================================================
# PRODUCTION DOMAIN RECORDS (daatan.com)
# ====================================================================
# The apex, `prod`, `api` and `elections` all answer with local.prod_ip: since the prod cutover
# (Daatan/platform#74, step W5) the GCE VM daatan-prod's reserved static address, 35.198.68.225
# (`daatan-prod-ip` in Daatan/platform's gcp module). Before it, the AWS prod box's EIP
# (aws_eip.production, 3.126.238.216); a rollback flips this one value back, applied with -target
# on these four records. Keep the value literal, as for staging below, so that a flip is a one-line
# diff and no other change to this file can move prod DNS. Daatan/platform's Cloud DNS copy
# (gcp/dns.tf) must carry the same value and TTLs.
locals {
  prod_ip = "35.198.68.225"
}

# Root domain A record pointing to production. TTL 60 (was 300) so the cutover and any rollback
# take effect within a minute.
resource "aws_route53_record" "root" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = var.domain_name
  type    = "A"
  ttl     = 60
  records = [local.prod_ip]
}

# Legacy prod subdomain A record, same target as the root domain. Live in Route53
# since before this repo's Terraform history began (never added via IaC — see
# docs#79); imported rather than deleted since decommissioning wasn't the call.
# TTL 60 matches the live record as found, distinct from this file's usual 300.
resource "aws_route53_record" "prod" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "prod.${var.domain_name}"
  type    = "A"
  ttl     = 60
  records = [local.prod_ip]
}

# API subdomain pointing to production. Mark 12-06: it moves with the apex as it is, with no
# certificate (HTTP redirects; HTTPS was already broken). TTL 60 (was 300).
resource "aws_route53_record" "api" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "api.${var.domain_name}"
  type    = "A"
  ttl     = 60
  records = [local.prod_ip]
}

# Elections subdomain (elections.daatan.com) → production. TTL 60 (was 300). Served by the
# elections container (Daatan/elections) behind the same daatan-nginx, with its own certificate;
# nginx server block in infra/nginx/nginx-prod-ssl.conf.
resource "aws_route53_record" "elections" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "elections.${var.domain_name}"
  type    = "A"
  ttl     = 60
  records = [local.prod_ip]
}

# WWW CNAME pointing to root
resource "aws_route53_record" "www" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "www.${var.domain_name}"
  type    = "CNAME"
  ttl     = 300
  records = [var.domain_name]
}

# ====================================================================
# STAGING DOMAIN RECORDS (staging.daatan.com)
# ====================================================================
# Staging runs on the GCE VM daatan-staging (Daatan/platform#71). This is its reserved static
# address (daatan-staging-ip, kept in Daatan/platform's gcp module), so the VM's nightly stop does
# not change it. The AWS staging EIP no longer serves either name. Daatan/platform's Cloud DNS copy
# of the zone (gcp/dns.tf) must carry the same value.
locals {
  staging_gce_ip = "34.89.144.157"
}

# Staging subdomain A record pointing to the staging VM
resource "aws_route53_record" "staging" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "staging.${var.domain_name}"
  type    = "A"
  ttl     = 60
  records = [local.staging_gce_ip]
}

# Next testbed subdomain A record pointing to the staging VM
resource "aws_route53_record" "next" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "next.${var.domain_name}"
  type    = "A"
  ttl     = 60
  records = [local.staging_gce_ip]
}

# SES Verification TXT record
resource "aws_route53_record" "ses_verification" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "_amazonses.${var.domain_name}"
  type    = "TXT"
  ttl     = 300
  records = [aws_ses_domain_identity.main.verification_token]
}

# SES MX Records (Inbound Mail)
resource "aws_route53_record" "mx" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = var.domain_name
  type    = "MX"
  ttl     = 300
  records = [
    "10 inbound-smtp.${var.aws_region}.amazonaws.com"
  ]
}

# SES DKIM Records
resource "aws_route53_record" "dkim" {
  count   = 3
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "${element(aws_ses_domain_dkim.main.dkim_tokens, count.index)}._domainkey.${var.domain_name}"
  type    = "CNAME"
  ttl     = 600
  records = ["${element(aws_ses_domain_dkim.main.dkim_tokens, count.index)}.dkim.amazonses.com"]
}

# Root TXT record: SPF + Google site verification (must all be in one recordset)
resource "aws_route53_record" "spf" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = var.domain_name
  type    = "TXT"
  ttl     = 300
  records = [
    "v=spf1 include:amazonses.com include:resend.com ~all",
    "google-site-verification=ATwti6XWdVyDu_RJlJhqcBsq-Z_lkjA7nq8ooac",
    "google-site-verification=d1d667f41fecd0d0",
  ]
}

# DMARC Record
# Aggregate reports (rua) go to Postmark's free DMARC monitoring service,
# which parses the raw XML into human-readable digests. p=none = monitor only.
resource "aws_route53_record" "dmarc" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "_dmarc.${var.domain_name}"
  type    = "TXT"
  ttl     = 300
  records = [
    "v=DMARC1; p=none; pct=100; rua=mailto:re+qh4cxpbzeku@dmarc.postmarkapp.com; sp=none; aspf=r;"
  ]
}

# SES MAIL FROM MX and SPF records
resource "aws_route53_record" "mail_from_mx" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = aws_ses_domain_mail_from.main.mail_from_domain
  type    = "MX"
  ttl     = 300
  records = ["10 feedback-smtp.${var.aws_region}.amazonses.com"]
}

resource "aws_route53_record" "mail_from_spf" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = aws_ses_domain_mail_from.main.mail_from_domain
  type    = "TXT"
  ttl     = 300
  records = ["v=spf1 include:amazonses.com ~all"]
}

# Resend: verifies daatan.com as a sending domain for the app's email (daatan#2499). Values come
# from Resend's dashboard (domain daatan.com, region eu-west-1, in the Resend team that owns the
# prod RESEND_API_KEY); they are public. Receiving is OFF in Resend, so its apex MX is deliberately
# NOT added: the apex MX above stays SES inbound. Mirrored in Daatan/platform gcp/dns.tf.
resource "aws_route53_record" "resend_dkim" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "resend._domainkey.${var.domain_name}"
  type    = "TXT"
  ttl     = 300
  records = ["p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCvyaZhu1qyXEIFizihFjfussFtGl2n28ywGQTv12qtZeKFzU+ZS1ZwoKoSlR71czdWvVbqNgDXQ8rJJodoxOozOGbBNQJSoQb9QnyLiiM11Sb0wxdlhmv5+T+DhK/5DHK/kY7ol0iZzzKy9ttcgAHS6M10k0m0zqwWtnIBwPvTHQIDAQAB"]
}

# Resend's Return-Path (bounce) subdomain, `send` (the default Custom Return-Path).
resource "aws_route53_record" "resend_send" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "send.${var.domain_name}"
  type    = "CNAME"
  ttl     = 300
  records = ["send.forge.rmta.net"]
}

# Resend's second sending-path record for region eu-west-1.
resource "aws_route53_record" "resend_rsend" {
  zone_id = data.aws_route53_zone.main.zone_id
  name    = "rsend.${var.domain_name}"
  type    = "CNAME"
  ttl     = 300
  records = ["rsend-euw1.forge.rmta.net"]
}

