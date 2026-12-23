#!/usr/bin/env bash
set -euo pipefail

image=${1:?supply an exact image reference}
dir=$(mktemp -d)
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker stop --time 10 "$container" >/dev/null 2>&1 || true; fi
  rm -f -- "$dir/secrets.env" "$dir/missing.log"
  rmdir "$dir"
}
trap cleanup EXIT

if docker run --rm --pull never --network none "$image" true >"$dir/missing.log" 2>&1; then
  echo "The image started without installation credentials." >&2
  exit 1
fi
grep -q 'S3_ACCESS_KEY' "$dir/missing.log"

"$(dirname "$0")/../self-host-secrets.sh" init "$dir/secrets.env"
container=$(docker run -d --rm --pull never --network none --env-file "$dir/secrets.env" "$image")
for ((i=0; i<90; i++)); do
  if docker exec "$container" sh -ec '
    test "$(curl -fsS --max-time 4 -o /dev/null -w "%{http_code}" http://127.0.0.1:8585/healthcheck)" = 200
    curl -fsS --max-time 4 -o /dev/null http://127.0.0.1:3000/
    test "$(curl -fsS --max-time 4 -o /dev/null -w "%{http_code}" http://127.0.0.1:9080/minio/health/live)" = 200
    mc alias set smoke http://127.0.0.1:9080 "$S3_ACCESS_KEY" "$S3_SECRET_KEY" >/dev/null
    for bucket in request-response-storage prompt-body-storage hql-store; do
      mc stat "smoke/$bucket" >/dev/null
    done
  ' >/dev/null 2>&1; then
    docker exec "$container" sh -ec '
      object=smoke/request-response-storage/synthetic-smoke
      printf fixture | mc pipe "$object" >/dev/null
      test "$(mc cat "$object")" = fixture
    '
    echo "Web, Jawn, MinIO, the three buckets and a synthetic storage write/read passed."
    exit 0
  fi
  [[ "$(docker inspect --format '{{.State.Running}}' "$container")" == true ]] || break
  sleep 3
done
echo "The all-in-one container did not pass its startup checks." >&2
exit 1
