-- ==============================================================================
-- Migration: External-Profile Issue Reporting, Transactional Alias-Review
--            Resolver, Rejected-Alias Guard, and Shared-Membership Alerts
-- Description:
--   Owner-run migration. Apply after the issue-ticketing, alias-guard,
--   evaluation, shard-queue, and RESOLVED review-status migrations.
--   1. Adds 'external_profile_link' to public.issue_ticket_items.
--   2. Extends public.admin_review_queue categories for alias_decouple_review,
--      usaw_transitive_collision, shared_membership_number, and
--      conflicting_shard_write, and allows NULL primary_entity_id for
--      unresolved alias_decouple_review reports.
--   3. Creates public.rejected_athlete_aliases and a non-blocking guard that
--      prevents automatic re-linking of rejected pairs while allowing explicit
--      administrator manual_override = true to un-reject.
--   4. Updates guard_usaw_transitive_alias_collision() to include
--      proposing_linker and algorithm_version in staged evidence.
--   5. Stages reported combined-athlete issues (across external_profile_link,
--      athlete_profile, athlete_name, and athlete_metadata) into
--      public.admin_review_queue with a full connected-graph snapshot.
--   6. Updates public.decouple_athlete_alias() and adds the transactional
--      public.resolve_alias_review() RPC supporting APPROVE_SEPARATION and
--      VERIFY_NO_CHANGE.
--   7. Adds a non-blocking trigger on public.usaw_lifters to stage deduplicated
--      PENDING shared_membership_number alerts in public.admin_review_queue.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Issue Reporting Constraint Update (external_profile_link)
-- ------------------------------------------------------------------------------
ALTER TABLE public.issue_ticket_items
    DROP CONSTRAINT IF EXISTS issue_ticket_items_target_entity_type_check;

ALTER TABLE public.issue_ticket_items
    ADD CONSTRAINT issue_ticket_items_target_entity_type_check
    CHECK (target_entity_type IN (
        'athlete_profile',
        'athlete_name',
        'athlete_metadata',
        'meet_metadata',
        'competition_result',
        'missing_result',
        'external_profile_link'
    ));

-- ------------------------------------------------------------------------------
-- 2. Extend public.admin_review_queue Category & Primary-Entity Constraints
-- ------------------------------------------------------------------------------
DO $migration$
DECLARE
    c RECORD;
BEGIN
    FOR c IN
        SELECT con.conname, con.convalidated, con.conkey,
               pg_get_expr(con.conbin, con.conrelid) AS expression
        FROM pg_constraint con
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
        WHERE con.conrelid = 'public.admin_review_queue'::regclass
          AND con.contype = 'c'
          AND a.attname = 'category'
    LOOP
        IF cardinality(c.conkey) <> 1 THEN
            RAISE EXCEPTION 'Cannot safely extend multi-column review constraint %', c.conname;
        END IF;
        EXECUTE format('ALTER TABLE public.admin_review_queue DROP CONSTRAINT %I', c.conname);
        EXECUTE format(
            'ALTER TABLE public.admin_review_queue ADD CONSTRAINT %I CHECK ((%s) OR category IN (%L, %L, %L, %L)) %s',
            c.conname,
            c.expression,
            'alias_decouple_review',
            'usaw_transitive_collision',
            'shared_membership_number',
            'conflicting_shard_write',
            CASE WHEN c.convalidated THEN '' ELSE 'NOT VALID' END
        );
    END LOOP;
END;
$migration$;

ALTER TABLE public.admin_review_queue
    ALTER COLUMN primary_entity_id DROP NOT NULL;

ALTER TABLE public.admin_review_queue
    DROP CONSTRAINT IF EXISTS admin_review_queue_primary_entity_required_check;

ALTER TABLE public.admin_review_queue
    ADD CONSTRAINT admin_review_queue_primary_entity_required_check
    CHECK (primary_entity_id IS NOT NULL OR category = 'alias_decouple_review');

-- ------------------------------------------------------------------------------
-- 3. Pair-Specific Rejected Alias Ledger
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.rejected_athlete_aliases (
    federation_a TEXT NOT NULL CHECK (federation_a IN ('usaw', 'iwf', 'owlcms')),
    entity_id_a BIGINT NOT NULL,
    federation_b TEXT NOT NULL CHECK (federation_b IN ('usaw', 'iwf', 'owlcms')),
    entity_id_b BIGINT NOT NULL,
    review_id TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
    rejected_by UUID NOT NULL REFERENCES auth.users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (federation_a, entity_id_a, federation_b, entity_id_b),
    CHECK ((federation_a, entity_id_a) < (federation_b, entity_id_b))
);

ALTER TABLE public.rejected_athlete_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rejected_athlete_aliases FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.rejected_athlete_aliases TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Graph Node & Snapshot Helpers
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.alias_review_nodes(p_alias public.athlete_aliases)
RETURNS TABLE (federation TEXT, entity_id BIGINT)
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $function$
    SELECT n.federation, n.entity_id
    FROM (VALUES
        ('usaw'::text, p_alias.usaw_lifter_id),
        ('iwf'::text, p_alias.iwf_db_lifter_id),
        ('iwf'::text, p_alias.iwf_db_lifter_id_2),
        ('owlcms'::text, p_alias.owlcms_lifter_id),
        ('owlcms'::text, p_alias.owlcms_lifter_id_2)
    ) AS n(federation, entity_id)
    WHERE n.entity_id IS NOT NULL
    ORDER BY n.federation, n.entity_id;
$function$;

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
    profiles_json AS (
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
        'usaw_profiles', (SELECT val FROM profiles_json),
        'alias_edges', (SELECT val FROM edges_json),
        'candidate_alias_id', (SELECT candidate_alias_id FROM candidate_pick)
    );
$function$;

-- ------------------------------------------------------------------------------
-- 5. Simplified Rejected-Alias Guard Trigger (No Isolation Restriction)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_rejected_athlete_alias()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    a RECORD;
    b RECORD;
BEGIN
    SELECT * INTO a FROM public.alias_review_nodes(NEW) LIMIT 1;
    SELECT * INTO b FROM public.alias_review_nodes(NEW) OFFSET 1 LIMIT 1;
    IF a.entity_id IS NULL OR b.entity_id IS NULL THEN
        RETURN NEW;
    END IF;

    -- Explicit administrator manual_override = true clears any prior rejection block
    IF COALESCE(NEW.manual_override, false) = true THEN
        DELETE FROM public.rejected_athlete_aliases r
        WHERE (r.federation_a, r.entity_id_a, r.federation_b, r.entity_id_b) =
              (a.federation, a.entity_id, b.federation, b.entity_id);
        RETURN NEW;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.rejected_athlete_aliases r
        WHERE (r.federation_a, r.entity_id_a, r.federation_b, r.entity_id_b) =
              (a.federation, a.entity_id, b.federation, b.entity_id)
    ) THEN
        RAISE EXCEPTION 'This athlete alias was rejected by an administrator'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_guard_rejected_athlete_alias
    ON public.athlete_aliases;

CREATE TRIGGER trigger_guard_rejected_athlete_alias
    BEFORE INSERT OR UPDATE ON public.athlete_aliases
    FOR EACH ROW
    EXECUTE FUNCTION public.guard_rejected_athlete_alias();

-- ------------------------------------------------------------------------------
-- 6. Enhanced USAW Transitive Join Guard (Adds proposing_linker & algorithm_version)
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
    v_bridge_fed TEXT;
    v_bridge_id BIGINT;
    v_incoming_name TEXT;
    v_existing_name TEXT;
    v_ticket_exists BOOLEAN;
    v_algorithm_version TEXT;
    v_proposing_linker TEXT;
BEGIN
    IF COALESCE(NEW.manual_override, false) = true THEN
        RETURN NEW;
    END IF;

    IF NEW.usaw_lifter_id IS NULL THEN
        RETURN NEW;
    END IF;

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
            v_bridge_fed := 'iwf';
            v_bridge_id := NEW.iwf_db_lifter_id;
        END IF;
    END IF;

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
            v_bridge_fed := 'owlcms';
            v_bridge_id := NEW.owlcms_lifter_id;
        END IF;
    END IF;

    IF v_existing_usaw_id IS NULL THEN
        RETURN NEW;
    END IF;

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

        SELECT e.algorithm_version
          INTO v_algorithm_version
        FROM public.athlete_linking_evaluations e
        JOIN public.federation_registry sf ON sf.id = e.source_federation_id
        JOIN public.federation_registry tf ON tf.id = e.target_federation_id
        WHERE (
            (lower(sf.short_code) = 'usaw' AND e.source_athlete_id = NEW.usaw_lifter_id
             AND lower(tf.short_code) = v_bridge_fed AND (e.target_athlete_id = v_bridge_id OR e.target_athlete_id IS NULL))
            OR
            (lower(sf.short_code) = v_bridge_fed AND e.source_athlete_id = v_bridge_id
             AND lower(tf.short_code) = 'usaw' AND (e.target_athlete_id = NEW.usaw_lifter_id OR e.target_athlete_id IS NULL))
        )
        ORDER BY e.updated_at DESC
        LIMIT 1;

        v_proposing_linker := CASE
            WHEN v_algorithm_version IS NOT NULL THEN 'run-athlete-linking-evaluator'
            ELSE 'athlete_aliases_trigger'
        END;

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
                'proposing_linker', v_proposing_linker,
                'algorithm_version', v_algorithm_version,
                'detected_at', NOW()
            )
        );
    END IF;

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
-- 7. Snapshot Trigger on public.admin_review_queue
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.snapshot_alias_review()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_snap JSONB;
BEGIN
    IF NEW.category IN ('alias_decouple_review', 'usaw_transitive_collision') THEN
        v_snap := public.alias_review_snapshot(
            array_remove(ARRAY[NEW.primary_entity_id, NEW.candidate_entity_id]::BIGINT[], NULL),
            ARRAY[]::BIGINT[],
            ARRAY[]::BIGINT[]
        );
        IF COALESCE(NEW.evidence, '{}'::jsonb)->>'candidate_alias_id' IS NOT NULL THEN
            v_snap := v_snap - 'candidate_alias_id';
        END IF;
        NEW.evidence := COALESCE(NEW.evidence, '{}'::jsonb) || v_snap;
    END IF;
    RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_snapshot_alias_review
    ON public.admin_review_queue;

CREATE TRIGGER trigger_snapshot_alias_review
    BEFORE INSERT ON public.admin_review_queue
    FOR EACH ROW
    EXECUTE FUNCTION public.snapshot_alias_review();

-- ------------------------------------------------------------------------------
-- 8. Stage Combined-Athlete Issue Reports into public.admin_review_queue
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.stage_reported_alias_review()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_lifter_id BIGINT;
    v_raw_lifter TEXT;
    v_raw_internal TEXT;
    v_raw_membership TEXT;
    v_route_match TEXT[];
BEGIN
    IF NEW.target_data_source <> 'usaw'
       OR NEW.issue_category <> 'combined_same_name_athletes'
       OR NEW.target_entity_type NOT IN (
           'external_profile_link',
           'athlete_profile',
           'athlete_name',
           'athlete_metadata'
       ) THEN
        RETURN NEW;
    END IF;

    -- 1. Exact numeric lifter_id from target_snapshot
    v_raw_lifter := NULLIF(btrim(NEW.target_snapshot->>'lifter_id'), '');
    IF v_raw_lifter IS NOT NULL AND v_raw_lifter ~ '^\d+$' THEN
        SELECT l.lifter_id INTO v_lifter_id
        FROM public.usaw_lifters l
        WHERE l.lifter_id = v_raw_lifter::BIGINT;
    END IF;

    -- 2. Unique Sport80 internal_id match across internal_id..internal_id_8
    IF v_lifter_id IS NULL THEN
        v_raw_internal := COALESCE(
            NULLIF(btrim(NEW.target_snapshot->>'internal_id'), ''),
            CASE
                WHEN NEW.target_entity_type = 'external_profile_link' THEN NULLIF(btrim(NEW.target_entity_id), '')
                ELSE NULL
            END
        );
        IF v_raw_internal IS NOT NULL THEN
            SELECT min(l.lifter_id) INTO v_lifter_id
            FROM public.usaw_lifters l
            WHERE v_raw_internal = ANY(ARRAY[
                l.internal_id::text, l.internal_id_2::text, l.internal_id_3::text,
                l.internal_id_4::text, l.internal_id_5::text, l.internal_id_6::text,
                l.internal_id_7::text, l.internal_id_8::text
            ])
            HAVING count(*) = 1;
        END IF;
    END IF;

    -- 3. Explicit u-<lifter_id> route identifier in target_entity_id
    IF v_lifter_id IS NULL AND NEW.target_entity_id IS NOT NULL THEN
        v_route_match := regexp_match(btrim(NEW.target_entity_id), '^u-(\d+)$');
        IF v_route_match IS NOT NULL THEN
            SELECT l.lifter_id INTO v_lifter_id
            FROM public.usaw_lifters l
            WHERE l.lifter_id = v_route_match[1]::BIGINT;
        END IF;
    END IF;

    -- 4. Unique membership_number match (never guess on shared membership_number)
    IF v_lifter_id IS NULL THEN
        v_raw_membership := COALESCE(
            NULLIF(btrim(NEW.target_snapshot->>'membership_number'), ''),
            CASE
                WHEN NEW.target_entity_type <> 'external_profile_link' THEN NULLIF(btrim(NEW.target_entity_id), '')
                ELSE NULL
            END
        );
        IF v_raw_membership IS NOT NULL THEN
            SELECT min(l.lifter_id) INTO v_lifter_id
            FROM public.usaw_lifters l
            WHERE l.membership_number::text = v_raw_membership
            HAVING count(*) = 1;
        END IF;
    END IF;

    IF v_lifter_id IS NULL THEN
        RAISE WARNING 'Alias report item % has no uniquely identifiable USA Weightlifting lifter', NEW.id;
    END IF;

    INSERT INTO public.admin_review_queue (
        category,
        title,
        status,
        primary_entity_type,
        primary_entity_id,
        evidence
    ) VALUES (
        'alias_decouple_review',
        'Reported combined athlete profile',
        'PENDING',
        'usaw_lifters',
        v_lifter_id,
        jsonb_build_object(
            'issue_ticket_id', NEW.ticket_id,
            'issue_ticket_item_id', NEW.id,
            'target_entity_type', NEW.target_entity_type,
            'item_notes', NEW.item_notes,
            'target_snapshot', NEW.target_snapshot,
            'related_entities', NEW.related_entities,
            'identity_unresolved', v_lifter_id IS NULL
        )
    );

    RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_stage_reported_alias_review
    ON public.issue_ticket_items;

CREATE TRIGGER trigger_stage_reported_alias_review
    AFTER INSERT ON public.issue_ticket_items
    FOR EACH ROW
    EXECUTE FUNCTION public.stage_reported_alias_review();

-- ------------------------------------------------------------------------------
-- 9. Updated One-Click Decouple RPC: public.decouple_athlete_alias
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
    v_alias public.athlete_aliases%ROWTYPE;
    a RECORD;
    b RECORD;
    v_snapshot JSONB;
    v_edge JSONB;
    v_profile JSONB;
    v_node RECORD;
    v_blacklisted INTEGER := 0;
    v_usaw_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_iwf_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_owlcms_ids BIGINT[] := ARRAY[]::BIGINT[];
    v_enqueued_count INTEGER := 0;
BEGIN
    IF auth.uid() IS NOT NULL
       AND auth.role() IS DISTINCT FROM 'service_role'
       AND NOT COALESCE(public.is_admin(auth.uid()), false) THEN
        RAISE EXCEPTION 'Forbidden: admin privileges required'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_alias
    FROM public.athlete_aliases
    WHERE id = p_alias_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Alias % not found', p_alias_id
            USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO a FROM public.alias_review_nodes(v_alias) LIMIT 1;
    SELECT * INTO b FROM public.alias_review_nodes(v_alias) OFFSET 1 LIMIT 1;
    IF a.entity_id IS NULL OR b.entity_id IS NULL OR (a.federation, a.entity_id) = (b.federation, b.entity_id) THEN
        RAISE EXCEPTION 'Alias % does not contain two distinct endpoints', p_alias_id
            USING ERRCODE = '23514';
    END IF;

    v_snapshot := public.alias_review_snapshot(
        array_remove(ARRAY[v_alias.usaw_lifter_id], NULL),
        array_remove(ARRAY[v_alias.iwf_db_lifter_id, v_alias.iwf_db_lifter_id_2], NULL),
        array_remove(ARRAY[v_alias.owlcms_lifter_id, v_alias.owlcms_lifter_id_2], NULL)
    );

    DELETE FROM public.athlete_aliases WHERE id = p_alias_id;

    UPDATE public.athlete_linking_evaluations e
    SET is_blacklisted = true,
        status = CASE WHEN e.target_athlete_id = target.entity_id THEN 'VETTED_ISOLATED' ELSE e.status END,
        reviewer_notes = concat_ws(E'\n', NULLIF(e.reviewer_notes, ''), p_reason),
        evidence_breakdown = jsonb_set(
            CASE WHEN jsonb_typeof(e.evidence_breakdown) = 'object' THEN e.evidence_breakdown ELSE '{}'::jsonb END,
            '{rejected_candidate_ids}',
            CASE WHEN jsonb_typeof(e.evidence_breakdown->'rejected_candidate_ids') = 'array'
                 THEN e.evidence_breakdown->'rejected_candidate_ids' ELSE '[]'::jsonb END || to_jsonb(target.entity_id),
            true
        ),
        updated_at = now()
    FROM public.federation_registry sf,
         public.federation_registry tf,
         (VALUES
             (a.federation, a.entity_id, b.federation, b.entity_id),
             (b.federation, b.entity_id, a.federation, a.entity_id)
         ) AS target(source_federation, source_id, target_federation, entity_id)
    WHERE sf.id = e.source_federation_id
      AND tf.id = e.target_federation_id
      AND lower(sf.short_code) = target.source_federation
      AND lower(tf.short_code) = target.target_federation
      AND e.source_athlete_id = target.source_id;
    GET DIAGNOSTICS v_blacklisted = ROW_COUNT;

    -- Enqueue all affected USAW profiles
    FOR v_profile IN SELECT * FROM jsonb_array_elements(v_snapshot->'usaw_profiles') LOOP
        v_usaw_ids := array_append(v_usaw_ids, (v_profile->>'lifter_id')::BIGINT);
    END LOOP;

    -- Enqueue all connected endpoints across USAW, IWF, and OWLCMS
    FOR v_edge IN SELECT * FROM jsonb_array_elements(v_snapshot->'alias_edges') LOOP
        FOR v_node IN
            SELECT n.federation, n.entity_id
            FROM jsonb_populate_record(NULL::public.athlete_aliases, v_edge) edge,
                 LATERAL public.alias_review_nodes(edge) n
        LOOP
            IF v_node.federation = 'usaw' THEN
                v_usaw_ids := array_append(v_usaw_ids, v_node.entity_id);
            ELSIF v_node.federation = 'iwf' THEN
                v_iwf_ids := array_append(v_iwf_ids, v_node.entity_id);
            ELSIF v_node.federation = 'owlcms' THEN
                v_owlcms_ids := array_append(v_owlcms_ids, v_node.entity_id);
            END IF;
        END LOOP;
    END LOOP;

    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::BIGINT[]) INTO v_usaw_ids FROM unnest(v_usaw_ids) x;
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::BIGINT[]) INTO v_iwf_ids FROM unnest(v_iwf_ids) x;
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::BIGINT[]) INTO v_owlcms_ids FROM unnest(v_owlcms_ids) x;

    INSERT INTO public.athlete_shard_queue (federation, entity_id)
    SELECT 'usaw', x FROM unnest(v_usaw_ids) x
    ON CONFLICT (federation, entity_id) DO UPDATE SET enqueued_at = clock_timestamp();
    v_enqueued_count := v_enqueued_count + COALESCE(cardinality(v_usaw_ids), 0);

    INSERT INTO public.athlete_shard_queue (federation, entity_id)
    SELECT 'iwf', x FROM unnest(v_iwf_ids) x
    ON CONFLICT (federation, entity_id) DO UPDATE SET enqueued_at = clock_timestamp();
    v_enqueued_count := v_enqueued_count + COALESCE(cardinality(v_iwf_ids), 0);

    INSERT INTO public.athlete_shard_queue (federation, entity_id)
    SELECT 'owlcms', x FROM unnest(v_owlcms_ids) x
    ON CONFLICT (federation, entity_id) DO UPDATE SET enqueued_at = clock_timestamp();
    v_enqueued_count := v_enqueued_count + COALESCE(cardinality(v_owlcms_ids), 0);

    RETURN jsonb_build_object(
        'success', true,
        'deleted_alias_id', p_alias_id,
        'removed_alias', jsonb_build_object(
            'alias_id', v_alias.id,
            'usaw_lifter_id', v_alias.usaw_lifter_id,
            'iwf_db_lifter_id', v_alias.iwf_db_lifter_id,
            'iwf_db_lifter_id_2', v_alias.iwf_db_lifter_id_2,
            'owlcms_lifter_id', v_alias.owlcms_lifter_id,
            'owlcms_lifter_id_2', v_alias.owlcms_lifter_id_2,
            'match_confidence', v_alias.match_confidence,
            'manual_override', v_alias.manual_override
        ),
        'affected_entities', jsonb_build_object(
            'usaw', to_jsonb(v_usaw_ids),
            'iwf', to_jsonb(v_iwf_ids),
            'owlcms', to_jsonb(v_owlcms_ids)
        ),
        'evaluations_blacklisted', v_blacklisted,
        'shards_enqueued', v_enqueued_count
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.decouple_athlete_alias(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decouple_athlete_alias(UUID, TEXT) TO service_role, authenticated;

-- ------------------------------------------------------------------------------
-- 10. Transactional Alias-Review Resolver RPC: public.resolve_alias_review
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID);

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

    IF v_review.category = 'alias_decouple_review' OR v_has_ticket THEN
        SELECT t.* INTO v_ticket
        FROM public.issue_tickets t
        JOIN public.issue_ticket_items i ON i.ticket_id = t.id
        WHERE t.id::text = v_review.evidence->>'issue_ticket_id'
          AND i.id::text = v_review.evidence->>'issue_ticket_item_id'
          AND (v_review.category <> 'alias_decouple_review' OR (
              i.target_data_source = 'usaw'
              AND i.target_entity_type IN (
                  'external_profile_link',
                  'athlete_profile',
                  'athlete_name',
                  'athlete_metadata'
              )
              AND i.issue_category = 'combined_same_name_athletes'
          ))
        FOR UPDATE OF t FOR SHARE OF i;

        IF NOT FOUND OR v_ticket.status IN ('resolved', 'verified_no_change') THEN
            RAISE EXCEPTION 'Linked open issue ticket and item are required'
                USING ERRCODE = '23514';
        END IF;
        v_has_ticket := true;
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
-- 11. Proactive Shared Membership Number Alert Trigger on public.usaw_lifters
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.alert_shared_usaw_membership_number()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
    v_profiles JSONB;
    v_lifter_ids BIGINT[];
    v_internal_ids TEXT[];
    v_primary_id BIGINT;
    v_candidate_id BIGINT;
    v_ticket_exists BOOLEAN;
BEGIN
    IF NEW.membership_number IS NULL OR btrim(NEW.membership_number::text) = '' THEN
        RETURN NEW;
    END IF;

    SELECT
        jsonb_agg(jsonb_build_object(
            'lifter_id', l.lifter_id,
            'athlete_name', l.athlete_name,
            'membership_number', l.membership_number,
            'internal_id', l.internal_id
        ) ORDER BY l.lifter_id ASC),
        array_agg(l.lifter_id ORDER BY l.lifter_id ASC),
        array_remove(array_agg(DISTINCT l.internal_id::text), NULL)
    INTO v_profiles, v_lifter_ids, v_internal_ids
    FROM public.usaw_lifters l
    WHERE l.membership_number = NEW.membership_number;

    IF COALESCE(cardinality(v_lifter_ids), 0) < 2 THEN
        RETURN NEW;
    END IF;

    v_primary_id := v_lifter_ids[1];
    v_candidate_id := v_lifter_ids[cardinality(v_lifter_ids)];

    SELECT EXISTS (
        SELECT 1
        FROM public.admin_review_queue q
        WHERE q.category = 'shared_membership_number'
          AND q.status = 'PENDING'
          AND (
              q.evidence->>'membership_number' = NEW.membership_number::text
              OR (q.primary_entity_id = v_primary_id AND q.candidate_entity_id = v_candidate_id)
              OR (q.primary_entity_id = v_candidate_id AND q.candidate_entity_id = v_primary_id)
          )
    ) INTO v_ticket_exists;

    IF NOT v_ticket_exists THEN
        INSERT INTO public.admin_review_queue (
            category,
            title,
            status,
            primary_entity_type,
            primary_entity_id,
            candidate_entity_type,
            candidate_entity_id,
            evidence
        ) VALUES (
            'shared_membership_number',
            format(
                'Shared USAW membership_number #%s across %s usaw_lifters (%s)',
                NEW.membership_number,
                cardinality(v_lifter_ids),
                array_to_string(v_lifter_ids, ', ')
            ),
            'PENDING',
            'usaw_lifters',
            v_primary_id,
            'usaw_lifters',
            v_candidate_id,
            jsonb_build_object(
                'membership_number', NEW.membership_number,
                'usaw_profiles', COALESCE(v_profiles, '[]'::jsonb),
                'conflicting_lifter_ids', to_jsonb(v_lifter_ids),
                'distinct_internal_ids', to_jsonb(COALESCE(v_internal_ids, ARRAY[]::TEXT[])),
                'detected_at', NOW()
            )
        );
    END IF;

    RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trigger_alert_shared_usaw_membership_number
    ON public.usaw_lifters;

CREATE TRIGGER trigger_alert_shared_usaw_membership_number
    AFTER INSERT OR UPDATE OF membership_number, internal_id ON public.usaw_lifters
    FOR EACH ROW
    EXECUTE FUNCTION public.alert_shared_usaw_membership_number();

-- ------------------------------------------------------------------------------
-- 12. Function Permissions
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.alias_review_nodes(public.athlete_aliases) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.alias_review_snapshot(BIGINT[], BIGINT[], BIGINT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_rejected_athlete_alias() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_usaw_transitive_alias_collision() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.snapshot_alias_review() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.stage_reported_alias_review() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.alert_shared_usaw_membership_number() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_alias_review(TEXT, TEXT, UUID, TEXT, UUID) TO authenticated, service_role;

COMMIT;
