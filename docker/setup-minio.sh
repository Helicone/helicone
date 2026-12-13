#!/bin/sh
set -eu

: "${MINIO_ROOT_USER:?MinIO access ID is required}"
: "${MINIO_ROOT_PASSWORD:?MinIO secret is required}"
endpoint=${1:?supply an internal MinIO URL}
# In Compose the health check has already passed. Supervisor starts both jobs together.
if [ "${2:-}" = --wait ]; then
  until curl -fsS "$endpoint/minio/health/live" >/dev/null 2>&1; do sleep 2; done
fi

umask 077
config=$(mktemp -d)
trap 'rm -rf "$config"' EXIT
mc --config-dir "$config" alias set localminio "$endpoint" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null
for bucket in "${S3_BUCKET_NAME:-request-response-storage}" "${S3_PROMPT_BUCKET_NAME:-prompt-body-storage}" hql-store; do
  mc --config-dir "$config" mb --ignore-existing "localminio/$bucket"
done
