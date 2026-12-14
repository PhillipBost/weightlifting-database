-- ==============================================================================
-- Migration: Multi-Link Atomic public.resolve_alias_review & Enriched Snapshots
-- Description:
--   Owner-run migration. Apply after
--   migrations/extend_alias_review_multifederation_and_manual_staging.sql.
--   1. Enriches public.alias_review_snapshot() with iwf_profiles and
--      owlcms_profiles metadata alongside usaw_profiles and alias_edges so
--      staged and historical RESOLVED cards preserve International Weightlifting
--      Federation (IWF) and Open Weightlifting Competition Management System
--      (OWLCMS) node details.
--   2. Upgrades public.resolve_alias_review() to accept p_selected_alias_ids
--      (UUID[]) while maintaining backward compatibility with p_selected_alias_id
--      (UUID). Validates and locks all selected aliases before severing any edge
--      so partial deletions never commit, deduplicates affected entity shard
--      counts, records removed_aliases in evidence->'alias_resolution', and
--      returns removed_aliases, removed_count, affected_entities,
--      shards_enqueued, evaluations_blacklisted, and backward-compatible
--      removed_alias/result keys when count = 1.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Enriched Connected-Graph Snapshot Helper: public.alias_review_snapshot
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.alias_review_snapshot(
    p_usaw_ids BIGINT[],
    p_iwf_ids BIGINT[],
    p_owlcms_ids BIGINT[]
)
RETURNS JSONB
LANGUAGE sql
VOLATILE
SET search_path = public
AS $function$
    WITH RECURSIVE connected(id) AS (
        SELECT a.id
        FROM public.athlete_aliases a
        WHERE a.usaw_lifter_id = ANY(COALESCE(p_usaw_ids, ARRAY[]::BIGINT[]))
           OR a.iwf_db_lifter_id = ANY(COALESCE(p_iwf_ids, ARRAY[]::BIGINT[]))
           OR a.iwf_db_lifter_id_2 = ANY(COALESCE(p_iwf_ids, ARRAY[]::BIGINT[]))
           OR a.owlcms_lifter_id = ANY(COALESCE(p_owlcms_ids, ARRAY[]::BIGINT[]))
           OR a.owlcms_lifter_id_2 = ANY(COALESCE(p_owlcms_ids, ARRAY[]::BIGINT[]))
        UNION
        SELECT a.id
        FROM connected c
        JOIN public.athlete_aliases prior ON prior.id = c.id
        JOIN public.athlete_aliases a ON
            (a.usaw_lifter_id IS NOT NULL AND a.usaw_lifter_id = prior.usaw_lifter_id)
            OR (a.iwf_db_lifter_id IS NOT NULL AND a.iwf_db_lifter_id IN (prior.iwf_db_lifter_id, prior.iwf_db_lifter_id_2))
            OR (a.iwf_db_lifter_id_2 IS NOT NULL AND a.iwf_db_lifter_id_2 IN (prior.iwf_db_lifter_id, prior.iwf_db_lifter_id_2))
            OR (a.owlcms_lifter_id IS NOT NULL AND a.owlcms_lifter_id IN (prior.owlcms_lifter_id, prior.owlcms_lifter_id_2))
            OR (a.owlcms_lifter_id_2 IS NOT NULL AND a.owlcms_lifter_id_2 IN (prior.owlcms_lifter_id, prior.owlcms_lifter_id_2))
    ),
    edges_materialized AS (
        SELECT a.*
        FROM connected c
        JOIN public.athlete_aliases a ON a.id = c.id
    ),
    usaw_profiles_json AS (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'lifter_id', l.lifter_id,
            'athlete_name', l.athlete_name,
            'membership_number', l.membership_number,
            'internal_id', l.internal_id
        ) ORDER BY l.lifter_id), '[]'::jsonb) AS val
        FROM public.usaw_lifters l
        WHERE l.lifter_id = ANY(COALESCE(p_usaw_ids, ARRAY[]::BIGINT[]))
           OR EXISTS (
                SELECT 1
                FROM edges_materialized em
                WHERE em.usaw_lifter_id = l.lifter_id
           )
    ),
    iwf_profiles_json AS (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'db_lifter_id', l.db_lifter_id,
            'iwf_lifter_id', l.iwf_lifter_id,
            'athlete_name', l.athlete_name,
            'gender', l.gender,
            'birth_year', l.birth_year,
            'country_code', l.country_code
        ) ORDER BY l.db_lifter_id), '[]'::jsonb) AS val
        FROM public.iwf_lifters l
        WHERE l.db_lifter_id = ANY(COALESCE(p_iwf_ids, ARRAY[]::BIGINT[]))
           OR EXISTS (
                SELECT 1
                FROM edges_materialized em
                WHERE l.db_lifter_id IN (em.iwf_db_lifter_id, em.iwf_db_lifter_id_2)
           )
    ),
    owlcms_profiles_json AS (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'lifter_id', l.lifter_id,
            'athlete_name', l.athlete_name,
            'gender', l.gender,
            'birth_year', l.birth_year,
            'country_code', l.country_code,
            'club_name', l.club_name,
            'membership_number', l.membership_number
        ) ORDER BY l.lifter_id), '[]'::jsonb) AS val
        FROM public.owlcms_lifters l
        WHERE l.lifter_id = ANY(COALESCE(p_owlcms_ids, ARRAY[]::BIGINT[]))
           OR EXISTS (
                SELECT 1
                FROM edges_materialized em
                WHERE l.lifter_id IN (em.owlcms_lifter_id, em.owlcms_lifter_id_2)
           )
    ),
    edges_json AS (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'alias_id', a.id,
            'usaw_lifter_id', a.usaw_lifter_id,
            'iwf_db_lifter_id', a.iwf_db_lifter_id,
            'iwf_db_lifter_id_2', a.iwf_db_lifter_id_2,
            'owlcms_lifter_id', a.owlcms_lifter_id,
            'owlcms_lifter_id_2', a.owlcms_lifter_id_2,
            'match_confidence', a.match_confidence,
            'manual_override', a.manual_override,
            'created_at', a.created_at,
            'updated_at', a.updated_at,
            'matching_evaluations', COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                    'evaluation_id', e.evaluation_id,
                    'status', e.status,
                    'algorithm_version', e.algorithm_version,
                    'confidence_score', e.confidence_score,
                    'is_blacklisted', e.is_blacklisted,
                    'evaluated_at', e.evaluated_at
                ) ORDER BY e.evaluation_id)
                FROM public.athlete_linking_evaluations e
                JOIN public.federation_registry sf ON sf.id = e.source_federation_id
                JOIN public.federation_registry tf ON tf.id = e.target_federation_id
                WHERE EXISTS (
                    SELECT 1
                    FROM public.alias_review_nodes(a) s
                    JOIN public.alias_review_nodes(a) t
                      ON (s.federation, s.entity_id) <> (t.federation, t.entity_id)
                    WHERE s.federation = lower(sf.short_code)
                      AND s.entity_id = e.source_athlete_id
                      AND t.federation = lower(tf.short_code)
                      AND t.entity_id = e.target_athlete_id
                )
            ), '[]'::jsonb)
        ) ORDER BY a.id), '[]'::jsonb) AS val
        FROM edges_materialized a
    ),
    candidate_pick AS (
        SELECT CASE
            WHEN (SELECT count(*) FROM edges_materialized) = 1 THEN
                (SELECT id::text FROM edges_materialized LIMIT 1)
            WHEN cardinality(COALESCE(p_usaw_ids, ARRAY[]::BIGINT[])) = 1
                 AND (SELECT count(*) FROM edges_materialized WHERE usaw_lifter_id = p_usaw_ids[1]) = 1 THEN
                (SELECT id::text FROM edges_materialized WHERE usaw_lifter_id = p_usaw_ids[1] LIMIT 1)
            ELSE NULL
        END AS candidate_alias_id
    )
    SELECT jsonb_build_object(
        'usaw_profiles', (SELECT val FROM usaw_profiles_json),
        'iwf_profiles', (SELECT val FROM iwf_profiles_json),
        'owlcms_profiles', (SELECT val FROM owlcms_profiles_json),
        'alias_edges', (SELECT val FROM edges_json),
        'candidate_alias_id', (SELECT candidate_alias_id FROM candidate_pick)
    );
$function$;

-- ------------------------------------------------------------------------------
-- 2. Atomic Multi-Link Resolver RPC: public.resolve_alias_review
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID);
DROP FUNCTION IF EXISTS public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID, UUID[]);

CREATE OR REPLACE FUNCTION public.resolve_alias_review(
    p_review_id TEXT,
    p_action TEXT,
    p_selected_alias_id UUID DEFAULT NULL,
    p_reason TEXT DEFAULT NULL,
    p_actor_id UUID DEFAULT NULL,
    p_selected_alias_ids UUID[] DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_actor_id UUID;
    v_action TEXT;
    v_reason TEXT;
    v_selected_ids UUID[] := ARRAY[]::UUID[];
    v_alias_id UUID;
    v_review public.admin_review_queue%ROWTYPE;
    v_alias public.athlete_aliases%ROWTYPE;
    v_snapshot JSONB;
    v_ticket public.issue_tickets%ROWTYPE;
    v_edge_result JSONB;
    v_results JSONB := '[]'::jsonb;
    v_removed_aliases JSONB := '[]'::jsonb;
    v_single_result JSONB := NULL;
    v_single_removed JSONB := NULL;
    v_affected_usaw BIGINT[] := ARRAY[]::BIGINT[];
    v_affected_iwf BIGINT[] := ARRAY[]::BIGINT[];
    v_affected_owlcms BIGINT[] := ARRAY[]::BIGINT[];
    v_shards_enqueued INTEGER := 0;
    v_evaluations_blacklisted INTEGER := 0;
    v_status TEXT;
    v_public_note TEXT;
    v_has_ticket BOOLEAN;
    a RECORD;
    b RECORD;
BEGIN
    v_actor_id := COALESCE(p_actor_id, auth.uid());
    IF v_actor_id IS NULL
       OR NOT COALESCE(public.is_admin(v_actor_id), false)
       OR (auth.role() IS DISTINCT FROM 'service_role' AND auth.uid() IS DISTINCT FROM v_actor_id) THEN
        RAISE EXCEPTION 'Administrator authentication required'
            USING ERRCODE = '42501';
    END IF;

    v_action := CASE lower(btrim(COALESCE(p_action, '')))
        WHEN 'approve_separation' THEN 'APPROVE_SEPARATION'
        WHEN 'separate' THEN 'APPROVE_SEPARATION'
        WHEN 'verify_no_change' THEN 'VERIFY_NO_CHANGE'
        ELSE NULL
    END;
    v_reason := NULLIF(btrim(COALESCE(p_reason, '')), '');

    -- Coalesce single p_selected_alias_id and array p_selected_alias_ids into a deduplicated, sorted UUID[]
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::UUID[])
      INTO v_selected_ids
    FROM unnest(
        COALESCE(p_selected_alias_ids, ARRAY[]::UUID[])
        || CASE WHEN p_selected_alias_id IS NOT NULL THEN ARRAY[p_selected_alias_id] ELSE ARRAY[]::UUID[] END
    ) AS x
    WHERE x IS NOT NULL;

    IF v_action IS NULL
       OR v_reason IS NULL
       OR (v_action = 'APPROVE_SEPARATION' AND cardinality(v_selected_ids) = 0)
       OR (v_action = 'VERIFY_NO_CHANGE' AND cardinality(v_selected_ids) > 0) THEN
        RAISE EXCEPTION 'Invalid alias review action, selected alias, or reason'
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_review
    FROM public.admin_review_queue
    WHERE id::text = p_review_id
    FOR UPDATE;

    IF NOT FOUND OR v_review.category NOT IN ('alias_decouple_review', 'usaw_transitive_collision') THEN
        RAISE EXCEPTION 'Alias review % not found', p_review_id
            USING ERRCODE = 'P0002';
    END IF;

    IF v_review.status <> 'PENDING' THEN
        RAISE EXCEPTION 'Alias review % is not PENDING (current status: %)', p_review_id, v_review.status
            USING ERRCODE = '23514';
    END IF;

    v_has_ticket := v_review.evidence->>'issue_ticket_id' IS NOT NULL
                    OR v_review.evidence->>'issue_ticket_item_id' IS NOT NULL;

    IF v_has_ticket THEN
        SELECT t.* INTO v_ticket
        FROM public.issue_tickets t
        JOIN public.issue_ticket_items i ON i.ticket_id = t.id
        WHERE t.id::text = v_review.evidence->>'issue_ticket_id'
          AND i.id::text = v_review.evidence->>'issue_ticket_item_id'
        FOR UPDATE OF t FOR SHARE OF i;

        IF NOT FOUND OR v_ticket.status IN ('resolved', 'verified_no_change') THEN
            RAISE EXCEPTION 'Linked open issue ticket and item are required'
                USING ERRCODE = '23514';
        END IF;
    END IF;

    IF v_action = 'APPROVE_SEPARATION' THEN
        -- Phase 1: Lock all requested alias rows in deterministic order to prevent deadlocks
        PERFORM id
        FROM public.athlete_aliases
        WHERE id = ANY(v_selected_ids)
        ORDER BY id
        FOR UPDATE;

        -- Phase 2: Pre-validate every requested alias before performing any deletion
        FOREACH v_alias_id IN ARRAY v_selected_ids LOOP
            SELECT value INTO v_snapshot
            FROM jsonb_array_elements(COALESCE(v_review.evidence->'alias_edges', '[]'::jsonb))
            WHERE value->>'alias_id' = v_alias_id::text;

            IF v_snapshot IS NULL THEN
                RAISE EXCEPTION 'Selected alias % is not present in the staged evidence', v_alias_id
                    USING ERRCODE = '23514';
            END IF;

            SELECT * INTO v_alias
            FROM public.athlete_aliases
            WHERE id = v_alias_id;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Selected alias % no longer exists', v_alias_id
                    USING ERRCODE = 'P0002';
            END IF;

            IF (v_alias.usaw_lifter_id, v_alias.iwf_db_lifter_id, v_alias.iwf_db_lifter_id_2,
                v_alias.owlcms_lifter_id, v_alias.owlcms_lifter_id_2) IS DISTINCT FROM
               ((v_snapshot->>'usaw_lifter_id')::BIGINT, (v_snapshot->>'iwf_db_lifter_id')::BIGINT,
                (v_snapshot->>'iwf_db_lifter_id_2')::BIGINT, (v_snapshot->>'owlcms_lifter_id')::BIGINT,
                (v_snapshot->>'owlcms_lifter_id_2')::BIGINT) THEN
                RAISE EXCEPTION 'Selected alias % endpoints no longer match the staged evidence', v_alias_id
                    USING ERRCODE = '23514';
            END IF;

            SELECT * INTO a FROM public.alias_review_nodes(v_alias) LIMIT 1;
            SELECT * INTO b FROM public.alias_review_nodes(v_alias) OFFSET 1 LIMIT 1;
            IF a.entity_id IS NULL OR b.entity_id IS NULL THEN
                RAISE EXCEPTION 'Invalid alias endpoints for %', v_alias_id
                    USING ERRCODE = '23514';
            END IF;
        END LOOP;

        -- Phase 3: Atomically reject, decouple, and aggregate across all validated aliases
        FOREACH v_alias_id IN ARRAY v_selected_ids LOOP
            SELECT * INTO v_alias
            FROM public.athlete_aliases
            WHERE id = v_alias_id;

            SELECT * INTO a FROM public.alias_review_nodes(v_alias) LIMIT 1;
            SELECT * INTO b FROM public.alias_review_nodes(v_alias) OFFSET 1 LIMIT 1;

            INSERT INTO public.rejected_athlete_aliases (
                federation_a, entity_id_a, federation_b, entity_id_b, review_id, reason, rejected_by
            ) VALUES (
                a.federation, a.entity_id, b.federation, b.entity_id, p_review_id, v_reason, v_actor_id
            )
            ON CONFLICT (federation_a, entity_id_a, federation_b, entity_id_b) DO NOTHING;

            v_edge_result := public.decouple_athlete_alias(v_alias_id, v_reason);

            v_results := v_results || jsonb_build_array(v_edge_result);
            IF v_edge_result->'removed_alias' IS NOT NULL THEN
                v_removed_aliases := v_removed_aliases || jsonb_build_array(v_edge_result->'removed_alias');
            END IF;

            v_evaluations_blacklisted := v_evaluations_blacklisted
                + COALESCE((v_edge_result->>'evaluations_blacklisted')::INTEGER, 0);

            SELECT v_affected_usaw || COALESCE(array_agg(x::BIGINT), ARRAY[]::BIGINT[])
              INTO v_affected_usaw
            FROM jsonb_array_elements_text(COALESCE(v_edge_result->'affected_entities'->'usaw', '[]'::jsonb)) AS x;

            SELECT v_affected_iwf || COALESCE(array_agg(x::BIGINT), ARRAY[]::BIGINT[])
              INTO v_affected_iwf
            FROM jsonb_array_elements_text(COALESCE(v_edge_result->'affected_entities'->'iwf', '[]'::jsonb)) AS x;

            SELECT v_affected_owlcms || COALESCE(array_agg(x::BIGINT), ARRAY[]::BIGINT[])
              INTO v_affected_owlcms
            FROM jsonb_array_elements_text(COALESCE(v_edge_result->'affected_entities'->'owlcms', '[]'::jsonb)) AS x;
        END LOOP;

        SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::BIGINT[]) INTO v_affected_usaw FROM unnest(v_affected_usaw) x;
        SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::BIGINT[]) INTO v_affected_iwf FROM unnest(v_affected_iwf) x;
        SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::BIGINT[]) INTO v_affected_owlcms FROM unnest(v_affected_owlcms) x;

        v_shards_enqueued := COALESCE(cardinality(v_affected_usaw), 0)
                           + COALESCE(cardinality(v_affected_iwf), 0)
                           + COALESCE(cardinality(v_affected_owlcms), 0);

        IF jsonb_array_length(v_results) = 1 THEN
            v_single_result := v_results->0;
        END IF;
        IF jsonb_array_length(v_removed_aliases) = 1 THEN
            v_single_removed := v_removed_aliases->0;
        END IF;
    END IF;

    UPDATE public.admin_review_queue
    SET status = 'RESOLVED',
        resolved_at = now(),
        resolved_by = v_actor_id::text,
        evidence = COALESCE(evidence, '{}'::jsonb) || jsonb_build_object(
            'alias_resolution', jsonb_build_object(
                'action', v_action,
                'selected_alias_id', CASE WHEN cardinality(v_selected_ids) = 1 THEN v_selected_ids[1] ELSE NULL END,
                'selected_alias_ids', to_jsonb(v_selected_ids),
                'removed_count', jsonb_array_length(v_removed_aliases),
                'removed_aliases', v_removed_aliases,
                'reason', v_reason,
                'actor_id', v_actor_id,
                'resolved_at', now(),
                'results', v_results,
                'result', v_single_result
            )
        )
    WHERE id = v_review.id;

    IF v_has_ticket THEN
        IF NOT EXISTS (
            SELECT 1
            FROM public.issue_ticket_items i
            WHERE i.ticket_id = v_ticket.id
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.admin_review_queue q
                  WHERE q.category IN ('alias_decouple_review', 'usaw_transitive_collision')
                    AND q.status = 'RESOLVED'
                    AND q.evidence->>'issue_ticket_item_id' = i.id::text
                    AND q.evidence->>'issue_ticket_id' = v_ticket.id::text
              )
        ) THEN
            v_status := CASE WHEN EXISTS (
                SELECT 1
                FROM public.admin_review_queue q
                WHERE q.category IN ('alias_decouple_review', 'usaw_transitive_collision')
                  AND q.evidence->>'issue_ticket_id' = v_ticket.id::text
                  AND q.evidence->'alias_resolution'->>'action' IN ('APPROVE_SEPARATION', 'separate')
            ) THEN 'resolved' ELSE 'verified_no_change' END;
        ELSE
            v_status := 'under_review';
        END IF;

        v_public_note := CASE v_status
            WHEN 'resolved' THEN 'The combined athlete link has been separated and affected athlete profiles have been queued for rebuild.'
            WHEN 'verified_no_change' THEN 'The reported athlete profile link was reviewed and verified as accurate with no changes needed.'
            ELSE 'An alias review was completed; other reported items on this ticket remain under review.'
        END;

        UPDATE public.issue_tickets
        SET status = v_status,
            resolved_at = CASE WHEN v_status IN ('resolved', 'verified_no_change') THEN now() ELSE NULL END,
            resolved_by_user_id = CASE WHEN v_status IN ('resolved', 'verified_no_change') THEN v_actor_id ELSE NULL END,
            public_resolution_note = CASE
                WHEN v_status IN ('resolved', 'verified_no_change') THEN v_public_note
                ELSE public_resolution_note
            END
        WHERE id = v_ticket.id;

        IF v_ticket.status <> v_status THEN
            INSERT INTO public.issue_ticket_events (
                ticket_id,
                event_type,
                from_status,
                to_status,
                public_message,
                is_public,
                actor_user_id,
                actor_role
            ) VALUES (
                v_ticket.id,
                'status_changed',
                v_ticket.status,
                v_status,
                v_public_note,
                true,
                v_actor_id,
                'admin'
            );
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'review_id', p_review_id,
        'action', v_action,
        'ticket_status', v_status,
        'selected_alias_ids', to_jsonb(v_selected_ids),
        'removed_count', jsonb_array_length(v_removed_aliases),
        'removed_aliases', v_removed_aliases,
        'removed_alias', COALESCE(v_single_removed, 'null'::jsonb),
        'affected_entities', jsonb_build_object(
            'usaw', to_jsonb(v_affected_usaw),
            'iwf', to_jsonb(v_affected_iwf),
            'owlcms', to_jsonb(v_affected_owlcms)
        ),
        'shards_enqueued', v_shards_enqueued,
        'evaluations_blacklisted', v_evaluations_blacklisted,
        'result', v_single_result
    );
END;
$function$;

-- ------------------------------------------------------------------------------
-- 3. Function Permissions
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.alias_review_snapshot(BIGINT[], BIGINT[], BIGINT[]) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID, UUID[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID, UUID[]) TO authenticated, service_role;

COMMIT;
