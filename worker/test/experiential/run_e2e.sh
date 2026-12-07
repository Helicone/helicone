#!/usr/bin/env bash
# End-to-end proof of the Experiential log ingest:
#   worker (workerd via vitest-pool-workers) -> POST /api/helicone/ingest/v1/logs
#   -> capture segment -> capture ETL -> ClickHouse requests row + body object.
#
# The platform side is the one-process harness in the platform repo
# (scripts/helicone/e2e_log_ingest.py: the real ingest route, segment writer and
# capture ETL over moto S3/KMS and a local ClickHouse). Start it first with the
# same --helicone-org, --verify-file and --result-file, then run this.
#
# Environment:
#   EXPERIENTIAL_INGEST_URL     the harness (e.g. http://127.0.0.1:18925)
#   EXPERIENTIAL_INGEST_SECRET  the ingest secret
#   E2E_ORG_ID                  the Helicone org the harness linked
#   E2E_VERIFY_FILE             where to write the request id for the harness
#   E2E_RESULT_FILE             the harness's verdict
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${EXPERIENTIAL_INGEST_URL:?}" "${EXPERIENTIAL_INGEST_SECRET:?}" "${E2E_ORG_ID:?}"
: "${E2E_VERIFY_FILE:?}" "${E2E_RESULT_FILE:?}"
export E2E_REQUEST_ID="$(uuidgen | tr 'A-Z' 'a-z')"
started=$(python3 -c 'import time;print(time.time())')
npx vitest run --config test/experiential/vitest.e2e.config.mts
posted=$(python3 -c 'import time;print(time.time())')
printf '%s' "$E2E_REQUEST_ID" > "$E2E_VERIFY_FILE"
for _ in $(seq 1 300); do
  [ -s "$E2E_RESULT_FILE" ] && break
  sleep 0.5
done
landed=$(python3 -c 'import time;print(time.time())')
python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); [print(("PASS " if v else "FAIL ")+k) for k,v in r.get("checks",{}).items()]; print(r.get("error","")); sys.exit(0 if r.get("ok") else 1)' "$E2E_RESULT_FILE"
python3 -c "print(f'row verified {float($landed) - float($posted):.1f} s after the worker answered (vitest start to post: {float($posted) - float($started):.1f} s)')"
