-- ==============================================================================
-- Migration: Prevent & Sweep Orphaned Tasks in public.athlete_linking_evaluations
-- Description:
--   1. Adds an AFTER DELETE trigger on public.usaw_lifters, public.iwf_lifters,
--      and public.owlcms_lifters to automatically remove evaluation rows whose
--      source athlete was deleted and re-queue REVIEW_NEEDED rows whose target
--      athlete was deleted.
--   2. Executes an authoritative one-time cleanup sweep across USA Weightlifting
--      (USAW), International Weightlifting Federation (IWF), and Open
--      Weightlifting Competition Management System (OWLCMS) to clear orphaned
--      rows whose source lifter no longer exists and re-queue REVIEW_NEEDED
--      rows pointing to deleted targets.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Trigger Function: Cleanup Evaluations Upon Lifter Deletion
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_athlete_linking_evaluations_on_lifter_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_short_code TEXT;
    v_lifter_id BIGINT;
    v_fed_id UUID;
BEGIN
    IF TG_TABLE_NAME = 'usaw_lifters' THEN
        v_short_code := 'USAW';
        v_lifter_id := OLD.lifter_id;
    ELSIF TG_TABLE_NAME = 'iwf_lifters' THEN
        v_short_code := 'IWF';
        v_lifter_id := OLD.db_lifter_id;
    ELSIF TG_TABLE_NAME = 'owlcms_lifters' THEN
        v_short_code := 'OWLCMS';
        v_lifter_id := OLD.lifter_id;
    ELSE
        RETURN OLD;
    END IF;

    IF v_lifter_id IS NULL THEN
        RETURN OLD;
    END IF;

    SELECT id INTO v_fed_id
    FROM public.federation_registry
    WHERE upper(short_code) = v_short_code
    ORDER BY (short_code = v_short_code) DESC, is_verified DESC, created_at ASC
    LIMIT 1;

    IF v_fed_id IS NULL THEN
        RETURN OLD;
    END IF;

    -- 1. Remove any evaluation ledger rows where the deleted lifter was the source
    DELETE FROM public.athlete_linking_evaluations
    WHERE source_federation_id = v_fed_id
      AND source_athlete_id = v_lifter_id;

    -- 2. Re-queue REVIEW_NEEDED rows whose proposed target athlete was deleted
    UPDATE public.athlete_linking_evaluations
    SET status = 'PENDING',
        target_athlete_id = NULL,
        confidence_score = NULL,
        evaluated_at = NULL,
        evidence_breakdown = CASE
            WHEN evidence_breakdown IS NOT NULL AND evidence_breakdown ? 'rejected_candidate_ids' THEN
                jsonb_build_object(
                    'rejected_candidate_ids',
                    COALESCE(
                        (
                            SELECT jsonb_agg(elem)
                            FROM jsonb_array_elements(evidence_breakdown->'rejected_candidate_ids') AS elem
                            WHERE elem #>> '{}' <> v_lifter_id::text
                        ),
                        '[]'::jsonb
                    ),
                    'requeued_reason',
                    'target_athlete_deleted'
                )
            ELSE
                jsonb_build_object('requeued_reason', 'target_athlete_deleted')
        END
    WHERE target_federation_id = v_fed_id
      AND target_athlete_id = v_lifter_id
      AND status = 'REVIEW_NEEDED';

    RETURN OLD;
END;
$function$;

-- ------------------------------------------------------------------------------
-- 2. Attach AFTER DELETE Triggers Across All Three Federation Lifter Tables
-- ------------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trigger_cleanup_evals_on_usaw_lifter_delete ON public.usaw_lifters;
CREATE TRIGGER trigger_cleanup_evals_on_usaw_lifter_delete
    AFTER DELETE ON public.usaw_lifters
    FOR EACH ROW
    EXECUTE FUNCTION public.cleanup_athlete_linking_evaluations_on_lifter_delete();

DROP TRIGGER IF EXISTS trigger_cleanup_evals_on_iwf_lifter_delete ON public.iwf_lifters;
CREATE TRIGGER trigger_cleanup_evals_on_iwf_lifter_delete
    AFTER DELETE ON public.iwf_lifters
    FOR EACH ROW
    EXECUTE FUNCTION public.cleanup_athlete_linking_evaluations_on_lifter_delete();

DROP TRIGGER IF EXISTS trigger_cleanup_evals_on_owlcms_lifter_delete ON public.owlcms_lifters;
CREATE TRIGGER trigger_cleanup_evals_on_owlcms_lifter_delete
    AFTER DELETE ON public.owlcms_lifters
    FOR EACH ROW
    EXECUTE FUNCTION public.cleanup_athlete_linking_evaluations_on_lifter_delete();

-- ------------------------------------------------------------------------------
-- 3. Authoritative One-Time Orphan Cleanup Sweep (USAW, IWF, OWLCMS)
-- ------------------------------------------------------------------------------

-- 3a. Delete rows whose USA Weightlifting (USAW) source athlete no longer exists
DELETE FROM public.athlete_linking_evaluations ale
USING public.federation_registry fr
WHERE fr.id = ale.source_federation_id
  AND upper(fr.short_code) = 'USAW'
  AND NOT EXISTS (
      SELECT 1
      FROM public.usaw_lifters ul
      WHERE ul.lifter_id = ale.source_athlete_id
  );

-- 3b. Delete rows whose International Weightlifting Federation (IWF) source athlete no longer exists
DELETE FROM public.athlete_linking_evaluations ale
USING public.federation_registry fr
WHERE fr.id = ale.source_federation_id
  AND upper(fr.short_code) = 'IWF'
  AND NOT EXISTS (
      SELECT 1
      FROM public.iwf_lifters il
      WHERE il.db_lifter_id = ale.source_athlete_id
  );

-- 3c. Delete rows whose Open Weightlifting Competition Management System (OWLCMS) source athlete no longer exists
DELETE FROM public.athlete_linking_evaluations ale
USING public.federation_registry fr
WHERE fr.id = ale.source_federation_id
  AND upper(fr.short_code) = 'OWLCMS'
  AND NOT EXISTS (
      SELECT 1
      FROM public.owlcms_lifters ol
      WHERE ol.lifter_id = ale.source_athlete_id
  );

-- 3d. Re-queue REVIEW_NEEDED rows whose target athlete no longer exists across USAW, IWF, or OWLCMS
UPDATE public.athlete_linking_evaluations ale
SET status = 'PENDING',
    target_athlete_id = NULL,
    confidence_score = NULL,
    evaluated_at = NULL,
    evidence_breakdown = CASE
        WHEN ale.evidence_breakdown IS NOT NULL AND ale.evidence_breakdown ? 'rejected_candidate_ids' THEN
            jsonb_build_object(
                'rejected_candidate_ids',
                COALESCE(
                    (
                        SELECT jsonb_agg(elem)
                        FROM jsonb_array_elements(ale.evidence_breakdown->'rejected_candidate_ids') AS elem
                        WHERE elem #>> '{}' <> ale.target_athlete_id::text
                    ),
                    '[]'::jsonb
                ),
                'requeued_reason',
                'target_athlete_deleted_sweep'
            )
        ELSE
            jsonb_build_object('requeued_reason', 'target_athlete_deleted_sweep')
    END
FROM public.federation_registry fr
WHERE fr.id = ale.target_federation_id
  AND ale.status = 'REVIEW_NEEDED'
  AND ale.target_athlete_id IS NOT NULL
  AND (
      (upper(fr.short_code) = 'USAW' AND NOT EXISTS (
          SELECT 1 FROM public.usaw_lifters ul WHERE ul.lifter_id = ale.target_athlete_id
      ))
      OR
      (upper(fr.short_code) = 'IWF' AND NOT EXISTS (
          SELECT 1 FROM public.iwf_lifters il WHERE il.db_lifter_id = ale.target_athlete_id
      ))
      OR
      (upper(fr.short_code) = 'OWLCMS' AND NOT EXISTS (
          SELECT 1 FROM public.owlcms_lifters ol WHERE ol.lifter_id = ale.target_athlete_id
      ))
  );

COMMIT;
