# jawn on Experiential's infrastructure

jawn (this REST API) can run on Experiential's cluster and read Experiential's
ClickHouse and body storage instead of Helicone's ClickHouse, SQS and S3. The
dashboard (`web/`) and the SDKs call it exactly as before. Two switches choose the
backends; each defaults to Helicone's, so unsetting them is the rollback.

| Switch | Default | Experiential |
|---|---|---|
| `CLICKHOUSE_BACKEND` | `helicone` | `experiential`: queries go to Experiential's Helicone compatibility database, each scoped to the caller's organization |
| `HELICONE_BODY_STORE` | `s3` | `experiential`: request and response bodies come from Experiential's body route through signed links |
| `POSTGRES_BACKEND` | `helicone` | `experiential`: jawn, web and the worker use Experiential's Postgres through its `helicone` compatibility schema (below) |

## What changes in experiential mode

- **ClickHouse.** The client connects to `CLICKHOUSE_COMPAT_DATABASE` (default
  `helicone_compat`), where views named and shaped like Helicone's tables
  (`request_response_rmt`, `cache_metrics`, `organization_properties`,
  `hidden_property_keys`, `tags`, `organization_ptb_spend_mv`, `rate_limit_log`)
  are built from Experiential's request store. Every query carries the organization
  it serves (`SQL_helicone_organization_id`, and `quota_key`): the auth middleware
  opens a scope for the authenticated organization
  (`src/lib/db/experientialClickhouse.ts`), and Experiential's row policies return
  only that organization's rows. A query outside any scope fails before it is sent.
  Time and memory caps are the ClickHouse login's profile, not the query's.
- **Writes.** jawn never writes request rows there (Experiential's ingest does). A
  property or score added to a request becomes one row in `request_annotations`;
  hiding or restoring a property key is one event row (no `ALTER ... DELETE`); session
  tags insert into `tags` as before. The legacy `properties_v3` and
  `property_with_response_v1` writes are skipped.
- **Bodies.** Where jawn handed out a pre-signed S3 URL for a request body, it signs
  a link to Experiential's `GET /api/helicone/bodies` (HMAC-SHA256 with a shared
  key, at most a day long, `src/lib/shared/db/experientialBodyLinks.ts`). The route
  answers the same `{"request", "response"}` document with any-origin CORS. A dataset
  copy of a request body reads it through that link. Request assets (images) are not
  available. Prompt bodies, dataset rows and HQL exports use the S3 bucket named by
  `S3_BUCKET_NAME`, `S3_PROMPT_BUCKET_NAME` and `HQL_STORE_BUCKET`: point them at an
  Experiential bucket.
- **Consumers.** jawn is the REST API only. It refuses to start with
  `SQS_ENABLED=true` in experiential mode.
- **Not served** (no organization scope, so they fail): public provider status,
  public model comparison, the admin cross-organization reports, the admin HQL, and
  the reseller customer views of other organizations.

## The dashboard's own ClickHouse reads (web/)

Some dashboard pages query ClickHouse from `web/` server code, not through jawn: the
Cache page, rate limits, error codes, feedback, property metrics, active users. The
same switch applies there (`web/lib/api/db/experientialClickhouse.ts`): with
`CLICKHOUSE_BACKEND=experiential` on the web deployment, `withAuth` scopes the request
to the signed-in organization and `dbQueryClickhouse` reads the compatibility database
with that organization named. Set on the web deployment: `CLICKHOUSE_BACKEND`,
`CLICKHOUSE_HOST`, `CLICKHOUSE_USER` / `CLICKHOUSE_PASSWORD` (the dashboard login, as
jawn's) and optionally `CLICKHOUSE_COMPAT_DATABASE`. Web's cross-organization admin and
public stats routes (`/api/stats`, `/api/public-stats`) have no organization and fail in
this mode. The legacy `/api/properties/*` routes read `properties_v3`, which no page
calls and the compatibility layer does not provide. `web/lib/api/db/__tests__/
experientialCompat.test.ts` compares every page query on both sides (same seed as below,
`npx tsx --test`).

## Environment contract

| Variable | Value on Experiential's cluster |
|---|---|
| `CLICKHOUSE_BACKEND` | `experiential` |
| `CLICKHOUSE_HOST` | Experiential's ClickHouse read endpoint (HTTPS) |
| `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` | the deployment's dashboard login (Experiential `HELICONE_JAWN_CLICKHOUSE_*`) |
| `CLICKHOUSE_HQL_USER`, `CLICKHOUSE_HQL_PASSWORD` | the deployment's HQL login (Experiential `HELICONE_HQL_CLICKHOUSE_*`) |
| `CLICKHOUSE_COMPAT_DATABASE` | `helicone_compat` (unset) |
| `HELICONE_BODY_STORE` | `experiential` |
| `EXPERIENTIAL_BODY_LINK_BASE_URL` | the Experiential API origin, for example `https://api.experientiallabs.ai` |
| `EXPERIENTIAL_BODY_LINK_KEY` | the same 32+ byte secret as Experiential's `EXPLABS_HELICONE_BODY_LINK_KEY` |
| `S3_BUCKET_NAME`, `S3_PROMPT_BUCKET_NAME`, `HQL_STORE_BUCKET`, `S3_REGION` | an Experiential bucket; credentials from the pod's role (leave `S3_ACCESS_KEY` empty) |
| `SQS_ENABLED` | `false` |
| `PORT` | `8585`; liveness `GET /healthcheck`, readiness `GET /readyz` |
| `JAWN_SHUTDOWN_DRAIN_SECONDS` | `20`: after SIGTERM, `/readyz` answers 503 while jawn keeps serving for this long, then it stops (0, the default, stops at once) |
| `LOG_SINK` | the async-log routes: `sqs` (default), `both` (queue path plus an unmetered shadow copy to Experiential's ingest; the queue path stays authoritative), `experiential` |
| `EXPERIENTIAL_CONSUMER_QUEUE_URL` | only on the log consumer deployment (below); needs `CLICKHOUSE_BACKEND=experiential` |
| everything else | as Helicone's task definition (Supabase, Redis, Stripe, manual access key, ...) |

The image is `valhalla/dockerfile_experiential` (API only, non-root).

## Postgres: the compatibility schema (POSTGRES_BACKEND=experiential)

Helicone's Postgres moves into Experiential's own tables; Helicone's apps keep their SQL
and their supabase-js calls through a schema of views named `helicone`, one per Helicone
table, with Helicone's column names and order (Experiential's
`docs/helicone-native-postgres.md`, "Interface for the Helicone app PR"). One codebase
serves both databases; `POSTGRES_BACKEND` chooses, per deployment, in jawn, web and the
worker. Unset, nothing below changes anything.

| Client | Variable | On the compatibility schema |
|---|---|---|
| jawn SQL (pg-promise), web direct `pg` | `SUPABASE_DATABASE_URL` / `DATABASE_URL` | a login that is a member of `helicone_compat_app`, with `search_path = helicone` on the role (unqualified names are the views) |
| jawn `LISTEN connected_gateways` | `DATABASE_LISTEN_URL` (required) | a session-mode connection of the same login (a transaction pooler drops `LISTEN`); jawn refuses to boot without it |
| supabase-js (jawn, web, worker) | `SUPABASE_URL` | the Helicone front: `/auth/v1` to Helicone's GoTrue unchanged, `/rest/v1` re-signed to the compatibility PostgREST (Experiential's `explabs/helicone_native/compat_front.py`) |
| service key | `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_SERVICE_KEY` | unchanged: Helicone's key; the front maps it to `helicone_compat_service` |

What the code does differently in that mode (each site reads
`lib/db/experientialPostgres.ts`, web's `lib/api/db/experientialPostgres.ts`, or the
worker's `isExperientialPostgres(env)`):

- **Accounts.** SQL reads `helicone.users` (id, email, created_at, last_sign_in_at,
  raw_user_meta_data) instead of `auth.users`: `OrganizationStore`, `InAppThreadsManager`,
  `AdminWalletManager`, `adminController`, both `SupabaseAuthWrapper`s, web's
  `stats`, `public-stats` and Stripe event webhook. `users_view` is unqualified and
  resolves to `helicone.users_view` through the search path.
- **Terms acceptance** (`POST /v1/organization/user/accept_terms`) writes
  `accepted_terms_date` into the user's metadata through GoTrue's admin API
  (`auth.admin.updateUserById`): Helicone's GoTrue keeps the accounts until the dashboard
  retires, so this is the same key `jawn_set_accepted_terms_date` wrote.
- **`helicone_settings` upserts** (`StripeManager`, `adminController`) call
  `helicone.set_system_setting(name, settings)`: the view writes through a trigger, where
  `ON CONFLICT (name)` cannot work.
- **`prompt_input_keys`** is never inserted (the view is read-only; input keys are derived
  from the template).
- **Prompt-2025 versions** are inserted with `prompt_body`, the body also stored in S3, so
  Experiential's prompt registry serves it from the database.
- **Proxy keys** (`sk-helicone-proxy-...`) are hashed and verified in the app, byte-for-byte
  pgsodium's `crypto_pwhash_str` (Argon2id, 64 MiB, 2 passes; hex of the NUL-padded
  string): `packages/common/proxyKeys/sodiumPwhash.ts`, with hash-wasm in jawn and web and
  @noble/hashes in the worker (Workers cannot compile WASM from bytes; a verification
  costs a few seconds of CPU once per key per cache period). A key hashed by pgsodium
  verifies here and the reverse (tested against libsodium).
- **Datasets.** After a dataset row's body is stored at its dataset key (the S3 copy,
  read back, or the ClickHouse fallback) and in `updateDatasetRequest`, jawn also sets
  `helicone_dataset_row.request_response_body` to that `{"request", "response"}`
  document, so Experiential's datasets carry it. The insert, the S3 writes and dataset
  create, rename and delete are unchanged.
- **Stripe.** `stripe.*` (stripe-sync-engine) was archived, not moved: the staff wallet
  pages read zero payments and no deposit series, and `POST /api/stripe/sync`
  acknowledges without writing.
- **Unqualified names.** The log outbox (`lib/experiential/experientialLogs.ts`) names
  `experiential_log_outbox` without `public.`, so it resolves to the view through the
  search path (and to `public` on Helicone's Postgres).
- **No primary keys on views.** A query that selects more columns than it groups by
  relies on the table's primary key (functional dependency), which a view does not
  have. The dataset list counts rows with a correlated subquery, and the three staff
  org searches in `adminController` group by every selected column. These rewrites give
  the same answers on both databases, so they are not switched.
- **Boot checks.** jawn refuses `NEXT_PUBLIC_BETTER_AUTH=true` (Better Auth's tables are
  not in the compatibility schema) and a missing `DATABASE_LISTEN_URL`.

Writes through the reshaped views (`organization`, `organization_member`,
`helicone_api_keys`, `provider_keys`, prompts, webhooks, integrations, settings, ...) land
in Experiential's native tables; an API key insert must carry `user_id` (as on
Helicone's table).

## The log consumer's side effects (lib/experiential/experientialConsumer.ts)

At `LOG_SINK=experiential` neither the worker nor the async routes send an SQS
message, so jawn's SQS consumer never sees the log. Each log instead carries Helicone's
queue message (`consumer_message`, without `authorization` and
`heliconeManualAccessKey`; only when it is not also on SQS). Experiential's capture ETL
queues it once the request is stored, and a jawn deployment with
`EXPERIENTIAL_CONSUMER_QUEUE_URL` runs `LogManager`'s chain on it: webhooks, PostHog,
Lytix, Segment, online evaluators, the Stripe integration, Prompt 2025 inputs, the
integrated flag and the free-tier check run exactly as before. What differs
(`ExperientialConsumerOptions`): the organization is the stored one
(`ExperientialOrgHandler`, no key check), the raw bodies come with the message
(`MessageBodiesHandler`, no S3 read), no percent_log resampling or rate-limit row, only
LoggingHandler's Postgres half, and no StripeLogHandler (Experiential's meter bills
these requests). Each message runs in its organization's ClickHouse scope. A message
is deleted only after its handlers finished; a failure is redelivered, then
dead-lettered (at least once). AWS credentials come from the pod's role.

## Availability (zero interruption)

One replica fails every dashboard read while it restarts (measured: 100% for 39 s
on a pod delete). The deployment runs:

- at least 2 replicas, rolled with `maxUnavailable: 0` (`maxSurge` 1);
- a PodDisruptionBudget with `minAvailable: 1`, so a node drain never takes the last
  replica;
- a readiness probe on `GET /readyz` (period 5 s, failure threshold 2) and a liveness
  probe on `GET /healthcheck`;
- `JAWN_SHUTDOWN_DRAIN_SECONDS=20` (above the readiness period times its threshold, so
  every endpoint stops routing before jawn stops accepting) and
  `terminationGracePeriodSeconds` of at least 60 (the drain plus jawn's 30 s close).

## The worker's alert and report crons (worker/)

The Cloudflare worker's minute alert cron and Monday 10:00 report cron read ClickHouse
directly (`worker/src/lib/db/AlertStore.ts`, `ReportStore.ts`). Experiential's
ClickHouse logins admit only an IP allowlist and Cloudflare has no fixed egress, so the
US half runs from the same worker code on Experiential's cluster. EU stays on Helicone:
its half runs on Cloudflare against EU's ClickHouse in every mode.

| Variable | Default | Values |
|---|---|---|
| `ALERT_REPORT_CRONS` | `here` | `here`: every cron, US and EU (today). `skip`: the Cloudflare worker during the move, everything except the US alert and US report crons. `us_only`: the instance on Experiential's cluster, only the US alert and US report crons (no Loops sync, no key refresh, no EU). |
| `CLICKHOUSE_BACKEND` | `helicone` | `experiential` (with `us_only`): the US crons read `CLICKHOUSE_COMPAT_DATABASE` (default `helicone_compat`) and every read names its alert's or report's organization (`SQL_helicone_organization_id`, `quota_key`, header `X-Helicone-Organization-Id`, through `ClickhouseClientWrapper.dbQueryForOrg`); a read without one fails before it is sent. Never set it on the Cloudflare worker. |

Cut over by starting the `us_only` instance (Supabase US, Slack/Resend settings as the
worker, `CLICKHOUSE_*` = Experiential's read endpoint and a dashboard login), then
setting `ALERT_REPORT_CRONS=skip` on Cloudflare. Rollback: unset both (`here`) and stop
the instance. Every alert and report query already reads one organization; none was
split. `worker/test/alerts/experientialCrons.spec.ts` covers the wrapper, the stores and
the gating.

## Tests

`src/lib/db/__tests__/experientialPostgres.test.ts` pins both SQL forms of every
`POSTGRES_BACKEND` switch and the boot checks; `packages/__tests__/sodiumPwhash.test.ts`
verifies a libsodium-made hash with both Argon2 primitives and pins the stored shape.

`src/lib/db/__tests__/experientialCompat.test.ts` runs jawn's own request list,
metrics, sessions, users and HQL code against Helicone's table and against the
compatibility layer on the same rows and requires equal answers. It needs a local
ClickHouse seeded by Experiential's `scripts/clickhouse/helicone_compat_seed.py up
<url> <descriptor.json>` and `EXPERIENTIAL_COMPAT_SEED=<descriptor.json>`; without it
the suite skips.
