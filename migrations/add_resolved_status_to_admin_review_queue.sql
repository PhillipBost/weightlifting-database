-- ==============================================================================
-- Migration: Allow RESOLVED Status in public.admin_review_queue
-- Description: Updates admin_review_queue_status_check to include 'RESOLVED' so
--              'APPROVED' (queued for database execution) and 'RESOLVED'
--              (executed in database and shards enqueued) remain distinct states.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

ALTER TABLE public.admin_review_queue
    DROP CONSTRAINT IF EXISTS admin_review_queue_status_check;

ALTER TABLE public.admin_review_queue
    ADD CONSTRAINT admin_review_queue_status_check
    CHECK (status IN ('PENDING', 'APPROVED', 'RESOLVED', 'REJECTED', 'DISMISSED'));

COMMIT;
