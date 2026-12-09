-- ==============================================================================
-- Migration: USAW Transitive Join Guard Trigger & One-Click Alias Decouple RPC
-- Description:
--   1. Prevents automatic cross-federation linkers (manual_override = false)
--      from silently creating a USA Weightlifting (USAW) transitive join where
--      two distinct usaw_lifter_id rows share the same iwf_db_lifter_id or
--      owlcms_lifter_id bridge. Instead, stages a PENDING review ticket in
--      public.admin_review_queue (category = 'usaw_transitive_collision') and
--      blocks the automatic insert.
--   2. Provides public.decouple_athlete_alias(p_alias_id, p_reason) so admins
--      can atomically remove a bad alias edge, blacklist the evaluation pair
--      in public.athlete_linking_evaluations (status = 'VETTED_ISOLATED',
--      is_blacklisted = true) to prevent re-linking, and enqueue all affected
--      entities in public.athlete_shard_queue for immediate shard rebuilds.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. USAW Transitive Join Guard Trigger on public.athlete_aliases
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_usaw_transitive_alias_collision()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_existing_usaw_id BIGINT;
    v_bridge_type TEXT;
    v_bridge_id BIGINT;
    v_incoming_name TEXT;
    v_existing_name TEXT;
    v_ticket_exists BOOLEAN;
BEGIN
    -- Explicit admin overrides are always allowed
    IF COALESCE(NEW.manual_override, false) = true THEN
        RETURN NEW;
    END IF;

    -- Only guard edges that attach a USAW lifter
    IF NEW.usaw_lifter_id IS NULL THEN
        RETURN NEW;
    END IF;

    -- Check if the target IWF lifter is already linked to a different USAW lifter
    IF NEW.iwf_db_lifter_id IS NOT NULL THEN
        SELECT aa.usaw_lifter_id
          INTO v_existing_usaw_id
        FROM public.athlete_aliases aa
        WHERE aa.usaw_lifter_id IS NOT NULL
          AND aa.usaw_lifter_id <> NEW.usaw_lifter_id
          AND (aa.iwf_db_lifter_id = NEW.iwf_db_lifter_id
               OR aa.iwf_db_lifter_id_2 = NEW.iwf_db_lifter_id)
          AND (TG_OP = 'INSERT' OR aa.id <> NEW.id)
        LIMIT 1;

        IF v_existing_usaw_id IS NOT NULL THEN
            v_bridge_type := 'iwf_lifters';
            v_bridge_id := NEW.iwf_db_lifter_id;
        END IF;
    END IF;

    -- Check if the target OWLCMS lifter is already linked to a different USAW lifter
    IF v_existing_usaw_id IS NULL AND NEW.owlcms_lifter_id IS NOT NULL THEN
        SELECT aa.usaw_lifter_id
          INTO v_existing_usaw_id
        FROM public.athlete_aliases aa
        WHERE aa.usaw_lifter_id IS NOT NULL
          AND aa.usaw_lifter_id <> NEW.usaw_lifter_id
          AND (aa.owlcms_lifter_id = NEW.owlcms_lifter_id
               OR aa.owlcms_lifter_id_2 = NEW.owlcms_lifter_id)
          AND (TG_OP = 'INSERT' OR aa.id <> NEW.id)
        LIMIT 1;

        IF v_existing_usaw_id IS NOT NULL THEN
            v_bridge_type := 'owlcms_lifters';
            v_bridge_id := NEW.owlcms_lifter_id;
        END IF;
    END IF;

    -- No USAW transitive collision detected; allow the insert/update
    IF v_existing_usaw_id IS NULL THEN
        RETURN NEW;
    END IF;

    -- Avoid duplicate PENDING tickets for the same USAW pair
    SELECT EXISTS (
        SELECT 1
        FROM public.admin_review_queue q
        WHERE q.category = 'usaw_transitive_collision'
          AND q.status = 'PENDING'
          AND (
              (q.primary_entity_id = v_existing_usaw_id AND q.candidate_entity_id = NEW.usaw_lifter_id)
              OR
              (q.primary_entity_id = NEW.usaw_lifter_id AND q.candidate_entity_id = v_existing_usaw_id)
          )
    ) INTO v_ticket_exists;

    IF NOT v_ticket_exists THEN
        SELECT athlete_name INTO v_existing_name
        FROM public.usaw_lifters WHERE lifter_id = v_existing_usaw_id;

        SELECT athlete_name INTO v_incoming_name
        FROM public.usaw_lifters WHERE lifter_id = NEW.usaw_lifter_id;

        INSERT INTO public.admin_review_queue (
            category,
            title,
            status,
            primary_entity_type,
            primary_entity_id,
            candidate_entity_type,
            candidate_entity_id,
            confidence_score,
            evidence
        ) VALUES (
            'usaw_transitive_collision',
            format(
                'Blocked automatic USAW transitive join: %s (%s) <-> %s (%s) via %s #%s',
                COALESCE(v_existing_name, 'Unknown'),
                v_existing_usaw_id,
                COALESCE(v_incoming_name, 'Unknown'),
                NEW.usaw_lifter_id,
                v_bridge_type,
                v_bridge_id
            ),
            'PENDING',
            'usaw_lifters',
            v_existing_usaw_id,
            'usaw_lifters',
            NEW.usaw_lifter_id,
            NEW.match_confidence,
            jsonb_build_object(
                'bridge_entity_type', v_bridge_type,
                'bridge_entity_id', v_bridge_id,
                'existing_usaw_lifter_id', v_existing_usaw_id,
                'existing_usaw_athlete_name', v_existing_name,
                'incoming_usaw_lifter_id', NEW.usaw_lifter_id,
                'incoming_usaw_athlete_name', v_incoming_name,
                'attempted_match_confidence', NEW.match_confidence,
                'detected_at', NOW()
            )
        );
    END IF;

    -- Silently skip the automatic insert/update so the two USAW profiles stay separate
    RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_guard_usaw_transitive_alias_collision
    ON public.athlete_aliases;

CREATE TRIGGER trigger_guard_usaw_transitive_alias_collision
    BEFORE INSERT OR UPDATE ON public.athlete_aliases
    FOR EACH ROW
    EXECUTE FUNCTION public.guard_usaw_transitive_alias_collision();

-- ------------------------------------------------------------------------------
-- 2. One-Click Admin Decouple RPC: public.decouple_athlete_alias
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.decouple_athlete_alias(
    p_alias_id UUID,
    p_reason TEXT DEFAULT 'Decoupled by admin review'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_alias RECORD;
    v_other_usaw_ids BIGINT[];
    v_blacklisted_evals INTEGER := 0;
    v_enqueued_count INTEGER := 0;
    v_uid BIGINT;
BEGIN
    -- Enforce admin-only access for authenticated callers (service_role bypasses auth.uid())
    IF auth.uid() IS NOT NULL AND NOT public.is_admin(auth.uid()) THEN
        RAISE EXCEPTION 'Forbidden: admin privileges required';
    END IF;

    SELECT * INTO v_alias
    FROM public.athlete_aliases
    WHERE id = p_alias_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', format('athlete_aliases row %s not found', p_alias_id)
        );
    END IF;

    -- Collect any sibling USAW lifters that were transitively sharing this bridge
    SELECT ARRAY(
        SELECT DISTINCT aa.usaw_lifter_id
        FROM public.athlete_aliases aa
        WHERE aa.id <> p_alias_id
          AND aa.usaw_lifter_id IS NOT NULL
          AND (
              (v_alias.iwf_db_lifter_id IS NOT NULL AND (aa.iwf_db_lifter_id = v_alias.iwf_db_lifter_id OR aa.iwf_db_lifter_id_2 = v_alias.iwf_db_lifter_id))
              OR
              (v_alias.owlcms_lifter_id IS NOT NULL AND (aa.owlcms_lifter_id = v_alias.owlcms_lifter_id OR aa.owlcms_lifter_id_2 = v_alias.owlcms_lifter_id))
          )
    ) INTO v_other_usaw_ids;

    -- 1. Delete the alias edge
    DELETE FROM public.athlete_aliases WHERE id = p_alias_id;

    -- 2. Blacklist matching evaluation ledger rows so auto-linkers do not re-create the edge
    UPDATE public.athlete_linking_evaluations
    SET status = 'VETTED_ISOLATED',
        is_blacklisted = true,
        reviewer_notes = COALESCE(p_reason, 'Decoupled by admin review'),
        updated_at = NOW()
    WHERE (
        (v_alias.usaw_lifter_id IS NOT NULL AND v_alias.iwf_db_lifter_id IS NOT NULL AND (
            (source_athlete_id = v_alias.usaw_lifter_id AND target_athlete_id = v_alias.iwf_db_lifter_id)
            OR (source_athlete_id = v_alias.iwf_db_lifter_id AND target_athlete_id = v_alias.usaw_lifter_id)
        ))
        OR
        (v_alias.usaw_lifter_id IS NOT NULL AND v_alias.owlcms_lifter_id IS NOT NULL AND (
            (source_athlete_id = v_alias.usaw_lifter_id AND target_athlete_id = v_alias.owlcms_lifter_id)
            OR (source_athlete_id = v_alias.owlcms_lifter_id AND target_athlete_id = v_alias.usaw_lifter_id)
        ))
    );
    GET DIAGNOSTICS v_blacklisted_evals = ROW_COUNT;

    -- 3. Enqueue all affected entities for immediate static shard rebuild
    IF v_alias.usaw_lifter_id IS NOT NULL THEN
        INSERT INTO public.athlete_shard_queue (federation, entity_id)
        VALUES ('usaw', v_alias.usaw_lifter_id)
        ON CONFLICT DO NOTHING;
        v_enqueued_count := v_enqueued_count + 1;
    END IF;

    IF v_other_usaw_ids IS NOT NULL THEN
        FOREACH v_uid IN ARRAY v_other_usaw_ids LOOP
            INSERT INTO public.athlete_shard_queue (federation, entity_id)
            VALUES ('usaw', v_uid)
            ON CONFLICT DO NOTHING;
            v_enqueued_count := v_enqueued_count + 1;
        END LOOP;
    END IF;

    IF v_alias.iwf_db_lifter_id IS NOT NULL THEN
        INSERT INTO public.athlete_shard_queue (federation, entity_id)
        VALUES ('iwf', v_alias.iwf_db_lifter_id)
        ON CONFLICT DO NOTHING;
        v_enqueued_count := v_enqueued_count + 1;
    END IF;

    IF v_alias.owlcms_lifter_id IS NOT NULL THEN
        INSERT INTO public.athlete_shard_queue (federation, entity_id)
        VALUES ('owlcms', v_alias.owlcms_lifter_id)
        ON CONFLICT DO NOTHING;
        v_enqueued_count := v_enqueued_count + 1;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'deleted_alias_id', p_alias_id,
        'usaw_lifter_id', v_alias.usaw_lifter_id,
        'iwf_db_lifter_id', v_alias.iwf_db_lifter_id,
        'owlcms_lifter_id', v_alias.owlcms_lifter_id,
        'sibling_usaw_ids_requeued', COALESCE(v_other_usaw_ids, ARRAY[]::BIGINT[]),
        'evaluations_blacklisted', v_blacklisted_evals,
        'shards_enqueued', v_enqueued_count
    );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.decouple_athlete_alias(UUID, TEXT) TO service_role, authenticated;

COMMIT;
