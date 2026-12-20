-- ==============================================================================
-- Migration: Allow VERIFY_NO_CHANGE on Closed or Missing Linked Issue Tickets
-- Description:
--   Updates public.resolve_alias_review() so p_action = 'VERIFY_NO_CHANGE' can
--   resolve a PENDING admin_review_queue row even when its linked issue ticket
--   or item is already closed ('resolved' / 'verified_no_change') or missing.
--   - Skips updating public.issue_tickets and public.issue_ticket_events when
--     the linked ticket is not open.
--   - Preserves strict open-ticket enforcement for APPROVE_SEPARATION.
--   - Keeps storing resolution reason inside evidence->'alias_resolution'->>'reason'
--     alongside resolved_by and resolved_at on public.admin_review_queue.
--
-- Prerequisite:
--   migrations/add_multi_link_resolve_alias_review_and_snapshot_profiles.sql
--
-- Execution: Owner-run against the target database.
-- ==============================================================================

BEGIN;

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
    v_ticket_open BOOLEAN := false;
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

        IF FOUND AND v_ticket.status NOT IN ('resolved', 'verified_no_change') THEN
            v_ticket_open := true;
        ELSIF v_action <> 'VERIFY_NO_CHANGE' THEN
            RAISE EXCEPTION 'Linked open issue ticket and item are required'
                USING ERRCODE = '23514';
        ELSE
            -- Leave v_status as the existing closed status (or NULL if ticket/item is missing)
            -- and skip updating public.issue_tickets / public.issue_ticket_events.
            v_status := v_ticket.status;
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
                'ticket_update_skipped', (v_has_ticket AND NOT v_ticket_open),
                'results', v_results,
                'result', v_single_result
            )
        )
    WHERE id = v_review.id;

    IF v_ticket_open THEN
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

REVOKE ALL ON FUNCTION public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID, UUID[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID, UUID[]) TO authenticated, service_role;

COMMIT;
