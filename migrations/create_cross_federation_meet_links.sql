-- ============================================================================
-- Migration: Create Cross-Federation Meet Links Table & Shard Triggers
-- Purpose:
--   1. Pairwise meet-level link table mirroring public.athlete_aliases so
--      OWLCMS meets can link to USAW and IWF meets (1-to-1, subset overlaps,
--      and single-athlete guest overlaps) without overwriting source rows.
--   2. Row-level trigger enqueueing affected meet shards in public.meet_shard_queue
--      whenever a link is confirmed, updated, or removed.
--
-- Security:
--   Row-Level Security (RLS) enabled with access restricted strictly to
--   service_role and postgres.
--
-- Owner-run: This migration is idempotent and safe to re-run.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.cross_federation_meet_links (
    link_id                 BIGSERIAL PRIMARY KEY,
    source_federation       TEXT NOT NULL CHECK (source_federation IN ('owlcms', 'usaw', 'iwf')),
    source_meet_id          TEXT NOT NULL,
    target_federation       TEXT NOT NULL CHECK (target_federation IN ('owlcms', 'usaw', 'iwf')),
    target_meet_id          TEXT NOT NULL,

    relationship_type       TEXT NOT NULL CHECK (relationship_type IN (
                                'full_1_to_1',
                                'subset_overlap',
                                'single_athlete_overlap'
                            )),
    status                  TEXT NOT NULL DEFAULT 'detected' CHECK (status IN (
                                'detected',
                                'confirmed',
                                'rejected'
                            )),

    date_delta_days         INTEGER,
    shared_linked_athletes  INTEGER NOT NULL DEFAULT 0,
    exact_total_matches     INTEGER NOT NULL DEFAULT 0,
    exact_snatch_cj_matches INTEGER NOT NULL DEFAULT 0,
    source_total_athletes   INTEGER NOT NULL DEFAULT 0,
    target_total_athletes   INTEGER NOT NULL DEFAULT 0,
    source_coverage_pct     NUMERIC(5,2),
    target_coverage_pct     NUMERIC(5,2),

    evidence                JSONB NOT NULL DEFAULT '{}'::jsonb,
    algorithm_version       TEXT NOT NULL DEFAULT 'v1.0-date-lift-overlap',
    manual_override         BOOLEAN NOT NULL DEFAULT FALSE,

    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT uq_cross_federation_meet_links_pair
        UNIQUE (source_federation, source_meet_id, target_federation, target_meet_id),
    CONSTRAINT chk_cross_federation_meet_links_not_self
        CHECK (source_federation <> target_federation OR source_meet_id <> target_meet_id)
);

CREATE INDEX IF NOT EXISTS idx_cf_meet_links_source
    ON public.cross_federation_meet_links (source_federation, source_meet_id);

CREATE INDEX IF NOT EXISTS idx_cf_meet_links_target_status
    ON public.cross_federation_meet_links (target_federation, target_meet_id, status);

CREATE INDEX IF NOT EXISTS idx_cf_meet_links_status
    ON public.cross_federation_meet_links (status, relationship_type);

-- Row-Level Security (RLS)
ALTER TABLE public.cross_federation_meet_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.cross_federation_meet_links FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.cross_federation_meet_links TO service_role, postgres;
GRANT USAGE, SELECT ON SEQUENCE public.cross_federation_meet_links_link_id_seq TO service_role, postgres;

-- Auto-update updated_at timestamp
CREATE OR REPLACE FUNCTION public.update_cross_federation_meet_links_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_cf_meet_links_updated_at ON public.cross_federation_meet_links;
CREATE TRIGGER trg_cf_meet_links_updated_at
    BEFORE UPDATE ON public.cross_federation_meet_links
    FOR EACH ROW
    EXECUTE FUNCTION public.update_cross_federation_meet_links_updated_at();

-- Enqueue affected meet shards when confirmed links change
CREATE OR REPLACE FUNCTION public.enqueue_meet_shard_from_cross_fed_link()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
        IF NEW.status = 'confirmed' THEN
            PERFORM public._enqueue_meet_shard(NEW.source_federation, NEW.source_meet_id);
            PERFORM public._enqueue_meet_shard(NEW.target_federation, NEW.target_meet_id);
        END IF;
    END IF;

    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        IF OLD.status = 'confirmed'
           AND (TG_OP = 'DELETE' OR NEW.status IS DISTINCT FROM OLD.status
                OR NEW.source_meet_id IS DISTINCT FROM OLD.source_meet_id
                OR NEW.target_meet_id IS DISTINCT FROM OLD.target_meet_id) THEN
            PERFORM public._enqueue_meet_shard(OLD.source_federation, OLD.source_meet_id);
            PERFORM public._enqueue_meet_shard(OLD.target_federation, OLD.target_meet_id);
        END IF;
    END IF;

    RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS trg_enqueue_meet_shard_cf_meet_links ON public.cross_federation_meet_links;
CREATE TRIGGER trg_enqueue_meet_shard_cf_meet_links
    AFTER INSERT OR UPDATE OR DELETE ON public.cross_federation_meet_links
    FOR EACH ROW
    EXECUTE FUNCTION public.enqueue_meet_shard_from_cross_fed_link();

DROP TRIGGER IF EXISTS trg_notify_meet_shard_cf_meet_links ON public.cross_federation_meet_links;
CREATE TRIGGER trg_notify_meet_shard_cf_meet_links
    AFTER INSERT OR UPDATE OR DELETE ON public.cross_federation_meet_links
    FOR EACH STATEMENT
    EXECUTE FUNCTION public.notify_meet_shard_event();

COMMIT;
