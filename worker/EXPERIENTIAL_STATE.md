# The worker's state on Experiential's infrastructure

Everything this worker keeps on Cloudflare (Durable Objects and Workers KV)
moves to Experiential's stores, one piece at a time, with no interruption. The
design, the parity proof and the owner's runbook are in Experiential's
`docs/helicone-cf-state.md` (platform repo) and
`helicone-exports/migration/cf-state-design.md`.

## Modes (worker vars, all default `off`)

| Var | Values | What it moves |
|---|---|---|
| `EXPERIENTIAL_STATE_URL`, `EXPERIENTIAL_STATE_SECRET` | the state service origin and its bearer secret | required for any mode below; unset keeps every mode `off` |
| `EXPERIENTIAL_RATE_LIMIT_MODE` | `off`, `shadow`, `experiential` | `BUCKET_RATE_LIMITER` (header and stored policies) |
| `EXPERIENTIAL_CACHE_MODE` | `off`, `dual`, `experiential` | `CACHE_KV` response cache |
| `EXPERIENTIAL_TIER_LIMIT_MODE` | `off`, `experiential` | `RATE_LIMITER` (per-org RPM, log priority only) |
| `EXPERIENTIAL_STATE_SHADOW_HEADER` | `true` (previews only) | waits for the comparison and answers it in `Helicone-State-Shadow` |

- `shadow`: the object decides; the same call runs on Experiential with the same
  instant (`nowMs`) after the response. A bucket Experiential did not have, or
  one that disagreed, is overwritten with the object's state (`getState`), so
  Experiential warm-starts from the object's exact counts.
- `experiential`: Experiential decides; the object runs the same call after the
  response and is overwritten (`setState`) when it disagreed, so falling back
  to `shadow` or `off` resumes from current counts. An Experiential call that
  fails or takes over 1.5 s falls back to the object for that request.
- Cache `dual`: CACHE_KV answers and every save also goes to Experiential;
  `experiential`: Experiential answers, a slot it lacks is read from CACHE_KV
  until the KV entries' TTLs pass, saves go to Experiential only.

## Parity

`test/rate-limit/experientialParity.spec.ts` replays Experiential's generated
vectors (`test/rate-limit/vectors/`, copied from the platform repo's
`explabs/helicone/testdata/`) against the real `BucketRateLimiterDO`, the policy
parser and bucket naming, `getCacheSettings` and `responseCacheDigest`.
Experiential replays the same files against its MemoryDB script.
