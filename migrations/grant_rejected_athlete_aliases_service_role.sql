-- Grant service_role full table privileges on public.rejected_athlete_aliases
-- so admin API routes using the service-role client can insert/update/delete
-- rejected pair entries (e.g., REJECT_BLACKLIST).
-- Note: This table has a composite primary key and no sequence.
-- Row-Level Security remains enabled; PUBLIC, anon, and authenticated remain revoked.

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rejected_athlete_aliases TO service_role;
