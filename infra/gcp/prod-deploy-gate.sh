#!/bin/bash
# What a production deploy to the GCE VM daatan-prod may do (Daatan/platform#74). deploy.yml's
# "Deploy to Production (GCE)" job calls it three times:
#
#   prod-deploy-gate.sh plan           -> expect=<mode> in $GITHUB_OUTPUT (stdout when unset),
#                                         from EVENT, TARGET and PLATFORM
#   prod-deploy-gate.sh vm <status>    the VM must be RUNNING                  (EXPECT)
#   prod-deploy-gate.sh mode <mode>    the VM's mode must be the expected one  (EXPECT)
#
# Exit 0 means go on. Exit 1 with an ::error:: means the job must fail. Nothing is skipped
# quietly: there is no other production that could take the release instead.
#
# The repository variable PROD_PLATFORM is `gce` while daatan-prod serves production. The rule:
# PROD_PLATFORM=gce goes with the VM in mode `active`, and nothing else does.
#   - A v* tag is the production deploy. With the variable unset it fails, so a release cannot go
#     green without reaching production.
#   - A dispatch is an operator asking for one mode: anything else fails. With PROD_PLATFORM=gce
#     only gce-active is accepted. gce-standby and gce-rehearsal are for a VM that is being rebuilt,
#     with the variable unset (Daatan/docs runbooks/prod-restore-gce.md).
set -euo pipefail

out() { printf '%s\n' "$@" >> "${GITHUB_OUTPUT:-/dev/stdout}"; }
fail() { echo "::error::$*"; exit 1; }

case "${1:-}" in
  plan)
    EVENT="${EVENT:-}" TARGET="${TARGET:-}" PLATFORM="${PLATFORM:-}"
    case "$EVENT" in
      push)
        [ "$PLATFORM" = gce ] ||
          fail "a v* tag deploys production only with the repository variable PROD_PLATFORM=gce, got '$PLATFORM': nothing was deployed. Set it once daatan-prod serves production again: gh variable set PROD_PLATFORM -R Daatan/daatan --body gce"
        out expect=active ;;
      workflow_dispatch)
        case "$TARGET" in
          gce-standby | gce-rehearsal | gce-active) EXPECT="${TARGET#gce-}" ;;
          *) fail "a production dispatch needs target gce-active, gce-standby or gce-rehearsal, got '$TARGET'" ;;
        esac
        if [ "$PLATFORM" = gce ] && [ "$EXPECT" != active ]; then
          fail "production runs on the GCE VM (PROD_PLATFORM=gce), so it deploys only in mode active, not $EXPECT"
        fi
        if [ "$PLATFORM" != gce ] && [ "$EXPECT" = active ]; then
          fail "target gce-active needs PROD_PLATFORM=gce first: mode active is production"
        fi
        out "expect=$EXPECT" ;;
      *) fail "unexpected event '$EVENT'" ;;
    esac ;;

  vm)
    STATUS="${2:-}" EXPECT="${EXPECT:?}"
    [ "$STATUS" = RUNNING ] ||
      fail "daatan-prod is ${STATUS:-unknown}; this run needs it running in mode $EXPECT. gha-prod cannot start it: gcloud compute instances start daatan-prod --project daatan --zone europe-west3-a" ;;

  mode)
    MODE="${2:-}" EXPECT="${EXPECT:?}"
    [ "$MODE" = "$EXPECT" ] ||
      fail "daatan-prod is in mode '${MODE:-unknown}', this run expects $EXPECT (PROD_PLATFORM=gce goes with active only; docs/GCP_MIGRATION.md)" ;;

  *) fail "usage: prod-deploy-gate.sh plan | vm <status> | mode <mode>" ;;
esac
