-- Owner-run migration. Pause legacy meet queue consumers before applying.
BEGIN;

ALTER TABLE public.meet_shard_queue
    ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz DEFAULT now(),
    ADD COLUMN IF NOT EXISTS last_error text,
    ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz,
    ADD COLUMN IF NOT EXISTS failed_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_meet_shard_queue_due
    ON public.meet_shard_queue (next_attempt_at, enqueued_at)
    WHERE failed_at IS NULL;

-- Every producer supplies enqueued_at on conflict. Reset even when the new
-- timestamp has the same precision and value as the previous one. Worker
-- retries never assign enqueued_at, so they do not reset their own counters.
CREATE OR REPLACE FUNCTION public.reset_meet_shard_retry()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
    NEW.attempt_count := 0;
    NEW.next_attempt_at := clock_timestamp();
    NEW.last_error := NULL;
    NEW.last_attempt_at := NULL;
    NEW.failed_at := NULL;
    RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_reset_meet_shard_retry ON public.meet_shard_queue;
CREATE TRIGGER trigger_reset_meet_shard_retry
    BEFORE UPDATE OF enqueued_at ON public.meet_shard_queue
    FOR EACH ROW EXECUTE FUNCTION public.reset_meet_shard_retry();

COMMIT;
