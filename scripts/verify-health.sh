#!/bin/bash
#
# DAaTAn Health Check Script (CI-safe)
# Verifies deployment health via HTTP — safe to run from anywhere (CI runners, local, server).
# Does NOT require Docker or local container access.
#
# Usage: ./scripts/verify-health.sh <url> [expected-version]
#   e.g. ./scripts/verify-health.sh https://staging.daatan.com
#   e.g. ./scripts/verify-health.sh https://staging.daatan.com 1.4.17

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

URL=$1
EXPECTED_VERSION=${2:-$EXPECTED_VERSION}  # Accept as arg or env var

if [ -z "$URL" ]; then
    echo -e "${RED}Usage: $0 <url> [expected-version]${NC}"
    exit 1
fi

echo -e "${BLUE}🔍 Verifying deployment at $URL${NC}"

# Check Health and Version (with retries — container may still be starting)
echo -n "Checking Health... "
MAX_RETRIES=18
RETRY_INTERVAL=5
HEALTH_STATUS=""
HEALTH_RESPONSE=""
DEPLOYED_VERSION=""
DEPLOYED_COMMIT=""

for i in $(seq 1 $MAX_RETRIES); do
  CACHE_BUSTER=$(date +%s)
  HEALTH_RESPONSE_FULL=$(curl -s -v "$URL/api/health?cb=$CACHE_BUSTER" 2>&1)
  HEALTH_RESPONSE=$(echo "$HEALTH_RESPONSE_FULL" | grep '^{' | tail -1)
  HEALTH_STATUS=$(echo "$HEALTH_RESPONSE" | grep -oE '"status"\s*:\s*"[^"]*"' | tail -1 | sed 's/.*"\([^"]*\)"$/\1/')
  DEPLOYED_VERSION=$(echo "$HEALTH_RESPONSE" | grep -oE '"version"\s*:\s*"[^"]*"' | tail -1 | sed 's/.*"\([^"]*\)"$/\1/')
  DEPLOYED_COMMIT=$(echo "$HEALTH_RESPONSE" | grep -oE '"commit"\s*:\s*"[^"]*"' | tail -1 | sed 's/.*"\([^"]*\)"$/\1/')

  if [ "$HEALTH_STATUS" = "ok" ]; then
    break
  fi

  if [ "$i" -lt "$MAX_RETRIES" ]; then
    echo -e "\n  Attempt $i/$MAX_RETRIES failed (status='$HEALTH_STATUS'), retrying in ${RETRY_INTERVAL}s..."
    sleep $RETRY_INTERVAL
  fi
done

# Check if health is OK (required)
if [ "$HEALTH_STATUS" != "ok" ]; then
    echo -e "${RED}FAILED${NC}"
    echo -e "  Health Status: ${RED}$HEALTH_STATUS${NC} (after $MAX_RETRIES attempts)"
    echo -e "  Full Response:"
    echo "$HEALTH_RESPONSE"
    exit 1
fi

echo -e "${GREEN}OK${NC}"

# Report deployed version and commit
if [ -n "$DEPLOYED_VERSION" ]; then
    echo -e "  Version: ${GREEN}$DEPLOYED_VERSION${NC}"
fi
if [ -n "$DEPLOYED_COMMIT" ]; then
    echo -e "  Commit:  ${GREEN}${DEPLOYED_COMMIT:0:8}${NC}"
fi

# Validate version matches expected (fail loudly if not)
if [ -n "$EXPECTED_VERSION" ] && [ "$EXPECTED_VERSION" != "skip" ]; then
    echo -n "Checking expected version ($EXPECTED_VERSION)... "
    if [ "$DEPLOYED_VERSION" != "$EXPECTED_VERSION" ]; then
        echo -e "${RED}FAILED${NC}"
        echo -e "  Expected version: ${RED}$EXPECTED_VERSION${NC}"
        echo -e "  Deployed version: ${RED}$DEPLOYED_VERSION${NC}"
        echo -e "  The deployment did not apply the expected version!"
        exit 1
    fi
    echo -e "${GREEN}OK${NC} (version matches)"
fi

# Check OAuth providers endpoint
echo -n "Checking OAuth Providers... "
AUTH_PROVIDERS=$(curl -s "$URL/api/auth/providers?cb=$CACHE_BUSTER")
if echo "$AUTH_PROVIDERS" | grep -q '"google"'; then
    echo -e "${GREEN}OK${NC} (Google provider registered)"
else
    echo -e "${RED}FAILED${NC}"
    echo -e "  Google provider not found in /api/auth/providers"
    echo -e "  Response: $AUTH_PROVIDERS"
    exit 1
fi

# /api/health/auth gives its diagnostics and the live Google check only with the cron secret.
# blue-green-deploy.sh exports .env, so BOT_RUNNER_SECRET is set there; elsewhere the first check
# still passes on the plain answer and the Google check reports WARN (it never blocks a deploy).
CRON_HEADER=()
if [ -n "${BOT_RUNNER_SECRET:-}" ]; then
    CRON_HEADER=(-H "x-cron-secret: ${BOT_RUNNER_SECRET}")
fi

# Check OAuth config validation endpoint
echo -n "Checking OAuth Config... "
AUTH_HEALTH_RESPONSE=$(curl -s -w "\n%{http_code}" "${CRON_HEADER[@]}" "$URL/api/health/auth?cb=$CACHE_BUSTER")
AUTH_HEALTH_BODY=$(echo "$AUTH_HEALTH_RESPONSE" | head -n -1)
AUTH_HEALTH_CODE=$(echo "$AUTH_HEALTH_RESPONSE" | tail -1)

if [ "$AUTH_HEALTH_CODE" = "200" ]; then
    echo -e "${GREEN}OK${NC} (credentials format valid)"
else
    echo -e "${RED}FAILED${NC} (HTTP $AUTH_HEALTH_CODE)"
    echo -e "  OAuth config validation failed — credentials may be misconfigured"
    # Extract errors from JSON response
    AUTH_ERRORS=$(echo "$AUTH_HEALTH_BODY" | grep -oP '"errors"\s*:\s*\[[^\]]*\]' || echo "")
    if [ -n "$AUTH_ERRORS" ]; then
        echo -e "  $AUTH_ERRORS"
    fi
    echo -e "  Full response: $AUTH_HEALTH_BODY"
    exit 1
fi

# Verify OAuth credentials against Google (live validation — warning only, does not block deploy)
echo -n "Verifying Google OAuth credentials... "
VERIFY_RESPONSE=$(curl -s -w "\n%{http_code}" "${CRON_HEADER[@]}" "$URL/api/health/auth?verify=true&cb=$CACHE_BUSTER")
VERIFY_BODY=$(echo "$VERIFY_RESPONSE" | head -n -1)
VERIFY_CODE=$(echo "$VERIFY_RESPONSE" | tail -1)

if [ "$VERIFY_CODE" = "200" ]; then
    echo -e "${GREEN}OK${NC} (Google accepted credentials)"
else
    GOOGLE_ERROR=$(echo "$VERIFY_BODY" | grep -oP '"google_error"\s*:\s*"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/' || echo "unknown")
    echo -e "${YELLOW}WARN${NC} (HTTP $VERIFY_CODE — error: $GOOGLE_ERROR)"
    echo -e "  Google OAuth credentials may be invalid — login could be broken."
    echo -e "  Check /api/health/auth?verify=true and rotate credentials if needed."
fi

echo -e "${GREEN}✅ Health check passed!${NC}"
exit 0
