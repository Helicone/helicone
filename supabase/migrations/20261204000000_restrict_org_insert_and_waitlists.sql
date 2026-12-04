-- Restrict organization inserts and the waitlist tables to server-side roles.
--
-- Organizations are only created by Jawn (OrganizationStore) on its server
-- connection, which sets tier, billing and credit fields itself. The policy
-- from 20240627104224_rls_policies_admin.sql (named "read access" but
-- FOR INSERT ... WITH CHECK (true)) let any signed-in user insert an
-- organization row with any tier, allow_negative_balance and credit_limit.

DROP POLICY IF EXISTS "Enable read access for authenticated users" ON public.organization;

REVOKE INSERT ON TABLE public.organization FROM anon, authenticated;

-- The waitlists are only read and written by Jawn (WaitlistManager).
-- feature_waitlist kept the default anon grants with RLS off, and
-- experiments_waitlist granted anon and authenticated everything, so the
-- public API key could read and delete every waitlisted email.

REVOKE ALL ON TABLE public.feature_waitlist FROM anon, authenticated, PUBLIC;

ALTER TABLE public.feature_waitlist ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.experiments_waitlist FROM anon, authenticated, PUBLIC;

ALTER TABLE public.experiments_waitlist ENABLE ROW LEVEL SECURITY;
