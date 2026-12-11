-- jawn's outbox keeps the parked log as text (review 1b W8, 2026-12-09).
--
-- jsonb refuses a \u0000 inside a string, which a request or response body can
-- carry: such a log could not be parked and the SDK call failed. New rows go to
-- payload_text; rows parked before this keep payload (now nullable) and are
-- read through coalesce(payload_text, payload::text). Additive.

ALTER TABLE public.experiential_log_outbox ADD COLUMN IF NOT EXISTS payload_text text;
ALTER TABLE public.experiential_log_outbox ALTER COLUMN payload DROP NOT NULL;
ALTER TABLE public.experiential_log_outbox
    ADD CONSTRAINT experiential_log_outbox_has_payload
    CHECK (payload IS NOT NULL OR payload_text IS NOT NULL) NOT VALID;
