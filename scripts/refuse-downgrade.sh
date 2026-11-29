#!/usr/bin/env bash
# refuse-downgrade.sh <version> <live-version>
#
# Exits 1 when <version> is lower than <live-version>, so a stale v* tag cannot
# replace a newer production release (daatan#2188, daatan#2304). An equal version
# passes, because re-running the live tag is how an accidental downgrade gets
# restored. Deliberate downgrades go through the Rollback workflow (docs/ROLLBACK.md)
# or a manual production dispatch, and neither calls this script.
#
# Fails open: if <live-version> is not X.Y.Z (prod unreachable, health without a
# version), it only warns, because an unreachable prod must not block the deploy
# that may be fixing it.
#
# Called from three places, because a tag's deploy can wait behind another one for
# the deploy-production concurrency slot, and by the time it gets the slot the live
# version may have moved (2026-11-24: v1.84.0 queued behind v1.85.0, then ran):
#   1. deploy.yml resolve-release: early, before staging is waited on;
#   2. deploy.yml deploy-production: first step after the job gets the slot;
#   3. blue-green-deploy.sh: on the box, against the running container, before the swap.
set -euo pipefail

VERSION="${1:-}"
LIVE="${2:-}"

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error::refuse-downgrade.sh: need a release version X.Y.Z, got '${VERSION}'."
  exit 2
fi

if [[ ! "$LIVE" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::warning::Could not read the live production version (got '${LIVE}'); skipping the downgrade check."
  exit 0
fi

LOWEST=$(printf '%s\n%s\n' "$VERSION" "$LIVE" | sort -V | head -1)
if [[ "$VERSION" != "$LIVE" && "$LOWEST" == "$VERSION" ]]; then
  echo "::error::v${VERSION} < live ${LIVE}: refusing a downgrade. Tag the current main HEAD with a version above ${LIVE}, or use the Rollback workflow (docs/ROLLBACK.md) for a deliberate rollback."
  exit 1
fi

echo "✅ v${VERSION} >= live ${LIVE}."
