#!/bin/sh
set -eu

fail() {
  printf 'Helicone: %s\n' "$*" >&2
  exit 1
}

case "${1:-}" in
  init)
    [ "$#" -eq 2 ] || fail "usage: $0 init FILE"
    file=$2
    [ ! -e "$file" ] && [ ! -L "$file" ] || fail "refusing to overwrite $file"
    umask 077
    temp=$(mktemp "${file}.XXXXXX")
    trap 'rm -f "$temp"' EXIT
    trap 'exit 1' HUP INT TERM
    for name in S3_ACCESS_KEY S3_SECRET_KEY BETTER_AUTH_SECRET HELICONE_MANUAL_ACCESS_KEY; do
      # 16 bytes (32 hex characters) fit MinIO's access ID. All secrets use 32 bytes.
      bytes=32
      [ "$name" != S3_ACCESS_KEY ] || bytes=16
      value=$(openssl rand -hex "$bytes") || fail "could not generate $name"
      printf '%s=%s\n' "$name" "$value" >> "$temp"
    done
    # Publish a complete, owner-only file. Concurrent initializers cannot replace it.
    ln "$temp" "$file" || fail "could not create $file"
    exit 0
    ;;
  validate|run) ;;
  *) fail "usage: $0 init FILE | validate | run COMMAND [ARG ...]" ;;
esac

: "${S3_ACCESS_KEY:?Set S3_ACCESS_KEY in the installation secrets file}"
: "${S3_SECRET_KEY:?Set S3_SECRET_KEY in the installation secrets file}"
: "${BETTER_AUTH_SECRET:?Set BETTER_AUTH_SECRET in the installation secrets file}"
: "${HELICONE_MANUAL_ACCESS_KEY:?Set HELICONE_MANUAL_ACCESS_KEY in the installation secrets file}"

# Reject the previous published example values on upgrades as well as short keys.
[ "${#S3_ACCESS_KEY}" -ge 3 ] || fail "S3_ACCESS_KEY must have at least three characters"
[ "${#S3_SECRET_KEY}" -ge 8 ] && [ "$S3_SECRET_KEY" != minioadmin ] || fail "rotate S3_SECRET_KEY"
[ "${#BETTER_AUTH_SECRET}" -ge 32 ] && [ "$BETTER_AUTH_SECRET" != MKUcaeqyMD7UBkGeFYY5hwxKS1aB6Vsi ] || fail "rotate BETTER_AUTH_SECRET"
[ "${#HELICONE_MANUAL_ACCESS_KEY}" -ge 32 ] && [ "$HELICONE_MANUAL_ACCESS_KEY" != sk-helicone-rrrrrrr-xxxxxxx-vvvvvvv-wwwwwww ] || fail "rotate HELICONE_MANUAL_ACCESS_KEY"

if [ "$1" = run ]; then
  # A separate pair is supported when Jawn uses a separately provisioned S3 store.
  if [ -n "${MINIO_ROOT_USER:-}" ] || [ -n "${MINIO_ROOT_PASSWORD:-}" ]; then
    : "${MINIO_ROOT_USER:?Set both MinIO root variables or neither}"
    : "${MINIO_ROOT_PASSWORD:?Set both MinIO root variables or neither}"
    [ "${#MINIO_ROOT_USER}" -ge 3 ] || fail "MINIO_ROOT_USER must have at least three characters"
    [ "${#MINIO_ROOT_PASSWORD}" -ge 8 ] && [ "$MINIO_ROOT_PASSWORD" != minioadmin ] || fail "rotate MINIO_ROOT_PASSWORD"
  else
    export MINIO_ROOT_USER="$S3_ACCESS_KEY" MINIO_ROOT_PASSWORD="$S3_SECRET_KEY"
  fi
  shift
  exec "$@"
fi
