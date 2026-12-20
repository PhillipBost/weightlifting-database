-- ==============================================================================
-- Migration: Transitive Connected-Component Confirm Match RPC
-- Description:
--   Owner-run migration. Apply after migrations/add_alias_review_resolution.sql
--   and migrations/create_athlete_linking_evaluations_table.sql.
--   1. Adds public.athlete_alias_component_nodes(p_federation, p_entity_id) to
--      resolve full connected identity components over sparse pairwise
--      public.athlete_aliases rows (check_alias_type = 2).
--   2. Adds public.confirm_athlete_match(p_evaluation_id, p_actor_id, p_notes,
--      p_allow_override_rejected) as the authoritative atomic RPC for
--      CONFIRM_MATCH:
--        - Pre-checks public.rejected_athlete_aliases across the two clusters
--          before inserting with manual_override = true (preventing silent
--          un-rejection via guard_rejected_athlete_alias()).
--        - Inserts the confirmed pairwise edge in public.athlete_aliases
--          (respecting check_alias_type = 2).
--        - Marks the target evaluation_id, any reverse REVIEW_NEEDED row, and
--          any other REVIEW_NEEDED row whose endpoints now belong to the same
--          connected component as MATCHED.
--        - Enqueues all cluster nodes in public.athlete_shard_queue.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Connected-Component Helper over Sparse Pairwise public.athlete_aliases
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.athlete_alias_component_nodes(
    p_federation TEXT,
    p_entity_id BIGINT
)
RETURNS TABLE (federation TEXT, entity_id BIGINT)
LANGUAGE sql
STABLE
SET search_path = public
AS $function$
    WITH RECURSIVE connected_edges(id) AS (
        SELECT a.id
        FROM public.athlete_aliases a
        WHERE (lower(btrim(p_federation)) = 'usaw' AND a.usaw_lifter_id = p_entity_id)
           OR (lower(btrim(p_federation)) = 'iwf' AND (a.iwf_db_lifter_id = p_entity_id OR a.iwf_db_lifter_id_2 = p_entity_id))
           OR (lower(btrim(p_federation)) = 'owlcms' AND (a.owlcms_lifter_id = p_entity_id OR a.owlcms_lifter_id_2 = p_entity_id))
        UNION
        SELECT a.id
        FROM connected_edges c
        JOIN public.athlete_aliases prior ON prior.id = c.id
        JOIN public.athlete_aliases a ON
            (a.usaw_lifter_id IS NOT NULL AND a.usaw_lifter_id = prior.usaw_lifter_id)
            OR (a.iwf_db_lifter_id IS NOT NULL AND a.iwf_db_lifter_id IN (prior.iwf_db_lifter_id, prior.iwf_db_lifter_id_2))
            OR (a.iwf_db_lifter_id_2 IS NOT NULL AND a.iwf_db_lifter_id_2 IN (prior.iwf_db_lifter_id, prior.iwf_db_lifter_id_2))
            OR (a.owlcms_lifter_id IS NOT NULL AND a.owlcms_lifter_id IN (prior.owlcms_lifter_id, prior.owlcms_lifter_id_2))
            OR (a.owlcms_lifter_id_2 IS NOT NULL AND a.owlcms_lifter_id_2 IN (prior.owlcms_lifter_id, prior.owlcms_lifter_id_2))
    )
    SELECT DISTINCT n.federation, n.entity_id
    FROM (
        SELECT lower(btrim(p_federation)) AS federation, p_entity_id AS entity_id
        WHERE p_entity_id IS NOT NULL
        UNION
        SELECT an.federation, an.entity_id
        FROM connected_edges ce
        JOIN public.athlete_aliases a ON a.id = ce.id
        CROSS JOIN LATERAL public.alias_review_nodes(a) an
    ) n
    WHERE n.entity_id IS NOT NULL
    ORDER BY n.federation, n.entity_id;
$function$;

GRANT EXECUTE ON FUNCTION public.athlete_alias_component_nodes(TEXT, BIGINT) TO service_role, authenticated;

-- ------------------------------------------------------------------------------
-- 2. Authoritative Atomic CONFIRM_MATCH RPC
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.confirm_athlete_match(
    p_evaluation_id BIGINT,
    p_actor_id UUID DEFAULT NULL,
    p_notes TEXT DEFAULT NULL,
    p_allow_override_rejected BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_actor_id UUID;
    v_eval public.athlete_linking_evaluations%ROWTYPE;
    v_src_fed TEXT;
    v_tgt_fed TEXT;
    v_src_id BIGINT;
    v_tgt_id BIGINT;
    v_usaw_id BIGINT := NULL;
    v_iwf_id BIGINT := NULL;
    v_iwf_id_2 BIGINT := NULL;
    v_owlcms_id BIGINT := NULL;
    v_owlcms_id_2 BIGINT := NULL;
    v_canon_fed_a TEXT;
    v_canon_id_a BIGINT;
    v_canon_fed_b TEXT;
    v_canon_id_b BIGINT;
    v_already_connected BOOLEAN := false;
    v_already_matched BOOLEAN := false;
    v_alias_id UUID := NULL;
    v_rejected_conflicts JSONB := '[]'::jsonb;
    v_closed_reverse_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_closed_transitive_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_cluster_nodes JSONB := '[]'::jsonb;
    v_cluster_size INTEGER := 0;
    v_shards_enqueued INTEGER := 0;
    v_resolution_meta JSONB;
    v_resolved_at TIMESTAMPTZ := NOW();
BEGIN
    v_actor_id := COALESCE(p_actor_id, auth.uid());
    IF v_actor_id IS NULL
       OR NOT COALESCE(public.is_admin(v_actor_id), false)
       OR (auth.role() IS DISTINCT FROM 'service_role' AND auth.uid() IS DISTINCT FROM v_actor_id) THEN
        RAISE EXCEPTION 'Administrator authentication required'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_eval
    FROM public.athlete_linking_evaluations
    WHERE evaluation_id = p_evaluation_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', format('athlete_linking_evaluations row %s not found', p_evaluation_id)
        );
    END IF;

    IF v_eval.target_athlete_id IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', format('Evaluation %s has no target_athlete_id to confirm', p_evaluation_id)
        );
    END IF;

    SELECT lower(btrim(short_code)) INTO v_src_fed
    FROM public.federation_registry
    WHERE id = v_eval.source_federation_id;

    SELECT lower(btrim(short_code)) INTO v_tgt_fed
    FROM public.federation_registry
    WHERE id = v_eval.target_federation_id;

    IF v_src_fed IS NULL OR v_tgt_fed IS NULL
       OR v_src_fed NOT IN ('usaw', 'iwf', 'owlcms')
       OR v_tgt_fed NOT IN ('usaw', 'iwf', 'owlcms') THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', format('Unsupported federation pair (%s -> %s)', COALESCE(v_src_fed, 'null'), COALESCE(v_tgt_fed, 'null'))
        );
    END IF;

    v_src_id := v_eval.source_athlete_id;
    v_tgt_id := v_eval.target_athlete_id;

    IF v_src_fed = v_tgt_fed AND v_src_id = v_tgt_id THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', format('Cannot link athlete [%s:%s] to itself', v_src_fed, v_src_id)
        );
    END IF;

    v_already_matched := (v_eval.status = 'MATCHED');

    -- Canonical pair ordering matching public.rejected_athlete_aliases CHECK
    IF (v_src_fed, v_src_id) < (v_tgt_fed, v_tgt_id) THEN
        v_canon_fed_a := v_src_fed;
        v_canon_id_a := v_src_id;
        v_canon_fed_b := v_tgt_fed;
        v_canon_id_b := v_tgt_id;
    ELSE
        v_canon_fed_a := v_tgt_fed;
        v_canon_id_a := v_tgt_id;
        v_canon_fed_b := v_src_fed;
        v_canon_id_b := v_src_id;
    END IF;

    -- Map endpoints to pairwise public.athlete_aliases columns (check_alias_type = 2)
    IF v_src_fed = 'usaw' AND v_tgt_fed = 'iwf' THEN
        v_usaw_id := v_src_id; v_iwf_id := v_tgt_id;
    ELSIF v_src_fed = 'iwf' AND v_tgt_fed = 'usaw' THEN
        v_iwf_id := v_src_id; v_usaw_id := v_tgt_id;
    ELSIF v_src_fed = 'usaw' AND v_tgt_fed = 'owlcms' THEN
        v_usaw_id := v_src_id; v_owlcms_id := v_tgt_id;
    ELSIF v_src_fed = 'owlcms' AND v_tgt_fed = 'usaw' THEN
        v_owlcms_id := v_src_id; v_usaw_id := v_tgt_id;
    ELSIF v_src_fed = 'iwf' AND v_tgt_fed = 'owlcms' THEN
        v_iwf_id := v_src_id; v_owlcms_id := v_tgt_id;
    ELSIF v_src_fed = 'owlcms' AND v_tgt_fed = 'iwf' THEN
        v_owlcms_id := v_src_id; v_iwf_id := v_tgt_id;
    ELSIF v_src_fed = 'iwf' AND v_tgt_fed = 'iwf' THEN
        v_iwf_id := LEAST(v_src_id, v_tgt_id); v_iwf_id_2 := GREATEST(v_src_id, v_tgt_id);
    ELSIF v_src_fed = 'owlcms' AND v_tgt_fed = 'owlcms' THEN
        v_owlcms_id := LEAST(v_src_id, v_tgt_id); v_owlcms_id_2 := GREATEST(v_src_id, v_tgt_id);
    ELSE
        RETURN jsonb_build_object(
            'success', false,
            'error', format('Unsupported pairwise edge type (%s <-> %s)', v_src_fed, v_tgt_fed)
        );
    END IF;

    -- Check whether source and target are already in the same connected component
    SELECT EXISTS (
        SELECT 1
        FROM public.athlete_alias_component_nodes(v_src_fed, v_src_id) sc
        WHERE sc.federation = v_tgt_fed AND sc.entity_id = v_tgt_id
    ) INTO v_already_connected;

    -- Pre-check rejected_athlete_aliases across the two clusters BEFORE inserting
    -- with manual_override = true (which triggers automatic deletion of direct rejections).
    IF NOT v_already_connected THEN
        WITH src_comp AS (
            SELECT federation, entity_id
            FROM public.athlete_alias_component_nodes(v_src_fed, v_src_id)
        ),
        tgt_comp AS (
            SELECT federation, entity_id
            FROM public.athlete_alias_component_nodes(v_tgt_fed, v_tgt_id)
        )
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'federation_a', r.federation_a,
            'entity_id_a', r.entity_id_a,
            'federation_b', r.federation_b,
            'entity_id_b', r.entity_id_b,
            'review_id', r.review_id,
            'reason', r.reason,
            'is_direct_pair', (
                r.federation_a = v_canon_fed_a AND r.entity_id_a = v_canon_id_a
                AND r.federation_b = v_canon_fed_b AND r.entity_id_b = v_canon_id_b
            )
        ) ORDER BY r.federation_a, r.entity_id_a, r.federation_b, r.entity_id_b), '[]'::jsonb)
        INTO v_rejected_conflicts
        FROM public.rejected_athlete_aliases r
        WHERE (
            EXISTS (SELECT 1 FROM src_comp s WHERE s.federation = r.federation_a AND s.entity_id = r.entity_id_a)
            AND EXISTS (SELECT 1 FROM tgt_comp t WHERE t.federation = r.federation_b AND t.entity_id = r.entity_id_b)
        ) OR (
            EXISTS (SELECT 1 FROM tgt_comp t WHERE t.federation = r.federation_a AND t.entity_id = r.entity_id_a)
            AND EXISTS (SELECT 1 FROM src_comp s WHERE s.federation = r.federation_b AND s.entity_id = r.entity_id_b)
        );

        IF jsonb_array_length(v_rejected_conflicts) > 0 AND NOT COALESCE(p_allow_override_rejected, false) THEN
            RETURN jsonb_build_object(
                'success', false,
                'already_matched', v_already_matched,
                'blocked_by_rejection', true,
                'error', 'Merge conflicts with rejected_athlete_aliases entries in the target cluster',
                'rejected_conflicts', v_rejected_conflicts
            );
        END IF;
    END IF;

    -- Look up or insert the confirmed pairwise edge in public.athlete_aliases
    SELECT aa.id INTO v_alias_id
    FROM public.athlete_aliases aa
    WHERE aa.usaw_lifter_id IS NOT DISTINCT FROM v_usaw_id
      AND aa.iwf_db_lifter_id IS NOT DISTINCT FROM v_iwf_id
      AND aa.iwf_db_lifter_id_2 IS NOT DISTINCT FROM v_iwf_id_2
      AND aa.owlcms_lifter_id IS NOT DISTINCT FROM v_owlcms_id
      AND aa.owlcms_lifter_id_2 IS NOT DISTINCT FROM v_owlcms_id_2
    LIMIT 1;

    IF v_alias_id IS NULL THEN
        BEGIN
            INSERT INTO public.athlete_aliases (
                usaw_lifter_id,
                iwf_db_lifter_id,
                iwf_db_lifter_id_2,
                owlcms_lifter_id,
                owlcms_lifter_id_2,
                match_confidence,
                manual_override
            ) VALUES (
                v_usaw_id,
                v_iwf_id,
                v_iwf_id_2,
                v_owlcms_id,
                v_owlcms_id_2,
                v_eval.confidence_score,
                true
            )
            RETURNING id INTO v_alias_id;
        EXCEPTION WHEN unique_violation THEN
            SELECT aa.id INTO v_alias_id
            FROM public.athlete_aliases aa
            WHERE aa.usaw_lifter_id IS NOT DISTINCT FROM v_usaw_id
              AND aa.iwf_db_lifter_id IS NOT DISTINCT FROM v_iwf_id
              AND aa.iwf_db_lifter_id_2 IS NOT DISTINCT FROM v_iwf_id_2
              AND aa.owlcms_lifter_id IS NOT DISTINCT FROM v_owlcms_id
              AND aa.owlcms_lifter_id_2 IS NOT DISTINCT FROM v_owlcms_id_2
            LIMIT 1;
        END;
    END IF;

    v_resolution_meta := jsonb_build_object(
        'action', 'CONFIRM_MATCH',
        'actor_id', v_actor_id,
        'alias_id', v_alias_id,
        'resolved_at', v_resolved_at,
        'allow_override_rejected', COALESCE(p_allow_override_rejected, false)
    );

    -- 1. Mark target evaluation MATCHED (preserving existing evidence_breakdown keys)
    UPDATE public.athlete_linking_evaluations
    SET status = 'MATCHED',
        evaluated_at = COALESCE(evaluated_at, v_resolved_at),
        reviewer_notes = COALESCE(NULLIF(btrim(COALESCE(p_notes, '')), ''), reviewer_notes),
        evidence_breakdown = COALESCE(evidence_breakdown, '{}'::jsonb) || jsonb_build_object(
            'admin_resolution', COALESCE(evidence_breakdown->'admin_resolution', '{}'::jsonb) || v_resolution_meta
        ),
        updated_at = v_resolved_at
    WHERE evaluation_id = p_evaluation_id;

    -- 2. Close reverse REVIEW_NEEDED row(s): target -> source
    WITH closed_rev AS (
        UPDATE public.athlete_linking_evaluations e
        SET status = 'MATCHED',
            evaluated_at = COALESCE(e.evaluated_at, v_resolved_at),
            reviewer_notes = COALESCE(NULLIF(btrim(COALESCE(p_notes, '')), ''), e.reviewer_notes),
            evidence_breakdown = COALESCE(e.evidence_breakdown, '{}'::jsonb) || jsonb_build_object(
                'admin_resolution', COALESCE(e.evidence_breakdown->'admin_resolution', '{}'::jsonb)
                    || v_resolution_meta
                    || jsonb_build_object(
                        'superseded_by_evaluation_id', p_evaluation_id,
                        'auto_closed_reason', 'reverse_pair'
                    )
            ),
            updated_at = v_resolved_at
        WHERE e.status = 'REVIEW_NEEDED'
          AND e.evaluation_id <> p_evaluation_id
          AND e.source_federation_id = v_eval.target_federation_id
          AND e.source_athlete_id = v_tgt_id
          AND e.target_federation_id = v_eval.source_federation_id
          AND e.target_athlete_id = v_src_id
        RETURNING e.evaluation_id
    )
    SELECT COALESCE(array_agg(evaluation_id ORDER BY evaluation_id), ARRAY[]::BIGINT[])
    INTO v_closed_reverse_ids
    FROM closed_rev;

    -- 3. Compute unified connected component after insert
    SELECT
        COALESCE(jsonb_agg(jsonb_build_object('federation', c.federation, 'entity_id', c.entity_id) ORDER BY c.federation, c.entity_id), '[]'::jsonb),
        COUNT(*)::INTEGER
    INTO v_cluster_nodes, v_cluster_size
    FROM public.athlete_alias_component_nodes(v_src_fed, v_src_id) c;

    -- 4. Close any other REVIEW_NEEDED rows whose source AND target now belong to the same connected component
    WITH cluster AS (
        SELECT federation, entity_id
        FROM public.athlete_alias_component_nodes(v_src_fed, v_src_id)
    ),
    closed_trans AS (
        UPDATE public.athlete_linking_evaluations e
        SET status = 'MATCHED',
            evaluated_at = COALESCE(e.evaluated_at, v_resolved_at),
            evidence_breakdown = COALESCE(e.evidence_breakdown, '{}'::jsonb) || jsonb_build_object(
                'admin_resolution', COALESCE(e.evidence_breakdown->'admin_resolution', '{}'::jsonb)
                    || v_resolution_meta
                    || jsonb_build_object(
                        'superseded_by_evaluation_id', p_evaluation_id,
                        'auto_closed_reason', 'same_connected_component'
                    )
            ),
            updated_at = v_resolved_at
        FROM public.federation_registry sf,
             public.federation_registry tf
        WHERE e.status = 'REVIEW_NEEDED'
          AND e.target_athlete_id IS NOT NULL
          AND e.evaluation_id <> p_evaluation_id
          AND NOT (e.evaluation_id = ANY(v_closed_reverse_ids))
          AND sf.id = e.source_federation_id
          AND tf.id = e.target_federation_id
          AND EXISTS (
              SELECT 1 FROM cluster c
              WHERE c.federation = lower(btrim(sf.short_code))
                AND c.entity_id = e.source_athlete_id
          )
          AND EXISTS (
              SELECT 1 FROM cluster c
              WHERE c.federation = lower(btrim(tf.short_code))
                AND c.entity_id = e.target_athlete_id
          )
        RETURNING e.evaluation_id
    )
    SELECT COALESCE(array_agg(evaluation_id ORDER BY evaluation_id), ARRAY[]::BIGINT[])
    INTO v_closed_transitive_ids
    FROM closed_trans;

    -- 5. Enqueue all nodes in the merged cluster for immediate shard rebuild
    INSERT INTO public.athlete_shard_queue (federation, entity_id)
    SELECT c.federation, c.entity_id
    FROM public.athlete_alias_component_nodes(v_src_fed, v_src_id) c
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_shards_enqueued = ROW_COUNT;

    RETURN jsonb_build_object(
        'success', true,
        'already_matched', v_already_matched,
        'blocked_by_rejection', false,
        'alias_id', v_alias_id,
        'target_evaluation_id', p_evaluation_id,
        'closed_reverse_evaluation_ids', to_jsonb(v_closed_reverse_ids),
        'closed_transitive_evaluation_ids', to_jsonb(v_closed_transitive_ids),
        'cluster_size', v_cluster_size,
        'cluster_nodes', v_cluster_nodes,
        'rejected_conflicts', v_rejected_conflicts,
        'shards_enqueued', v_shards_enqueued
    );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.confirm_athlete_match(BIGINT, UUID, TEXT, BOOLEAN) TO service_role, authenticated;

COMMIT;
