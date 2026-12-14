-- ==============================================================================
-- Migration: Multi-Federation Alias Review Snapshotting & Manual Ticket Staging
-- Description:
--   Owner-run migration. Apply after migrations/add_alias_review_resolution.sql.
--   1. Updates public.snapshot_alias_review() so BEFORE INSERT snapshotting on
--      public.admin_review_queue routes primary_entity_id and candidate_entity_id
--      into USA Weightlifting (USAW), International Weightlifting Federation (IWF),
--      or Open Weightlifting Competition Management System (OWLCMS) seed arrays
--      based on primary_entity_type and candidate_entity_type.
--   2. Updates public.resolve_alias_review() so manually staged
--      alias_decouple_review rows can link to any open issue ticket and item
--      regardless of target_data_source, target_entity_type, or issue_category,
--      and can also be resolved when staged standalone without a linked ticket.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Multi-Federation Snapshot Trigger Function: public.snapshot_alias_review
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.snapshot_alias_review()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_usaw_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_iwf_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_owlcms_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_snap JSONB;
BEGIN
    IF NEW.category IN ('alias_decouple_review', 'usaw_transitive_collision') THEN
        IF NEW.primary_entity_id IS NOT NULL THEN
            IF NEW.primary_entity_type = 'usaw_lifters' THEN
                v_usaw_ids := array_append(v_usaw_ids, NEW.primary_entity_id);
            ELSIF NEW.primary_entity_type = 'iwf_lifters' THEN
                v_iwf_ids := array_append(v_iwf_ids, NEW.primary_entity_id);
            ELSIF NEW.primary_entity_type = 'owlcms_lifters' THEN
                v_owlcms_ids := array_append(v_owlcms_ids, NEW.primary_entity_id);
            END IF;
        END IF;

        IF NEW.candidate_entity_id IS NOT NULL THEN
            IF NEW.candidate_entity_type = 'usaw_lifters' THEN
                v_usaw_ids := array_append(v_usaw_ids, NEW.candidate_entity_id);
            ELSIF NEW.candidate_entity_type = 'iwf_lifters' THEN
                v_iwf_ids := array_append(v_iwf_ids, NEW.candidate_entity_id);
            ELSIF NEW.candidate_entity_type = 'owlcms_lifters' THEN
                v_owlcms_ids := array_append(v_owlcms_ids, NEW.candidate_entity_id);
            END IF;
        END IF;

        v_snap := public.alias_review_snapshot(v_usaw_ids, v_iwf_ids, v_owlcms_ids);

        IF COALESCE(NEW.evidence, '{}'::jsonb)->>'candidate_alias_id' IS NOT NULL THEN
            v_snap := v_snap - 'candidate_alias_id';
        END IF;

        NEW.evidence := COALESCE(NEW.evidence, '{}'::jsonb) || v_snap;
    END IF;

    RETURN NEW;
END;
$function$;

-- ------------------------------------------------------------------------------
-- 2. Transactional Alias-Review Resolver RPC: public.resolve_alias_review
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_alias_review(
    p_review_id TEXT,
    p_action TEXT,
    p_selected_alias_id UUID DEFAULT NULL,
    p_reason TEXT DEFAULT NULL,
    p_actor_id UUID DEFAULT NULL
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
    v_review public.admin_review_queue%ROWTYPE;
    v_alias public.athlete_aliases%ROWTYPE;
    v_snapshot JSONB;
    v_ticket public.issue_tickets%ROWTYPE;
    v_result JSONB;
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

    IF v_action IS NULL
       OR v_reason IS NULL
       OR (v_action = 'APPROVE_SEPARATION' AND p_selected_alias_id IS NULL)
       OR (v_action = 'VERIFY_NO_CHANGE' AND p_selected_alias_id IS NOT NULL) THEN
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
        SELECT value INTO v_snapshot
        FROM jsonb_array_elements(COALESCE(v_review.evidence->'alias_edges', '[]'::jsonb))
        WHERE value->>'alias_id' = p_selected_alias_id::text;

        IF v_snapshot IS NULL THEN
            RAISE EXCEPTION 'Selected alias is not present in the staged evidence'
                USING ERRCODE = '23514';
        END IF;

        SELECT * INTO v_alias
        FROM public.athlete_aliases
        WHERE id = p_selected_alias_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Selected alias no longer exists'
                USING ERRCODE = 'P0002';
        END IF;

        IF (v_alias.usaw_lifter_id, v_alias.iwf_db_lifter_id, v_alias.iwf_db_lifter_id_2,
            v_alias.owlcms_lifter_id, v_alias.owlcms_lifter_id_2) IS DISTINCT FROM
           ((v_snapshot->>'usaw_lifter_id')::BIGINT, (v_snapshot->>'iwf_db_lifter_id')::BIGINT,
            (v_snapshot->>'iwf_db_lifter_id_2')::BIGINT, (v_snapshot->>'owlcms_lifter_id')::BIGINT,
            (v_snapshot->>'owlcms_lifter_id_2')::BIGINT) THEN
            RAISE EXCEPTION 'Selected alias endpoints no longer match the staged evidence'
                USING ERRCODE = '23514';
        END IF;

        SELECT * INTO a FROM public.alias_review_nodes(v_alias) LIMIT 1;
        SELECT * INTO b FROM public.alias_review_nodes(v_alias) OFFSET 1 LIMIT 1;
        IF a.entity_id IS NULL OR b.entity_id IS NULL THEN
            RAISE EXCEPTION 'Invalid alias endpoints'
                USING ERRCODE = '23514';
        END IF;

        INSERT INTO public.rejected_athlete_aliases (
            federation_a, entity_id_a, federation_b, entity_id_b, review_id, reason, rejected_by
        ) VALUES (
            a.federation, a.entity_id, b.federation, b.entity_id, p_review_id, v_reason, v_actor_id
        )
        ON CONFLICT (federation_a, entity_id_a, federation_b, entity_id_b) DO NOTHING;

        v_result := public.decouple_athlete_alias(p_selected_alias_id, v_reason);
    END IF;

    UPDATE public.admin_review_queue
    SET status = 'RESOLVED',
        resolved_at = now(),
        resolved_by = v_actor_id::text,
        evidence = COALESCE(evidence, '{}'::jsonb) || jsonb_build_object(
            'alias_resolution', jsonb_build_object(
                'action', v_action,
                'selected_alias_id', p_selected_alias_id,
                'reason', v_reason,
                'actor_id', v_actor_id,
                'resolved_at', now(),
                'result', v_result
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
        'removed_alias', COALESCE(v_result->'removed_alias', 'null'::jsonb),
        'affected_entities', COALESCE(v_result->'affected_entities', jsonb_build_object('usaw', '[]'::jsonb, 'iwf', '[]'::jsonb, 'owlcms', '[]'::jsonb)),
        'shards_enqueued', COALESCE((v_result->>'shards_enqueued')::INTEGER, 0),
        'evaluations_blacklisted', COALESCE((v_result->>'evaluations_blacklisted')::INTEGER, 0),
        'result', v_result
    );
END;
$function$;

-- ------------------------------------------------------------------------------
-- 3. Function Permissions
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.snapshot_alias_review() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID) TO authenticated, service_role;

COMMIT;
