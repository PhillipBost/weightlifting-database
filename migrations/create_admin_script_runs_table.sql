-- ==============================================================================
-- Migration: Create Universal Event-Driven Admin Script Runs Queue Table
-- Description:
--   Persists queued, running, and completed Admin User Interface (UI) backend
--   script executions (for example, audit_meet_differentials, unified_scraper,
--   verify_homonym_splits, execute_homonym_splits, consolidate_duplicate_profiles)
--   with PostgreSQL NOTIFY wake-up on channel 'admin_script_run_event',
--   Discretionary Access Control (DAC) grants, and Row-Level Security (RLS).
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.admin_script_runs (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    duration_ms INTEGER,
    triggered_by TEXT,
    script_key TEXT NOT NULL
        CHECK (script_key ~ '^[a-z0-9_-]{2,64}$'),
    args_json JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(args_json) = 'array'),
    command_preview TEXT,
    status TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCESS', 'FAILED')),
    exit_code INTEGER,
    summary_json JSONB,
    console_logs TEXT,
    error_message TEXT
);

COMMENT ON TABLE public.admin_script_runs IS
    'Event-driven queue and audit log for allowlisted Admin User Interface (UI) backend script executions';
COMMENT ON COLUMN public.admin_script_runs.script_key IS
    'Allowlisted logical script identifier mapped by scripts/production/lib/admin-script-worker.js';
COMMENT ON COLUMN public.admin_script_runs.args_json IS
    'JavaScript Object Notation Binary (JSONB) array of Command-Line Interface (CLI) arguments validated against the script allowlist';
COMMENT ON COLUMN public.admin_script_runs.summary_json IS
    'Parsed structured summary JavaScript Object Notation Binary (JSONB) payload emitted by the script';

CREATE INDEX IF NOT EXISTS idx_admin_script_runs_created_at
    ON public.admin_script_runs USING btree (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_script_runs_script_created_at
    ON public.admin_script_runs USING btree (script_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_script_runs_queued
    ON public.admin_script_runs USING btree (created_at ASC, id ASC)
    WHERE status = 'QUEUED';

CREATE OR REPLACE FUNCTION public.notify_admin_script_run_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
    IF NEW.status = 'QUEUED' THEN
        PERFORM pg_notify(
            'admin_script_run_event',
            json_build_object('run_id', NEW.id, 'script_key', NEW.script_key)::text
        );
    END IF;
    RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_notify_admin_script_run_event
    ON public.admin_script_runs;

CREATE TRIGGER trigger_notify_admin_script_run_event
    AFTER INSERT OR UPDATE OF status ON public.admin_script_runs
    FOR EACH ROW
    WHEN (NEW.status = 'QUEUED')
    EXECUTE FUNCTION public.notify_admin_script_run_event();

-- Discretionary Access Control (DAC) grants
REVOKE ALL ON TABLE public.admin_script_runs FROM PUBLIC, anon;
REVOKE ALL ON SEQUENCE public.admin_script_runs_id_seq FROM PUBLIC, anon;

GRANT ALL ON TABLE public.admin_script_runs TO service_role, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.admin_script_runs_id_seq TO service_role, authenticated;

-- Row-Level Security (RLS)
ALTER TABLE public.admin_script_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access on admin_script_runs"
    ON public.admin_script_runs;
CREATE POLICY "Service role full access on admin_script_runs"
    ON public.admin_script_runs
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Admins can view and manage admin_script_runs"
    ON public.admin_script_runs;
CREATE POLICY "Admins can view and manage admin_script_runs"
    ON public.admin_script_runs
    FOR ALL
    TO authenticated
    USING (public.is_admin(auth.uid()))
    WITH CHECK (public.is_admin(auth.uid()));

COMMIT;
