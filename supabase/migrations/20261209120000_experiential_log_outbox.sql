-- jawn's durable fallback for its Experiential log deliveries (verify 3, 2026-12-09).
--
-- jawn's async-log routes (/v1/trace/log, /v1/trace/custom/...) POST each log
-- to Experiential's ingest. When the ingest stays unreachable, the log is
-- parked here instead of failing the customer's SDK call, and every jawn
-- replica drains the table (a short lease per claimed row, FOR UPDATE SKIP
-- LOCKED), retrying with backoff until the ingest takes it. A row is deleted
-- once delivered, or once the ingest refuses that log on its own (413, 400).
-- Server-side only: no anon or authenticated access.

CREATE TABLE IF NOT EXISTS public.experiential_log_outbox (
    id bigserial PRIMARY KEY,
    organization_id uuid NOT NULL,
    request_id text NOT NULL,
    payload jsonb NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS experiential_log_outbox_due_idx
    ON public.experiential_log_outbox (next_attempt_at, id);

REVOKE ALL ON TABLE public.experiential_log_outbox FROM anon, authenticated, PUBLIC;
REVOKE ALL ON SEQUENCE public.experiential_log_outbox_id_seq FROM anon, authenticated, PUBLIC;

ALTER TABLE public.experiential_log_outbox ENABLE ROW LEVEL SECURITY;
