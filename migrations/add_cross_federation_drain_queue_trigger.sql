-- ==============================================================================
-- Migration: Event-Driven Cross-Federation Drain Queue & Notify Trigger
-- Description:
--   1. Extends public.cross_federation_drain_runs.status to support 'QUEUED'
--      alongside 'RUNNING', 'SUCCESS', and 'FAILED'.
--   2. Adds started_at and orphans_pruned columns plus a partial QUEUED index.
--   3. Attaches a PostgreSQL NOTIFY trigger on channel
--      'cross_federation_drain_event' so Vercel serverless routes can enqueue
--      drain runs without spawning local child processes.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

ALTER TABLE public.cross_federation_drain_runs
    DROP CONSTRAINT IF EXISTS cross_federation_drain_runs_status_check;

ALTER TABLE public.cross_federation_drain_runs
    ADD CONSTRAINT cross_federation_drain_runs_status_check
    CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCESS', 'FAILED'));

ALTER TABLE public.cross_federation_drain_runs
    ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS orphans_pruned INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.cross_federation_drain_runs.started_at IS
    'Timestamp when the event daemon claimed the QUEUED run and started execution';
COMMENT ON COLUMN public.cross_federation_drain_runs.orphans_pruned IS
    'Number of orphaned evaluation rows pruned during the drain run';

CREATE INDEX IF NOT EXISTS idx_cross_federation_drain_runs_queued
    ON public.cross_federation_drain_runs USING btree (created_at ASC, id ASC)
    WHERE status = 'QUEUED';

CREATE OR REPLACE FUNCTION public.notify_cross_federation_drain_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
    IF NEW.status = 'QUEUED' THEN
        PERFORM pg_notify(
            'cross_federation_drain_event',
            json_build_object('run_id', NEW.id)::text
        );
    END IF;
    RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_notify_cross_federation_drain_event
    ON public.cross_federation_drain_runs;

CREATE TRIGGER trigger_notify_cross_federation_drain_event
    AFTER INSERT OR UPDATE OF status ON public.cross_federation_drain_runs
    FOR EACH ROW
    WHEN (NEW.status = 'QUEUED')
    EXECUTE FUNCTION public.notify_cross_federation_drain_event();

COMMIT;
