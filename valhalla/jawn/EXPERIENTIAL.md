# jawn on Experiential's infrastructure

jawn (this REST API) can run on Experiential's cluster and read Experiential's
ClickHouse and body storage instead of Helicone's ClickHouse, SQS and S3. The
dashboard (`web/`) and the SDKs call it exactly as before. Two switches choose the
backends; each defaults to Helicone's, so unsetting them is the rollback.

| Switch | Default | Experiential |
|---|---|---|
| `CLICKHOUSE_BACKEND` | `helicone` | `experiential`: queries go to Experiential's Helicone compatibility database, each scoped to the caller's organization |
| `HELICONE_BODY_STORE` | `s3` | `experiential`: request and response bodies come from Experiential's body route through signed links |
| `POSTGRES_BACKEND` | `helicone` | `experiential`: jawn, web and the worker use Experiential's Postgres through its `helicone` compatibility schema (below); `pooler` (jawn, web): the mode is read live from the switch pooler, so a database switch needs no restart (below) |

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
- **Proxy keys** (`sk-helicone-proxy-...`) are hashed and verified with libsodium itself,
  the library pgsodium wraps: `crypto_pwhash_str` / `crypto_pwhash_str_verify` at
  OPSLIMIT_INTERACTIVE (2) and MEMLIMIT_INTERACTIVE (64 MiB), stored as the hex of the
  NUL-padded string, exactly what `encode(pgsodium.crypto_pwhash_str(key), 'hex')`
  returns (`packages/common/proxyKeys/`). About 65-85 ms per hash.
  - jawn and web run it in a pool of worker threads, one libsodium each
    (`sodiumPool.ts`): size `min(CPUs from the cgroup quota, floor(memory headroom /
    80 MiB))`, 1 to 8, logged at boot (`proxy_key_hash_pool size=...`), overridable with
    `PROXY_KEY_HASH_CONCURRENCY`. Work over the bound queues (up to
    `PROXY_KEY_HASH_QUEUE_TIMEOUT_MS`, 20 s); nothing is refused because of hashing.
  - The worker cannot compile WebAssembly, so it asks jawn:
    `POST /v1/internal/proxy-keys/verify` (`{proxyKey, storedHash}`, the manual access
    key), answering `{verified}`.
  - Verification runs on a cache miss of the proxy-key lookup (jawn's bearer-proxy auth,
    jawn's vault path when `VAULT_ENABLED`, the worker's
    `getProviderKeyFromProxyCache`), not per request. A key that failed is remembered by
    its SHA-256 for 60 s (10k entries), in jawn, web and the worker, so a forged-key flood
    costs one hash per distinct key per minute; creating a key forgets it.
  - Measured in a 1 CPU / 1 GiB container: 3 creates/s for 60 s, 180/180, p50 84 ms,
    p95 98 ms, p99 117 ms, cgroup peak 92 MiB (pool size 1).
- **web's DATABASE_URL** must be a transaction-mode pooler (the switch pooler's
  `helicone` alias, or Supavisor :6543): web opens a connection per query, and through
  Supavisor's session mode (:5432) a burst exhausts the login's pool (FATAL XX000). web
  refuses a Supavisor :5432 URL when `POSTGRES_BACKEND` is not `helicone`, and logs a
  pg error's message and SQLSTATE.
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

## Switching databases live (POSTGRES_BACKEND=pooler)

jawn's and web's direct SQL can go through a PgBouncer (`helicone-sql-pooler`) whose
switch pauses it, fences the old database, repoints it and resumes, without a restart
and without failing a query. The SQL each database needs differs (accounts, prompt
bodies, settings upserts, proxy-key hashing, Stripe), so the processes switch mode at
runtime, in lockstep with the pooler.

| Variable | Value |
|---|---|
| `POSTGRES_BACKEND` | `pooler` |
| `SUPABASE_DATABASE_URL` / `DATABASE_URL` | `postgres://<user>:<pw>@helicone-sql-pooler:6432/helicone` (transaction mode) |
| `DATABASE_LISTEN_URL` | `postgres://<user>:<pw>@helicone-sql-pooler:6432/helicone_listen` (session mode, LISTEN only) |
| `POSTGRES_POOLER_READ_TOKEN` | the pooler's `/state` read token (required) |
| `POSTGRES_POOLER_STATE_URL` | `http://helicone-sql-pooler:8080/state` (the default) |

The URLs and credentials never change across a switch.

- **The mode** comes from `GET /state`
  (`{"target":"helicone"|"ours","paused":bool,"epoch":int,...}`), polled every 250 ms with a
  500 ms timeout (`packages/common/postgres/poolerMode.ts`). Until the first good answer
  the mode is unknown: `/readyz` answers 503 and mode-dependent work waits or fails. A
  failed, non-2xx, unreadable or older-epoch answer keeps the last known mode; nothing
  is ever guessed.
- **Waiting, not failing.** While `/state` says paused, `dbExecute` and every
  mode-dependent operation wait (up to 20 s) before they start. The pooler client's
  `connectionTimeoutMillis` and `query_timeout` are 25 s, above the pause bound, so a
  query queued in the pooler waits out the switch.
- **One logical write, one mode, one transaction.** Every statement whose SQL depends on
  the mode is built from the mode handed to it (`dbExecuteInMode`, `runInMode` in
  `lib/shared/db/modeTransaction.ts`; web: `dbExecuteInMode` in
  `lib/api/db/dbExecute.ts`), and every multi-statement write runs in `runInMode`: the
  mode is read ONCE, all statements run in ONE transaction, and the transaction's first
  statement checks the database's identity
  (`to_regclass('helicone.organization') is not null`, true only on Experiential's).
  A write built for the old database that reaches the new one rolls back before any of
  it runs and is rebuilt in the new mode. Writes audited into one transaction: prompt
  create, new version, environments, delete, legacy template edit and promotion; org
  create and owner change; member role change and org deletion (staff); in-app thread
  upsert; invoice create; evaluator delete; proxy-key create; dataset row add and body
  update; terms acceptance.
- **A transaction holds its connection for its own statements only.** Inside a
  `runInMode` callback, every statement runs on the transaction's client (`dbExecute`,
  `dbTx`); using the pool there throws `PoolUseInTransactionError` (`pgpClient.ts`),
  because a second checkout cannot be served under a pause, and the pause waits for this
  transaction. Non-database work runs outside: prompt bodies go to S3 after COMMIT, in
  Helicone's order (rows, then S3; an S3 failure answers an error and leaves the rows,
  as on Helicone's Postgres; deletes remove the S3 bodies first), dataset copies after
  the row insert, proxy-key hashing before the insert (not in a transaction), terms to
  GoTrue after, and cache resets and Slack forwarding through `afterCommit` (run once
  the transaction committed, never if it rolled back). `modeCallbacks.lint.test.ts`
  fails on any new await in a callback that is not a reviewed statement helper.
- **Proxy keys** are hashed and verified in the app whenever the backend is not
  `helicone` (the stored format is the same on both databases).
- **LISTEN** (`controlPlane/dbListener.ts`) reconnects with backoff (250 ms doubling to
  10 s) after an error or end, and after every reconnect, and every pooler epoch change,
  re-sends the full key set to every connected gateway (notifications during the gap are
  lost).

Unset or `helicone`, none of this runs: no transaction or guard is added, and the reader
is never created.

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

Experiential's consumer never aborts a receive at a stop: SQS may already have handed
out its messages, and an aborted request drops them unseen until the visibility timeout
(960 s; 3 messages in a rehearsal restart, 2026-12-13). The stop waits for the receive
(its 20 s long poll) and hands back what it returned unprocessed; a message whose body
object could not be read is retried and handed back at a stop (only a message that
cannot be parsed is left for the dead-letter queue).

## Helicone's SQS consumer: nothing lost on a restart (lib/clients/sqsConsumers/sqsConsumers.ts)

Helicone's own SQS consumer (`SQS_ENABLED=true`, worker threads) used to fire PostHog,
Lytix, Segment and webhooks without awaiting them ("best effort", as on Helicone's
`main`), then delete the batch; its threads had no stop, so `SIGTERM` (any deploy or
crash) ended them mid-batch, and whatever was in flight, posthog-node's unflushed
buffer included, was lost after its message was already deleted. Now:

- the consumer passes `awaitSideEffects` to `LogManager.processLogEntries`: the four side
  effects are awaited and bounded (`EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS`, 150), under
  ids stable across redeliveries (the webhook's `request_id`, PostHog's event uuid,
  Segment's messageId, Lytix's logId), exactly as on Experiential's consumer; a batch
  is deleted only after they finished, and an unfinished batch is left for redelivery
  (at least once; receivers merge copies by those ids). The async-log routes and the
  Kafka consumer keep Helicone's best-effort behavior;
- each consumer thread keeps receiving while earlier batches are processed
  (`SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES`, 4 per thread: handlers, PostHog, Lytix, Segment).
  Helicone's webhook waits 30 s after the log is stored (the receiver must be able to
  query it); that wait no longer holds a slot or the log. A processed batch hands its
  webhooks over prepared (body truncated to Helicone's 10 KB per side and signed: a few
  KB each) to `DeferredWebhooks` (lib/clients/sqsConsumers/deferredWebhooks.ts), which
  extends the messages' visibility, sends the webhooks 30 s later and only then deletes
  the messages; a webhook with no answer leaves its batch for redelivery. What it holds
  is bounded by `SQS_CONSUMER_DEFERRED_MAX_MB` (64 per thread) and
  `SQS_CONSUMER_DEFERRED_MAX_MESSAGES` (20,000); a full scheduler stops the thread's
  receives until a batch settles. A held message costs about 14.5 KB with an 8 KB request and
  a 4 KB response (the webhook body, truncated by Helicone to at most 10 KB per side, plus
  the SQS message); 64 MB holds about 4,500 such messages, enough for 150 messages a
  second per thread through the 30 s wait (at least 2,600 messages, 87 a second, at
  Helicone's largest webhook). Settlement is per message: a message whose side effect or webhook
  got no answer stays for redelivery and the rest of its batch is deleted (Helicone
  production reads batches of 100, `helicone_settings` `sqs:request-response-logs`); a
  batch a processing slot finished always enters the scheduler whole, and only the next
  receive waits for room. (Awaiting the wait inside each batch held a thread 30 s
  per batch, about 20 messages a minute in the cd2 rehearsal, and kept every held log's
  bodies in memory.) At a stop the scheduler waits for its batches until the deadline
  and hands back any still unsent;
- on `SIGTERM` the main thread sends every consumer thread a stop: no new receive, the
  batch in hand finishes, and one whose side effects could not finish before the
  deadline does not start them and is handed back at once (visibility 0). The bound is
  `EXPERIENTIAL_CONSUMER_DRAIN_SECONDS` (25), shared with Experiential's consumer; keep
  `terminationGracePeriodSeconds` above `JAWN_SHUTDOWN_DRAIN_SECONDS` plus it plus 30 s.
  A batch received after the stop is handed back before any handler runs, and side
  effects start only if they can finish 5 s before the deadline (time to delete or hand
  back the batch). A batch still in hand when the process ends is not deleted: it comes
  back after the queue's visibility timeout. Keep that timeout above the side-effects bound, or a slow
  batch is also received by another replica (still at least once, merged by id).

Sizing (both consumers): the drain must fit in the platform's stop grace, with jawn's
30 s HTTP close after it. On ECS Fargate the task's `stopTimeout` is capped at 120 s
(30 s when unset), so `valhalla/terraform/main.tf` sets `stopTimeout = 120`,
`EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS=60`, `EXPERIENTIAL_CONSUMER_DRAIN_SECONDS=80`
and `JAWN_SHUTDOWN_DRAIN_SECONDS=0` (ECS deregisters the task from its target group
before it sends `SIGTERM`): 80 + 30 = 110 < 120. With those values a batch whose side
effects had not started within the first 20 s of the stop is handed back at once, a
started one finishes in place, and nothing is ever deleted unfinished. Use the same
values wherever the consumer runs (Kubernetes: `terminationGracePeriodSeconds: 120`),
and keep each queue's visibility timeout above 60 s.

`lib/clients/sqsConsumers/__tests__/sqsConsumers.test.ts` kills a consumer mid-batch and
checks that every sent event is delivered, exactly once after merging by request id;
`managers/__tests__/LogManager.experientialConsumer.test.ts` covers the awaiting.

## A timed-out Postgres client is never reused (packages/common/postgres/brokenConnection.ts)

node-postgres rejects a query after `query_timeout` ("Query read timeout") but leaves the
client connected, and pg-pool (and pg-promise, which releases through it) hands it out
again: after the pooler's backend restarted, jawn kept sending into the same half-open
sockets (2026-12-13 05:12-05:40Z). Every pool now runs `discardBrokenClients`: on a
query timeout or a connection-level failure (`Connection terminated`, ECONNRESET, EPIPE,
ETIMEDOUT, SQLSTATE class 08, 57P01-57P03) the socket is destroyed and the client marked
not queryable, so pg-pool removes it on release and opens a fresh one. A statement's own
error (a constraint, a missing relation, `statement_timeout`'s 57014) keeps the client.
Applied to jawn's `HELICONE_DB` (pgpClient.ts, its `$pool`), jawn's and web's Better Auth
pools and jawn's legacy Aurora pool, in every mode, Helicone's included. web's per-call
clients (lib/api/db/dbExecute.ts) send no ROLLBACK into a broken connection and destroy
its socket instead of waiting on a graceful end. `packages/__tests__/brokenConnection.test.ts`
covers pg-pool and pg-promise (a timed-out client is not handed out again; a statement
error keeps it).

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

## The per-org canary ("Level A")

A few orgs at a time move to Experiential while Helicone's worker keeps
serving every request. The map lives in Experiential's Postgres and is read by
every Helicone process; an org absent from it runs exactly as before, and a
process that cannot read it (or is not configured to) changes nothing.

- **The map.** `GET {EXPERIENTIAL_BILLING_BASE_URL}/api/helicone/org-cutovers?expires=&signature=`,
  HMAC-SHA256 (hex) under `EXPERIENTIAL_BILLING_KEY` over
  `helicone-org-cutovers.v1\n<expires>` (expires at most 300 s ahead; golden
  vector: key `"k"*32`, expires 1767225600 →
  `058d8a10…e85d883f`). Answer `{"orgs": {...}, "worker_orgs": {...}, "read_at"}`;
  stages `dual`, `ours_reads`, `ours`. jawn and web read `orgs`, the worker
  `worker_orgs`; Experiential moves `worker_orgs` first on a promotion and
  `orgs` first on a demotion.
- **Worker** (`worker/src/lib/experiential/orgCutover.ts`, `orgState.ts`). The
  minute cron writes `worker_orgs` into `WALLET_KV` as `org_cutover:<org>` =
  stage (needs `EXPERIENTIAL_ORG_CUTOVER_URL` https and a 32-byte
  `EXPERIENTIAL_ORG_CUTOVER_KEY`; a failed read changes nothing). Requests read
  it (KV `cacheTtl` 60 s plus a 30 s isolate cache). Log sink: `dual` /
  `ours_reads` → `both` (Helicone keeps the side effects), `ours` →
  `experiential`. Rate-limit, cache and bucket state: `ours` → Experiential's
  state service; earlier stages unchanged. The EU worker sets `ORG_CUTOVER=off`.
- **jawn async logs** (`lib/experiential/orgCutovers.ts`). `/v1/trace/...`
  routes per org: `dual` / `ours_reads` → `both`, `ours` → `experiential`
  (only where `EXPERIENTIAL_INGEST_URL` / `_SECRET` are set). The map is read
  every 30 s; the outbox drain starts when any org can reach the ingest. The
  SDK call never waits on the ingest: the log is written ahead to
  `experiential_log_outbox` (leased 60 s), a bounded background send (64 per
  process) POSTs it and deletes the row, and a failed send or a dead process
  leaves the row for the drain. Only where the outbox refuses the INSERT is
  the log POSTed inline (the call fails only when neither works). Measured
  locally against a 200 ms ingest: p50 204 ms before, 1.5 ms after
  (experiential), 203 ms vs 0.8 ms (both); 1,200 of 1,200 logs delivered.
- **jawn dashboard reads** (`lib/experiential/canaryProxy.ts`). After
  authentication, Helicone's jawn reverse-proxies every request of an
  `ours_reads` / `ours` org (except `/v1/trace/...` and `/v1/admin...`) to
  `HELICONE_CANARY_PROXY_URL` with the caller's credentials,
  `X-Helicone-Canary-Secret` (`HELICONE_CANARY_PROXY_SECRET`, 32+ bytes) and
  `X-Helicone-Canary-Org`. A failed forward answers 502. Experiential's
  receiving jawn (`HELICONE_CANARY_RECEIVER=true`) refuses every request but
  `/healthcheck` and `/readyz` without the secret (constant-time compare), and
  refuses a forwarded org that is not the one it authenticated itself, or that
  the canary map (read like jawn's sender, `EXPERIENTIAL_BILLING_BASE_URL` /
  `_KEY`, required at boot) does not have at `ours_reads` or `ours`: a leaked
  secret reads no other org. Before its first map read it refuses every org. It
  boots only with `CLICKHOUSE_BACKEND=experiential`, `POSTGRES_BACKEND=helicone`,
  no SQS consumers, and Helicone's Postgres host and buckets each named
  explicitly and matched: `HELICONE_CANARY_EXPECT_POSTGRES_HOST`,
  `HELICONE_CANARY_EXPECT_S3_BUCKET_NAME`, `_S3_PROMPT_BUCKET_NAME`,
  `_HQL_STORE_BUCKET`.
- **Dashboard writes at ours_reads** (`lib/experiential/canaryMirror.ts`). The
  sender names the stage (`X-Helicone-Canary-Stage`). For an `ours_reads`
  request every dashboard ClickHouse write is first applied to Helicone's
  ClickHouse through `POST /v1/internal/canary/clickhouse-op` on Helicone's
  jawn (`HELICONE_CANARY_MIRROR_URL`, required on the receiver; the canary
  secret; the org), by the same code Helicone's jawn runs; only then does the
  receiver write its own store, and a failed mirror fails the request. The
  four operations and their routes: request property (`PUT
  /v1/request/{id}/property`, `POST /v1/session/{id}/feedback`), scores (`POST
  /v1/request/{id}/score`, `POST /v1/request/{id}/feedback`), session tag
  (`PUT /v1/session/{id}/tag`), hidden property (`POST /v1/property/hide`,
  `/restore`). The other ClickHouse writers never run for a forwarded request
  (the log consumer, `/v1/admin`, `jawn_http_logs`). At `ours` nothing is
  mirrored (Helicone's ClickHouse no longer has the org's rows); the
  write-back of Experiential's tables covers that stage.
- **Worker copy parity** (`worker/src/lib/experiential/consumerParity.ts`).
  Experiential's copy carries what Helicone's consumer adds: a cache hit's
  `helicone-stripe-integration-status=skipped` /
  `helicone-stripe-skip-reason=cache-hit`, and a cache hit's bodies (jawn
  stores the referenced request's), so `size_bytes` agrees. The Stripe
  integration's other skip reasons need an active integration: canary orgs
  must not have one.
- **web** (`web/lib/api/db/orgCutovers.ts`, `clickhouseRelayAuth.ts`). With
  the map (`EXPERIENTIAL_BILLING_BASE_URL` / `_KEY`) and the relay
  (`HELICONE_CH_RELAY_URL` https, `HELICONE_CH_RELAY_KEY` 32+ bytes)
  configured, `withAuth` reads the map (refreshed on read every 30 s; a
  failed read keeps the last map) and an `ours_reads` / `ours` org's
  `dbQueryClickhouse` goes to the relay with Basic credentials
  `<org>:<expires>.<HMAC over "helicone-ch-relay.v1\n<org>\n<expires>">`.
- **The ClickHouse relay** (`src/clickhouseRelay.ts`, run from this image
  with `node dist/valhalla/jawn/src/clickhouseRelay.js` on Experiential's
  cluster, whose networks the login admits). It holds the jawn dashboard
  login (`HELICONE_JAWN_CLICKHOUSE_USERNAME` / `_PASSWORD`, never HQL, runtime
  or admin), takes the org from the verified signature only and sets
  `database=helicone_compat`, `SQL_helicone_organization_id`, `quota_key` and
  `X-Helicone-Organization-Id` itself. It relays `GET /ping` and `POST /` with
  a read (SELECT / WITH, no SETTINGS clause), only for an org the canary map
  (`EXPERIENTIAL_BILLING_BASE_URL` / `_KEY`, required at boot, read every 30 s,
  last good map kept, empty before the first read) has at `ours_reads` or `ours`
  (403 otherwise, so a leaked key reads only canary orgs), and only `param_*`, `query_id`,
  `wait_end_of_query` (any other URL setting is 400), at most
  `HELICONE_CH_RELAY_MAX_IN_FLIGHT` (default 16, at most 40) at once.

## Tests

`packages/__tests__/poolerMode.test.ts` (the mode reader: unknown until read, stale and
unreachable keep the last mode, older epochs ignored, pause and resume),
`src/lib/shared/db/__tests__/runInMode.test.ts` (one guarded transaction, rebuild after a
mismatch, waiting out a pause, a prompt create in one transaction, Helicone unchanged) and
`src/controlPlane/__tests__/dbListener.test.ts` (reconnect with backoff and re-send).

`src/lib/db/__tests__/experientialPostgres.test.ts` pins both SQL forms of every
`POSTGRES_BACKEND` switch and the boot checks; `packages/__tests__/sodiumPwhash.test.ts`
verifies a libsodium-made hash with both Argon2 primitives and pins the stored shape.

`src/lib/db/__tests__/experientialCompat.test.ts` runs jawn's own request list,
metrics, sessions, users and HQL code against Helicone's table and against the
compatibility layer on the same rows and requires equal answers. It needs a local
ClickHouse seeded by Experiential's `scripts/clickhouse/helicone_compat_seed.py up
<url> <descriptor.json>` and `EXPERIENTIAL_COMPAT_SEED=<descriptor.json>`; without it
the suite skips.
