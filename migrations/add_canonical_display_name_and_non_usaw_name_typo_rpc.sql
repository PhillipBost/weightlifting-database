-- ==============================================================================
-- Migration: Canonical Display Name Selection, Typo Suppression on
--            public.athlete_aliases, and Non-USAW Name Typo Resolution RPC
-- Description:
--   Owner-run migration. Apply after
--   migrations/add_multi_link_resolve_alias_review_and_snapshot_profiles.sql.
--   1. Adds canonical_display_name (TEXT) and suppress_alternate_name
--      (BOOLEAN NOT NULL DEFAULT false) to public.athlete_aliases so
--      administrator CONFIRM_MATCH decisions persist preferred display names
--      and typo-suppression policies independently of source-table re-scrapes
--      or re-uploads.
--   2. Updates public.alias_review_snapshot() so alias_edges include
--      canonical_display_name and suppress_alternate_name.
--   3. Adds public.resolve_name_typo_review() to transactionally resolve
--      Open Weightlifting Competition Management System (OWLCMS) and
--      International Weightlifting Federation (IWF) data_hygiene_typo reviews
--      (standalone or clustered) in public.admin_review_queue, synchronize
--      connected athlete_aliases edges, enqueue all affected athlete shards,
--      and update any linked public.issue_tickets / public.issue_ticket_events.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Canonical Display Name & Typo-Suppression Columns on public.athlete_aliases
-- ------------------------------------------------------------------------------
ALTER TABLE public.athlete_aliases
    ADD COLUMN IF NOT EXISTS canonical_display_name TEXT NULL,
    ADD COLUMN IF NOT EXISTS suppress_alternate_name BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.athlete_aliases
    DROP CONSTRAINT IF EXISTS athlete_aliases_canonical_display_name_nonempty_check;

ALTER TABLE public.athlete_aliases
    ADD CONSTRAINT athlete_aliases_canonical_display_name_nonempty_check
    CHECK (canonical_display_name IS NULL OR btrim(canonical_display_name) <> '');

-- ------------------------------------------------------------------------------
-- 2. Include Canonical Name Policy Fields in public.alias_review_snapshot()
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
            'canonical_display_name', a.canonical_display_name,
            'suppress_alternate_name', COALESCE(a.suppress_alternate_name, false),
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
-- 3. Transactional Non-USAW Name Typo Resolver RPC: public.resolve_name_typo_review
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.resolve_name_typo_review(TEXT, TEXT, TEXT, BOOLEAN, TEXT, UUID);

CREATE OR REPLACE FUNCTION public.resolve_name_typo_review(
    p_review_id TEXT,
    p_action TEXT,
    p_canonical_display_name TEXT DEFAULT NULL,
    p_suppress_original_name BOOLEAN DEFAULT true,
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
    v_canonical_name TEXT;
    v_canonical_norm TEXT;
    v_suppress_original BOOLEAN;
    v_review public.admin_review_queue%ROWTYPE;
    v_ticket public.issue_tickets%ROWTYPE;
    v_has_ticket BOOLEAN;
    v_federation TEXT;
    v_original_name TEXT;
    v_current_name TEXT;
    v_suppressed_names TEXT[] := ARRAY[]::TEXT[];
    v_edge_ids UUID[] := ARRAY[]::UUID[];
    v_affected_usaw BIGINT[] := ARRAY[]::BIGINT[];
    v_affected_iwf BIGINT[] := ARRAY[]::BIGINT[];
    v_affected_owlcms BIGINT[] := ARRAY[]::BIGINT[];
    v_aliases_updated INTEGER := 0;
    v_shards_enqueued INTEGER := 0;
    v_ticket_status TEXT := NULL;
    v_public_note TEXT;
    v_entity_id BIGINT;
BEGIN
    -- 1. Administrator authentication check
    v_actor_id := COALESCE(p_actor_id, auth.uid());
    IF v_actor_id IS NULL
       OR NOT COALESCE(public.is_admin(v_actor_id), false)
       OR (auth.role() IS DISTINCT FROM 'service_role' AND auth.uid() IS DISTINCT FROM v_actor_id) THEN
        RAISE EXCEPTION 'Administrator authentication required'
            USING ERRCODE = '42501';
    END IF;

    -- 2. Normalize and validate arguments
    v_action := CASE lower(btrim(COALESCE(p_action, '')))
        WHEN 'approve_correction' THEN 'APPROVE_CORRECTION'
        WHEN 'approve' THEN 'APPROVE_CORRECTION'
        WHEN 'verify_no_change' THEN 'VERIFY_NO_CHANGE'
        ELSE NULL
    END;
    v_reason := NULLIF(btrim(COALESCE(p_reason, '')), '');
    v_canonical_name := NULLIF(btrim(COALESCE(p_canonical_display_name, '')), '');
    v_suppress_original := COALESCE(p_suppress_original_name, true);

    IF v_action IS NULL
       OR v_reason IS NULL
       OR (v_action = 'APPROVE_CORRECTION' AND v_canonical_name IS NULL)
       OR (v_action = 'VERIFY_NO_CHANGE' AND v_canonical_name IS NOT NULL) THEN
        RAISE EXCEPTION 'Invalid name typo review action, canonical display name, or reason'
            USING ERRCODE = '22023';
    END IF;

    -- 3. Lock the staged review row
    SELECT * INTO v_review
    FROM public.admin_review_queue
    WHERE id::text = p_review_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_review.category <> 'data_hygiene_typo'
       OR v_review.primary_entity_type NOT IN ('owlcms_lifters', 'iwf_lifters')
       OR v_review.primary_entity_id IS NULL THEN
        RAISE EXCEPTION 'Non-USAW data_hygiene_typo review % not found', p_review_id
            USING ERRCODE = 'P0002';
    END IF;

    IF v_review.status <> 'PENDING' THEN
        RAISE EXCEPTION 'Name typo review % is not PENDING (current status: %)', p_review_id, v_review.status
            USING ERRCODE = '23514';
    END IF;

    v_federation := CASE v_review.primary_entity_type
        WHEN 'owlcms_lifters' THEN 'owlcms'
        WHEN 'iwf_lifters' THEN 'iwf'
    END;

    -- 4. Lock target lifter profile (standalone or clustered)
    IF v_federation = 'owlcms' THEN
        SELECT l.athlete_name INTO v_original_name
        FROM public.owlcms_lifters l
        WHERE l.lifter_id = v_review.primary_entity_id
        FOR SHARE;
    ELSE
        SELECT l.athlete_name INTO v_original_name
        FROM public.iwf_lifters l
        WHERE l.db_lifter_id = v_review.primary_entity_id
        FOR SHARE;
    END IF;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Target % athlete % not found', v_federation, v_review.primary_entity_id
            USING ERRCODE = 'P0002';
    END IF;

    -- 5. Validate optional linked open issue ticket and item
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

    -- 6. Apply canonical name and typo suppression across standalone or clustered profile
    IF v_action = 'APPROVE_CORRECTION' THEN
        v_canonical_norm := lower(regexp_replace(v_canonical_name, '\s+', ' ', 'g'));
        v_current_name := NULLIF(btrim(COALESCE(v_review.evidence->>'current_name', '')), '');

        -- Traverse full connected component in public.athlete_aliases (if any)
        WITH RECURSIVE connected(id) AS (
            SELECT a.id
            FROM public.athlete_aliases a
            WHERE (v_federation = 'owlcms' AND (a.owlcms_lifter_id = v_review.primary_entity_id OR a.owlcms_lifter_id_2 = v_review.primary_entity_id))
               OR (v_federation = 'iwf' AND (a.iwf_db_lifter_id = v_review.primary_entity_id OR a.iwf_db_lifter_id_2 = v_review.primary_entity_id))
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
        )
        SELECT COALESCE(array_agg(DISTINCT id ORDER BY id), ARRAY[]::UUID[])
          INTO v_edge_ids
        FROM connected;

        IF cardinality(v_edge_ids) > 0 THEN
            -- Deterministic row locking before updates
            PERFORM id
            FROM public.athlete_aliases
            WHERE id = ANY(v_edge_ids)
            ORDER BY id
            FOR UPDATE;

            SELECT
                COALESCE(array_agg(DISTINCT a.usaw_lifter_id ORDER BY a.usaw_lifter_id) FILTER (WHERE a.usaw_lifter_id IS NOT NULL), ARRAY[]::BIGINT[]),
                COALESCE(array_agg(DISTINCT iwf_id ORDER BY iwf_id) FILTER (WHERE iwf_id IS NOT NULL), ARRAY[]::BIGINT[]),
                COALESCE(array_agg(DISTINCT owlcms_id ORDER BY owlcms_id) FILTER (WHERE owlcms_id IS NOT NULL), ARRAY[]::BIGINT[])
              INTO v_affected_usaw, v_affected_iwf, v_affected_owlcms
            FROM public.athlete_aliases a
            LEFT JOIN LATERAL unnest(ARRAY[a.iwf_db_lifter_id, a.iwf_db_lifter_id_2]) AS iwf_id ON true
            LEFT JOIN LATERAL unnest(ARRAY[a.owlcms_lifter_id, a.owlcms_lifter_id_2]) AS owlcms_id ON true
            WHERE a.id = ANY(v_edge_ids);
        END IF;

        -- Ensure the target athlete is always in the affected set (covers standalone profiles)
        IF v_federation = 'owlcms' AND NOT (v_review.primary_entity_id = ANY(v_affected_owlcms)) THEN
            v_affected_owlcms := array_append(v_affected_owlcms, v_review.primary_entity_id);
        ELSIF v_federation = 'iwf' AND NOT (v_review.primary_entity_id = ANY(v_affected_iwf)) THEN
            v_affected_iwf := array_append(v_affected_iwf, v_review.primary_entity_id);
        END IF;

        -- Build deduplicated list of suppressed non-canonical spellings
        IF v_suppress_original THEN
            SELECT COALESCE(array_agg(DISTINCT candidate_name ORDER BY candidate_name), ARRAY[]::TEXT[])
              INTO v_suppressed_names
            FROM (
                SELECT NULLIF(btrim(v_original_name), '') AS candidate_name
                UNION
                SELECT v_current_name AS candidate_name
                UNION
                SELECT NULLIF(btrim(ol.athlete_name), '') AS candidate_name
                FROM public.owlcms_lifters ol
                WHERE v_federation = 'owlcms'
                  AND ol.lifter_id = ANY(v_affected_owlcms)
                UNION
                SELECT NULLIF(btrim(il.athlete_name), '') AS candidate_name
                FROM public.iwf_lifters il
                WHERE v_federation = 'iwf'
                  AND il.db_lifter_id = ANY(v_affected_iwf)
            ) candidates
            WHERE candidate_name IS NOT NULL
              AND lower(regexp_replace(candidate_name, '\s+', ' ', 'g')) <> v_canonical_norm;
        END IF;

        -- Synchronize canonical_display_name (and suppress_alternate_name) on connected alias edges
        IF cardinality(v_edge_ids) > 0 THEN
            UPDATE public.athlete_aliases aa
            SET canonical_display_name = v_canonical_name,
                suppress_alternate_name = CASE
                    WHEN v_suppress_original
                         AND (
                             (v_federation = 'owlcms' AND aa.owlcms_lifter_id IS NOT NULL AND aa.owlcms_lifter_id_2 IS NOT NULL)
                             OR (v_federation = 'iwf' AND aa.iwf_db_lifter_id IS NOT NULL AND aa.iwf_db_lifter_id_2 IS NOT NULL)
                         )
                    THEN true
                    ELSE aa.suppress_alternate_name
                END
            WHERE aa.id = ANY(v_edge_ids);

            GET DIAGNOSTICS v_aliases_updated = ROW_COUNT;
        END IF;

        -- Enqueue every affected entity across USAW, IWF, and OWLCMS for static shard recompilation
        FOREACH v_entity_id IN ARRAY v_affected_usaw LOOP
            INSERT INTO public.athlete_shard_queue (federation, entity_id, enqueued_at)
            VALUES ('usaw', v_entity_id, clock_timestamp())
            ON CONFLICT (federation, entity_id)
            DO UPDATE SET enqueued_at = clock_timestamp();
            v_shards_enqueued := v_shards_enqueued + 1;
        END LOOP;

        FOREACH v_entity_id IN ARRAY v_affected_iwf LOOP
            INSERT INTO public.athlete_shard_queue (federation, entity_id, enqueued_at)
            VALUES ('iwf', v_entity_id, clock_timestamp())
            ON CONFLICT (federation, entity_id)
            DO UPDATE SET enqueued_at = clock_timestamp();
            v_shards_enqueued := v_shards_enqueued + 1;
        END LOOP;

        FOREACH v_entity_id IN ARRAY v_affected_owlcms LOOP
            INSERT INTO public.athlete_shard_queue (federation, entity_id, enqueued_at)
            VALUES ('owlcms', v_entity_id, clock_timestamp())
            ON CONFLICT (federation, entity_id)
            DO UPDATE SET enqueued_at = clock_timestamp();
            v_shards_enqueued := v_shards_enqueued + 1;
        END LOOP;

        IF v_shards_enqueued > 0 THEN
            PERFORM pg_notify('athlete_shard_event', '');
        END IF;
    END IF;

    -- 7. Finalize admin_review_queue row with structured audit provenance
    UPDATE public.admin_review_queue
    SET status = 'RESOLVED',
        resolved_at = now(),
        resolved_by = v_actor_id::text,
        evidence = COALESCE(evidence, '{}'::jsonb) || jsonb_build_object(
            'name_typo_resolution', jsonb_build_object(
                'action', v_action,
                'federation', v_federation,
                'entity_id', v_review.primary_entity_id,
                'original_name', v_original_name,
                'canonical_display_name', v_canonical_name,
                'suppress_original_name', v_suppress_original,
                'suppressed_names', to_jsonb(v_suppressed_names),
                'aliases_updated', v_aliases_updated,
                'affected_entities', jsonb_build_object(
                    'usaw', to_jsonb(v_affected_usaw),
                    'iwf', to_jsonb(v_affected_iwf),
                    'owlcms', to_jsonb(v_affected_owlcms)
                ),
                'shards_enqueued', v_shards_enqueued,
                'reason', v_reason,
                'actor_id', v_actor_id,
                'resolved_at', now()
            )
        )
    WHERE id = v_review.id;

    -- 8. Atomically update linked issue ticket & append timeline event if applicable
    IF v_has_ticket THEN
        IF NOT EXISTS (
            SELECT 1
            FROM public.issue_ticket_items i
            WHERE i.ticket_id = v_ticket.id
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.admin_review_queue q
                  WHERE q.category IN ('alias_decouple_review', 'usaw_transitive_collision', 'data_hygiene_typo')
                    AND q.status = 'RESOLVED'
                    AND q.evidence->>'issue_ticket_item_id' = i.id::text
                    AND q.evidence->>'issue_ticket_id' = v_ticket.id::text
              )
        ) THEN
            v_ticket_status := CASE WHEN EXISTS (
                SELECT 1
                FROM public.admin_review_queue q
                WHERE q.category IN ('alias_decouple_review', 'usaw_transitive_collision', 'data_hygiene_typo')
                  AND q.evidence->>'issue_ticket_id' = v_ticket.id::text
                  AND (
                      q.evidence->'alias_resolution'->>'action' IN ('APPROVE_SEPARATION', 'separate')
                      OR q.evidence->'name_typo_resolution'->>'action' = 'APPROVE_CORRECTION'
                  )
            ) THEN 'resolved' ELSE 'verified_no_change' END;
        ELSE
            v_ticket_status := 'under_review';
        END IF;

        v_public_note := CASE v_ticket_status
            WHEN 'resolved' THEN 'The athlete display name correction has been applied and affected athlete profiles have been queued for rebuild.'
            WHEN 'verified_no_change' THEN 'The reported athlete name was reviewed and verified as accurate with no changes needed.'
            ELSE 'A name spelling review was completed; other reported items on this ticket remain under review.'
        END;

        UPDATE public.issue_tickets
        SET status = v_ticket_status,
            resolved_at = CASE WHEN v_ticket_status IN ('resolved', 'verified_no_change') THEN now() ELSE NULL END,
            resolved_by_user_id = CASE WHEN v_ticket_status IN ('resolved', 'verified_no_change') THEN v_actor_id ELSE NULL END,
            public_resolution_note = CASE
                WHEN v_ticket_status IN ('resolved', 'verified_no_change') THEN v_public_note
                ELSE public_resolution_note
            END
        WHERE id = v_ticket.id;

        IF v_ticket.status <> v_ticket_status THEN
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
                v_ticket_status,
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
        'federation', v_federation,
        'entity_id', v_review.primary_entity_id,
        'original_name', v_original_name,
        'canonical_display_name', v_canonical_name,
        'suppress_original_name', v_suppress_original,
        'suppressed_names', to_jsonb(v_suppressed_names),
        'aliases_updated', v_aliases_updated,
        'affected_entities', jsonb_build_object(
            'usaw', to_jsonb(v_affected_usaw),
            'iwf', to_jsonb(v_affected_iwf),
            'owlcms', to_jsonb(v_affected_owlcms)
        ),
        'shards_enqueued', v_shards_enqueued,
        'ticket_status', v_ticket_status
    );
END;
$function$;

-- ------------------------------------------------------------------------------
-- 4. Function Permissions
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.alias_review_snapshot(BIGINT[], BIGINT[], BIGINT[]) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.resolve_name_typo_review(TEXT, TEXT, TEXT, BOOLEAN, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_name_typo_review(TEXT, TEXT, TEXT, BOOLEAN, TEXT, UUID) TO authenticated, service_role;

COMMIT;
