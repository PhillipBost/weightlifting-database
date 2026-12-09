-- ==============================================================================
-- Migration: Add Event-Driven Cancellation Support to public.admin_script_runs
-- Description:
--   Expands status values to include CANCEL_REQUESTED and CANCELLED, and updates
--   the PostgreSQL NOTIFY trigger on channel 'admin_script_run_event' to emit
--   status-bearing payloads for both QUEUED and CANCEL_REQUESTED transitions so
--   the Coolify worker daemon can immediately terminate active child processes.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- Drop any existing status CHECK constraint (regardless of auto-generated name)
DO $$
DECLARE
    constraint_name text;
BEGIN
    FOR constraint_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'admin_script_runs'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%status%'
    LOOP
        EXECUTE format('ALTER TABLE public.admin_script_runs DROP CONSTRAINT %I', constraint_name);
    END LOOP;
END $$;

ALTER TABLE public.admin_script_runs
    ADD CONSTRAINT admin_script_runs_status_check
    CHECK (status IN ('QUEUED', 'RUNNING', 'CANCEL_REQUESTED', 'CANCELLED', 'SUCCESS', 'FAILED'));

CREATE OR REPLACE FUNCTION public.notify_admin_script_run_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
    IF NEW.status IN ('QUEUED', 'CANCEL_REQUESTED') THEN
        PERFORM pg_notify(
            'admin_script_run_event',
            json_build_object(
                'run_id', NEW.id,
                'script_key', NEW.script_key,
                'status', NEW.status
            )::text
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
    WHEN (NEW.status IN ('QUEUED', 'CANCEL_REQUESTED'))
    EXECUTE FUNCTION public.notify_admin_script_run_event();

COMMIT;
