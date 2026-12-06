// Stubs for scripts that talk to GCS through gcloud (DEPLOY_PLATFORM=gcp, Daatan/platform#74).
// Imported by the script tests; not a test file itself.

// GCS is the directory $STUB_DIR/gcs. Answers the gcloud calls backup-db.sh and verify-backup.sh
// make: `storage objects list <glob> --format=value(name,size)` (direct children of backups/
// only, like the real glob), `storage objects describe`, `storage cp` in all three directions.
// Refuses `rm` the way the bucket's 14-day retention does; exits 2 on anything else.
// Every call is appended to $STUB_DIR/gcloud.log.
export const GCLOUD_STUB = `#!/bin/bash
echo "$*" >> "$STUB_DIR/gcloud.log"
G="$STUB_DIR/gcs"
pos=()
for a in "$@"; do case "$a" in --*) ;; *) pos+=("$a") ;; esac; done
k() { echo "\${1#gs://*/}"; }
case "\${pos[0]} \${pos[1]} \${pos[2]}" in
  "storage objects list")
    # Only the glob the scripts use: a wider one (backups/**) would also list incoming/.
    case "\${pos[3]}" in gs://*/backups/\\*.sql.gz) ;; *) echo "gcloud stub: unexpected glob \${pos[3]}" >&2; exit 2 ;; esac
    [ -z "\${PREV_BYTES_STUB:-}" ] || printf 'backups/20261201T160015Z.sql.gz\\t%s\\n' "$PREV_BYTES_STUB"
    for f in "$G"/backups/*.sql.gz; do
      if [ -e "$f" ]; then printf 'backups/%s\\t%s\\n' "$(basename "$f")" "$(stat -c %s "$f")"; fi
    done
    ;;
  "storage objects describe") stat -c %s "$G/$(k "\${pos[3]}")" ;;
  "storage cp "*)
    src="\${pos[2]}"; dst="\${pos[3]}"
    if [ "$src" = - ]; then
      f="$G/$(k "$dst")"; mkdir -p "$(dirname "$f")"; cat > "$f"
      if [ "\${STUB_CORRUPT:-0}" = 1 ]; then truncate -s $(( $(stat -c %s "$f") / 2 )) "$f"; fi
    elif [ "$dst" = - ]; then
      cat "$G/$(k "$src")"
    else
      f="$G/$(k "$dst")"; mkdir -p "$(dirname "$f")"; cp "$G/$(k "$src")" "$f"
    fi
    ;;
  "storage rm "*) echo "ERROR: object is subject to the bucket's retention policy" >&2; exit 1 ;;
  *) echo "gcloud stub: unexpected call: \${pos[*]}" >&2; exit 2 ;;
esac
`

// Records its arguments in $STUB_DIR/<name>.log and does nothing else.
export const RECORD_STUB = (name: string) => `#!/bin/bash
echo "$*" >> "$STUB_DIR/${name}.log"
`
