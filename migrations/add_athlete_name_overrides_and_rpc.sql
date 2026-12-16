-- ==============================================================================
-- Migration: Authoritative Athlete Name Overrides Table, Upsert RPC, and
--            Updated resolve_name_typo_review() for Standalone/Clustered Shards
-- Description:
--   Owner-run migration. Apply after
--   migrations/add_canonical_display_name_and_non_usaw_name_typo_rpc.sql.
--   1. Creates public.athlete_name_overrides for usaw_lifters, iwf_lifters,
--      and owlcms_lifters storing canonical_display_name, suppressed_names,
--      and manual_former_names (with optional start_year / end_year and kind).
--   2. Adds transactional admin RPC public.upsert_athlete_name_overrides()
--      that validates inputs, persists overrides, synchronizes connected
--      public.athlete_aliases edges, logs optional review/ticket audit trails,
--      and enqueues all affected shards via athlete_shard_queue + pg_notify.
--   3. Updates public.resolve_name_typo_review() so APPROVE_CORRECTION with
--      suppress_original_name = true also captures distinct lifter_name values
--      from iwf_meet_results / owlcms_meet_results and persists the result into
--      public.athlete_name_overrides.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Authoritative Table: public.athlete_name_overrides
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.athlete_name_overrides (
    entity_type TEXT NOT NULL
        CHECK (entity_type IN ('usaw_lifters', 'iwf_lifters', 'owlcms_lifters')),
    entity_id BIGINT NOT NULL,
    canonical_display_name TEXT NULL
        CHECK (canonical_display_name IS NULL OR btrim(canonical_display_name) <> ''),
    suppressed_names TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    manual_former_names JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(manual_former_names) = 'array'),
    reason TEXT NULL,
    updated_by UUID NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_athlete_name_overrides_updated_at
    ON public.athlete_name_overrides (updated_at DESC);

ALTER TABLE public.athlete_name_overrides ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS athlete_name_overrides_admin_read ON public.athlete_name_overrides;
CREATE POLICY athlete_name_overrides_admin_read
    ON public.athlete_name_overrides
    FOR SELECT
    TO authenticated
    USING (COALESCE(public.is_admin(auth.uid()), false));

GRANT SELECT ON public.athlete_name_overrides TO authenticated;
GRANT ALL ON public.athlete_name_overrides TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Transactional Admin RPC: public.upsert_athlete_name_overrides
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.upsert_athlete_name_overrides(
    TEXT, BIGINT, TEXT, TEXT[], JSONB, TEXT, UUID, TEXT, UUID
);

CREATE OR REPLACE FUNCTION public.upsert_athlete_name_overrides(
    p_entity_type TEXT,
    p_entity_id BIGINT,
    p_canonical_display_name TEXT DEFAULT NULL,
    p_suppressed_names TEXT[] DEFAULT NULL,
    p_manual_former_names JSONB DEFAULT NULL,
    p_reason TEXT DEFAULT NULL,
    p_actor_id UUID DEFAULT NULL,
    p_review_id TEXT DEFAULT NULL,
    p_ticket_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_actor_id UUID;
    v_entity_type TEXT;
    v_federation TEXT;
    v_reason TEXT;
    v_canonical_name TEXT;
    v_canonical_norm TEXT;
    v_existing public.athlete_name_overrides%ROWTYPE;
    v_has_existing BOOLEAN := false;
    v_final_suppressed TEXT[] := ARRAY[]::TEXT[];
    v_final_manual JSONB := '[]'::jsonb;
    v_item JSONB;
    v_item_name TEXT;
    v_item_kind TEXT;
    v_item_start INT;
    v_item_end INT;
    v_edge_ids UUID[] := ARRAY[]::UUID[];
    v_affected_usaw BIGINT[] := ARRAY[]::BIGINT[];
    v_affected_iwf BIGINT[] := ARRAY[]::BIGINT[];
    v_affected_owlcms BIGINT[] := ARRAY[]::BIGINT[];
    v_aliases_updated INTEGER := 0;
    v_shards_enqueued INTEGER := 0;
    v_entity_id BIGINT;
    v_target_exists BOOLEAN := false;
BEGIN
    -- 1. Administrator authentication check
    v_actor_id := COALESCE(p_actor_id, auth.uid());
    IF v_actor_id IS NULL
       OR NOT COALESCE(public.is_admin(v_actor_id), false)
       OR (auth.role() IS DISTINCT FROM 'service_role' AND auth.uid() IS DISTINCT FROM v_actor_id) THEN
        RAISE EXCEPTION 'Administrator authentication required'
            USING ERRCODE = '42501';
    END IF;

    -- 2. Validate entity type, entity id, and reason
    v_entity_type := lower(btrim(COALESCE(p_entity_type, '')));
    IF v_entity_type NOT IN ('usaw_lifters', 'iwf_lifters', 'owlcms_lifters')
       OR p_entity_id IS NULL THEN
        RAISE EXCEPTION 'Invalid entity_type (%) or entity_id', p_entity_type
            USING ERRCODE = '22023';
    END IF;

    v_reason := NULLIF(btrim(COALESCE(p_reason, '')), '');
    IF v_reason IS NULL THEN
        RAISE EXCEPTION 'A non-empty audit reason is required'
            USING ERRCODE = '22023';
    END IF;

    v_federation := CASE v_entity_type
        WHEN 'usaw_lifters' THEN 'usaw'
        WHEN 'iwf_lifters' THEN 'iwf'
        WHEN 'owlcms_lifters' THEN 'owlcms'
    END;

    -- 3. Verify and lock target athlete row
    IF v_entity_type = 'usaw_lifters' THEN
        SELECT true INTO v_target_exists
        FROM public.usaw_lifters
        WHERE lifter_id = p_entity_id
        FOR SHARE;
    ELSIF v_entity_type = 'iwf_lifters' THEN
        SELECT true INTO v_target_exists
        FROM public.iwf_lifters
        WHERE db_lifter_id = p_entity_id
        FOR SHARE;
    ELSE
        SELECT true INTO v_target_exists
        FROM public.owlcms_lifters
        WHERE lifter_id = p_entity_id
        FOR SHARE;
    END IF;

    IF NOT COALESCE(v_target_exists, false) THEN
        RAISE EXCEPTION 'Target % athlete % not found', v_entity_type, p_entity_id
            USING ERRCODE = 'P0002';
    END IF;

    -- 4. Lock existing override row if present
    SELECT * INTO v_existing
    FROM public.athlete_name_overrides
    WHERE entity_type = v_entity_type
      AND entity_id = p_entity_id
    FOR UPDATE;
    v_has_existing := FOUND;

    v_canonical_name := NULLIF(btrim(COALESCE(p_canonical_display_name, '')), '');
    v_canonical_norm := CASE
        WHEN v_canonical_name IS NOT NULL THEN lower(regexp_replace(v_canonical_name, '\s+', ' ', 'g'))
        ELSE NULL
    END;

    -- 5. Normalize and deduplicate suppressed_names (NULL preserves existing; ARRAY[] clears)
    IF p_suppressed_names IS NULL THEN
        v_final_suppressed := CASE WHEN v_has_existing THEN v_existing.suppressed_names ELSE ARRAY[]::TEXT[] END;
    ELSE
        SELECT COALESCE(array_agg(DISTINCT trimmed ORDER BY trimmed), ARRAY[]::TEXT[])
          INTO v_final_suppressed
        FROM (
            SELECT NULLIF(btrim(raw_name), '') AS trimmed
            FROM unnest(p_suppressed_names) AS raw_name
        ) s
        WHERE trimmed IS NOT NULL
          AND (
              v_canonical_norm IS NULL
              OR lower(regexp_replace(trimmed, '\s+', ' ', 'g')) <> v_canonical_norm
          );
    END IF;

    -- 6. Validate and normalize manual_former_names (NULL preserves existing; '[]' clears)
    IF p_manual_former_names IS NULL THEN
        v_final_manual := CASE WHEN v_has_existing THEN v_existing.manual_former_names ELSE '[]'::jsonb END;
    ELSE
        IF jsonb_typeof(p_manual_former_names) <> 'array' THEN
            RAISE EXCEPTION 'p_manual_former_names must be a JSON array'
                USING ERRCODE = '22023';
        END IF;

        v_final_manual := '[]'::jsonb;
        FOR v_item IN SELECT value FROM jsonb_array_elements(p_manual_former_names) LOOP
            IF jsonb_typeof(v_item) <> 'object' THEN
                RAISE EXCEPTION 'Each manual_former_names entry must be a JSON object'
                    USING ERRCODE = '22023';
            END IF;

            v_item_name := NULLIF(btrim(COALESCE(v_item->>'name', '')), '');
            IF v_item_name IS NULL THEN
                RAISE EXCEPTION 'Each manual_former_names entry requires a non-empty name'
                    USING ERRCODE = '22023';
            END IF;

            v_item_kind := lower(btrim(COALESCE(v_item->>'kind', 'former')));
            IF v_item_kind NOT IN ('former', 'federation_name') THEN
                RAISE EXCEPTION 'Invalid manual_former_names kind: %', v_item_kind
                    USING ERRCODE = '22023';
            END IF;

            v_item_start := CASE
                WHEN v_item->'start_year' IS NULL OR jsonb_typeof(v_item->'start_year') = 'null' THEN NULL
                ELSE (v_item->>'start_year')::INT
            END;
            v_item_end := CASE
                WHEN v_item->'end_year' IS NULL OR jsonb_typeof(v_item->'end_year') = 'null' THEN NULL
                ELSE (v_item->>'end_year')::INT
            END;

            IF v_item_start IS NOT NULL AND v_item_end IS NOT NULL AND v_item_start > v_item_end THEN
                RAISE EXCEPTION 'manual_former_names start_year (%) cannot exceed end_year (%)', v_item_start, v_item_end
                    USING ERRCODE = '22023';
            END IF;

            v_final_manual := v_final_manual || jsonb_build_array(jsonb_build_object(
                'name', v_item_name,
                'start_year', v_item_start,
                'end_year', v_item_end,
                'kind', v_item_kind
            ));
        END LOOP;
    END IF;

    -- 7. Upsert into public.athlete_name_overrides
    INSERT INTO public.athlete_name_overrides (
        entity_type,
        entity_id,
        canonical_display_name,
        suppressed_names,
        manual_former_names,
        reason,
        updated_by,
        created_at,
        updated_at
    ) VALUES (
        v_entity_type,
        p_entity_id,
        v_canonical_name,
        v_final_suppressed,
        v_final_manual,
        v_reason,
        v_actor_id,
        now(),
        now()
    )
    ON CONFLICT (entity_type, entity_id)
    DO UPDATE SET
        canonical_display_name = EXCLUDED.canonical_display_name,
        suppressed_names = EXCLUDED.suppressed_names,
        manual_former_names = EXCLUDED.manual_former_names,
        reason = EXCLUDED.reason,
        updated_by = EXCLUDED.updated_by,
        updated_at = now();

    -- 8. Traverse connected component in public.athlete_aliases (if any)
    WITH RECURSIVE connected(id) AS (
        SELECT a.id
        FROM public.athlete_aliases a
        WHERE (v_federation = 'usaw' AND a.usaw_lifter_id = p_entity_id)
           OR (v_federation = 'iwf' AND (a.iwf_db_lifter_id = p_entity_id OR a.iwf_db_lifter_id_2 = p_entity_id))
           OR (v_federation = 'owlcms' AND (a.owlcms_lifter_id = p_entity_id OR a.owlcms_lifter_id_2 = p_entity_id))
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

        IF v_canonical_name IS NOT NULL THEN
            UPDATE public.athlete_aliases aa
            SET canonical_display_name = v_canonical_name
            WHERE aa.id = ANY(v_edge_ids);
            GET DIAGNOSTICS v_aliases_updated = ROW_COUNT;
        END IF;
    END IF;

    -- Ensure target athlete is always in the affected set (covers standalone profiles)
    IF v_federation = 'usaw' AND NOT (p_entity_id = ANY(v_affected_usaw)) THEN
        v_affected_usaw := array_append(v_affected_usaw, p_entity_id);
    ELSIF v_federation = 'iwf' AND NOT (p_entity_id = ANY(v_affected_iwf)) THEN
        v_affected_iwf := array_append(v_affected_iwf, p_entity_id);
    ELSIF v_federation = 'owlcms' AND NOT (p_entity_id = ANY(v_affected_owlcms)) THEN
        v_affected_owlcms := array_append(v_affected_owlcms, p_entity_id);
    END IF;

    -- 9. Optional audit logging to linked admin_review_queue / issue_ticket_events
    IF NULLIF(btrim(COALESCE(p_review_id, '')), '') IS NOT NULL THEN
        UPDATE public.admin_review_queue
        SET evidence = COALESCE(evidence, '{}'::jsonb) || jsonb_build_object(
            'name_override_update', jsonb_build_object(
                'entity_type', v_entity_type,
                'entity_id', p_entity_id,
                'canonical_display_name', v_canonical_name,
                'suppressed_names', to_jsonb(v_final_suppressed),
                'manual_former_names', v_final_manual,
                'reason', v_reason,
                'actor_id', v_actor_id,
                'updated_at', now()
            )
        )
        WHERE id::text = btrim(p_review_id);
    END IF;

    IF p_ticket_id IS NOT NULL THEN
        INSERT INTO public.issue_ticket_events (
            ticket_id,
            event_type,
            public_message,
            is_public,
            actor_user_id,
            actor_role
        ) VALUES (
            p_ticket_id,
            'name_override_updated',
            v_reason,
            false,
            v_actor_id,
            'admin'
        );
    END IF;

    -- 10. Enqueue all affected shards and notify daemon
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

    RETURN jsonb_build_object(
        'success', true,
        'entity_type', v_entity_type,
        'entity_id', p_entity_id,
        'canonical_display_name', v_canonical_name,
        'suppressed_names', to_jsonb(v_final_suppressed),
        'manual_former_names', v_final_manual,
        'aliases_updated', v_aliases_updated,
        'affected_entities', jsonb_build_object(
            'usaw', to_jsonb(v_affected_usaw),
            'iwf', to_jsonb(v_affected_iwf),
            'owlcms', to_jsonb(v_affected_owlcms)
        ),
        'shards_enqueued', v_shards_enqueued
    );
END;
$function$;

-- ------------------------------------------------------------------------------
-- 3. Update public.resolve_name_typo_review() to include meet_results names
--    and persist into public.athlete_name_overrides
-- ------------------------------------------------------------------------------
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

        IF v_federation = 'owlcms' AND NOT (v_review.primary_entity_id = ANY(v_affected_owlcms)) THEN
            v_affected_owlcms := array_append(v_affected_owlcms, v_review.primary_entity_id);
        ELSIF v_federation = 'iwf' AND NOT (v_review.primary_entity_id = ANY(v_affected_iwf)) THEN
            v_affected_iwf := array_append(v_affected_iwf, v_review.primary_entity_id);
        END IF;

        -- Build deduplicated list of suppressed non-canonical spellings including meet_results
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
                SELECT NULLIF(btrim(omr.lifter_name), '') AS candidate_name
                FROM public.owlcms_meet_results omr
                WHERE v_federation = 'owlcms'
                  AND omr.lifter_id = ANY(v_affected_owlcms)
                UNION
                SELECT NULLIF(btrim(il.athlete_name), '') AS candidate_name
                FROM public.iwf_lifters il
                WHERE v_federation = 'iwf'
                  AND il.db_lifter_id = ANY(v_affected_iwf)
                UNION
                SELECT NULLIF(btrim(imr.lifter_name), '') AS candidate_name
                FROM public.iwf_meet_results imr
                WHERE v_federation = 'iwf'
                  AND imr.db_lifter_id = ANY(v_affected_iwf)
            ) candidates
            WHERE candidate_name IS NOT NULL
              AND lower(regexp_replace(candidate_name, '\s+', ' ', 'g')) <> v_canonical_norm;
        END IF;

        -- Persist authoritative override row (merges suppressed_names with any existing override)
        INSERT INTO public.athlete_name_overrides (
            entity_type,
            entity_id,
            canonical_display_name,
            suppressed_names,
            reason,
            updated_by,
            created_at,
            updated_at
        ) VALUES (
            v_review.primary_entity_type,
            v_review.primary_entity_id,
            v_canonical_name,
            v_suppressed_names,
            v_reason,
            v_actor_id,
            now(),
            now()
        )
        ON CONFLICT (entity_type, entity_id)
        DO UPDATE SET
            canonical_display_name = EXCLUDED.canonical_display_name,
            suppressed_names = (
                SELECT COALESCE(array_agg(DISTINCT s ORDER BY s), ARRAY[]::TEXT[])
                FROM unnest(
                    COALESCE(public.athlete_name_overrides.suppressed_names, ARRAY[]::TEXT[])
                    || COALESCE(EXCLUDED.suppressed_names, ARRAY[]::TEXT[])
                ) AS s
                WHERE NULLIF(btrim(s), '') IS NOT NULL
                  AND lower(regexp_replace(btrim(s), '\s+', ' ', 'g')) <> v_canonical_norm
            ),
            reason = EXCLUDED.reason,
            updated_by = EXCLUDED.updated_by,
            updated_at = now();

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
REVOKE ALL ON FUNCTION public.upsert_athlete_name_overrides(
    TEXT, BIGINT, TEXT, TEXT[], JSONB, TEXT, UUID, TEXT, UUID
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_athlete_name_overrides(
    TEXT, BIGINT, TEXT, TEXT[], JSONB, TEXT, UUID, TEXT, UUID
) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.resolve_name_typo_review(
    TEXT, TEXT, TEXT, BOOLEAN, TEXT, UUID
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_name_typo_review(
    TEXT, TEXT, TEXT, BOOLEAN, TEXT, UUID
) TO authenticated, service_role;

COMMIT;
