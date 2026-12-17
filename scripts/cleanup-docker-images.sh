#!/bin/bash
#
# Prune old daatan-app Docker images so the host does not run out of disk
# during a deploy. Keeps the most recent N app tags and N migrations tags
# (default: 3 of each). Never removes an image currently referenced by a
# running container, because `docker rmi` fails loudly on those.
#
# Usage: IMAGE_REPO=<registry/path/image> cleanup-docker-images.sh [KEEP_COUNT]
# Designed to run on the server, before a pull.
#

set -u

KEEP_COUNT="${1:-3}"
# Which repository's images to prune, without a tag. infra/gcp/deploy-on-vm.sh runs this once
# for the app image and once for the migrations image. No default: guessing a repository would
# prune nothing and still look like a successful cleanup.
: "${IMAGE_REPO:?set IMAGE_REPO to the image repository to prune}"

echo "🧹 Cleaning up old Docker images (keeping last $KEEP_COUNT app + $KEEP_COUNT migrations tags)..."
echo "   Disk before:"
df -h / | awk 'NR==2 {print "   " $0}'

# List all tags of that repository on this host, sorted by creation date
# (newest first). `-migrations` tags are counted apart from app tags, for a repository that
# holds both; in Artifact Registry the migrations image has a repository of its own.
all_tags=$(docker images "$IMAGE_REPO" --format '{{.Tag}}|{{.CreatedAt}}' | sort -t'|' -k2 -r)

# App tags: everything that does NOT end in -migrations
app_tags=$(echo "$all_tags" | awk -F'|' '$1 !~ /-migrations$/ {print $1}')
mig_tags=$(echo "$all_tags" | awk -F'|' '$1 ~  /-migrations$/ {print $1}')

# Drop the KEEP_COUNT newest from each list; the rest are candidates for removal.
app_remove=$(echo "$app_tags" | tail -n +$((KEEP_COUNT + 1)))
mig_remove=$(echo "$mig_tags" | tail -n +$((KEEP_COUNT + 1)))

removed=0
for tag in $app_remove $mig_remove; do
    # `docker rmi` fails for images backing a running container, which is
    # exactly what we want — those stay. We swallow the error so one
    # in-use tag doesn't abort the whole pass.
    # -f forces untag even if the image has multiple tags, but Docker still
    # refuses to remove an image backing a RUNNING container, so this stays safe.
    if docker rmi -f "$IMAGE_REPO:$tag" >/dev/null 2>&1; then
        echo "   removed: $tag"
        removed=$((removed + 1))
    fi
done

echo "   Removed $removed tags."

# Deploys pull by digest, so once the local staging-latest/latest tag moves on
# the previous image is left with no tag at all — invisible to the pass above,
# and not "dangling" to `docker system prune` either (it still has a repo
# digest). Keep the newest 2*KEEP_COUNT of these (app and migrations images
# can't be told apart by tag here) and remove the rest by ID. Plain
# `docker rmi` (no -f) refuses images used by any container or still carrying
# a tag, so nothing in use goes.
digest_only=$(docker images --digests "$IMAGE_REPO" --format '{{.Tag}}|{{.CreatedAt}}|{{.ID}}' \
    | awk -F'|' '$1 == "<none>"' | sort -t'|' -k2 -r | awk -F'|' '!seen[$3]++ {print $3}' \
    | tail -n +$((KEEP_COUNT * 2 + 1)))
removed_untagged=0
for id in $digest_only; do
    if docker rmi "$id" >/dev/null 2>&1; then
        removed_untagged=$((removed_untagged + 1))
    fi
done
echo "   Removed $removed_untagged untagged (pulled-by-digest) images."

# Drop dangling layers left behind by the rmi passes.
docker system prune -f >/dev/null 2>&1 || true

echo "   Disk after:"
df -h / | awk 'NR==2 {print "   " $0}'
