#!/bin/bash
# What a production deploy to the GCE VM daatan-prod may do (Daatan/platform#74). deploy.yml's
# "Deploy to Production (GCE)" job calls it three times, and each answer is written as key=value
# lines to $GITHUB_OUTPUT (stdout when unset):
#
#   prod-deploy-gate.sh plan           -> expect=<mode> strict=0|1   (from EVENT, TARGET, PLATFORM)
#   prod-deploy-gate.sh vm <status>    -> go=0|1                     (from EXPECT, STRICT)
#   prod-deploy-gate.sh mode <mode>    -> go=0|1                     (from EXPECT, STRICT)
#
# Exit 1 with an ::error:: means the job must fail. go=0 with a ::warning:: means skip the deploy
# and stay green.
#
# The repository variable PROD_PLATFORM says where production runs: `gce` from the window's W1
# (set by hand: gh variable set PROD_PLATFORM -R Daatan/daatan --body gce), anything else before.
# The rule: PROD_PLATFORM=gce goes with the VM in mode `active`, and nothing else does.
#   - A v* tag before the cutover syncs the VM in standby, and a release must not turn red over
#     it: a stopped VM (Mark parks it until the rehearsal, and gha-prod cannot start it) and a VM
#     holding the rehearsal copy are skipped with a warning.
#   - A v* tag after the cutover is the production deploy: the VM must be running and active.
#   - A dispatch (target gce-standby, gce-rehearsal or gce-active) is an operator asking for that
#     mode: anything else fails. After the cutover only gce-active is accepted.
set -euo pipefail

out() { printf '%s\n' "$@" >> "${GITHUB_OUTPUT:-/dev/stdout}"; }
fail() { echo "::error::$*"; exit 1; }

case "${1:-}" in
  plan)
    EVENT="${EVENT:-}" TARGET="${TARGET:-}" PLATFORM="${PLATFORM:-}"
    case "$EVENT" in
      push)
        if [ "$PLATFORM" = gce ]; then out expect=active strict=1; else out expect=standby strict=0; fi ;;
      workflow_dispatch)
        case "$TARGET" in
          gce-standby | gce-rehearsal | gce-active) EXPECT="${TARGET#gce-}" ;;
          *) fail "a production dispatch to the GCE VM needs target gce-standby, gce-rehearsal or gce-active, got '$TARGET'" ;;
        esac
        if [ "$PLATFORM" = gce ] && [ "$EXPECT" != active ]; then
          fail "production runs on the GCE VM (PROD_PLATFORM=gce), so it deploys only in mode active, not $EXPECT"
        fi
        if [ "$PLATFORM" != gce ] && [ "$EXPECT" = active ]; then
          fail "target gce-active needs PROD_PLATFORM=gce first (the window's W1): mode active is production"
        fi
        out "expect=$EXPECT" strict=1 ;;
      *) fail "unexpected event '$EVENT'" ;;
    esac ;;

  vm)
    STATUS="${2:-}" EXPECT="${EXPECT:?}" STRICT="${STRICT:?}"
    if [ "$STATUS" = RUNNING ]; then
      out go=1
    elif [ "$STRICT" = 0 ]; then
      echo "::warning::daatan-prod is ${STATUS:-unknown}: nothing deployed to the GCE VM. It stays stopped until the rehearsal; gha-prod cannot start it."
      out go=0
    else
      fail "daatan-prod is ${STATUS:-unknown}; this run needs it running in mode $EXPECT. gha-prod cannot start it: gcloud compute instances start daatan-prod --project daatan --zone europe-west3-a"
    fi ;;

  mode)
    MODE="${2:-}" EXPECT="${EXPECT:?}" STRICT="${STRICT:?}"
    if [ "$MODE" = "$EXPECT" ]; then
      out go=1
    elif [ "$STRICT" = 0 ] && [ "$MODE" = rehearsal ]; then
      echo "::warning::daatan-prod is in mode rehearsal: a tag does not deploy over the rehearsal database. Dispatch target gce-rehearsal to deploy there."
      out go=0
    else
      fail "daatan-prod is in mode '${MODE:-unknown}', this run expects $EXPECT (PROD_PLATFORM=gce goes with active only; docs/GCP_MIGRATION.md)"
    fi ;;

  *) fail "usage: prod-deploy-gate.sh plan | vm <status> | mode <mode>" ;;
esac
