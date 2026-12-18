-- ============================================================================
-- Migration: OWLCMS Administrative Review Queue, Audit Trail & Atomic Apply/Rollback
-- Purpose:
--   1. Add revision_version optimistic concurrency token to public.owlcms_meets.
--   2. Create public.owlcms_review_requests to stage both exact-duplicate and
--      revision review requests with submitter attribution and pending-request
--      deduplication.
--   3. Create append-only public.owlcms_review_audit storing diff summaries and
--      exact pre-apply rollback snapshots.
--   4. Provide transactional RPCs for atomic, idempotent apply, reject, and
--      last-in-first-out rollback with forward Year-to-Date (YTD) analytics refresh.
--
-- Security:
--   Row Level Security (RLS) is enabled on both new tables with zero policies
--   for anon/authenticated; access is restricted strictly to service_role.
--
-- Owner-run: This migration is idempotent and safe to re-run.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Optimistic concurrency version on public.owlcms_meets
-- ----------------------------------------------------------------------------
ALTER TABLE public.owlcms_meets
    ADD COLUMN IF NOT EXISTS revision_version INTEGER NOT NULL DEFAULT 1;

COMMENT ON COLUMN public.owlcms_meets.revision_version IS
    'Monotonically incremented on each approved administrative review correction; used for stale-preview detection and LIFO rollback.';

-- ----------------------------------------------------------------------------
-- 2. Staging table: public.owlcms_review_requests
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.owlcms_review_requests (
    request_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_meet_id          BIGINT NOT NULL REFERENCES public.owlcms_meets(meet_id) ON DELETE RESTRICT,
    request_kind            TEXT NOT NULL CHECK (request_kind IN ('exact_duplicate', 'revision')),
    status                  TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'approved', 'rejected', 'rolled_back')),

    -- Archive / payload metadata
    file_name               TEXT NOT NULL,
    quarantine_storage_path TEXT,
    archive_storage_path    TEXT,
    proposed_payload_hash   TEXT NOT NULL,
    proposed_storage_hash   TEXT,
    proposed_storage_bytes  BIGINT,

    -- Submitter attribution (required for all review requests)
    submitter_name          TEXT NOT NULL CHECK (char_length(trim(submitter_name)) >= 2),
    submitter_email         TEXT NOT NULL CHECK (char_length(trim(submitter_email)) >= 3),
    explanation             TEXT NOT NULL CHECK (char_length(trim(explanation)) >= 10),
    submission_source       TEXT CHECK (submission_source IN ('site', 'api')),
    uploader_ip             TEXT,
    uploaded_by             UUID REFERENCES auth.users(id),

    -- Concurrency, idempotency & resolution
    base_meet_version       INTEGER NOT NULL DEFAULT 1,
    base_payload_hash       TEXT,
    applied_meet_version    INTEGER,
    created_meet_id         BIGINT REFERENCES public.owlcms_meets(meet_id) ON DELETE SET NULL,
    idempotency_key         TEXT UNIQUE,
    last_apply_result       JSONB,
    resolved_by             TEXT,
    resolved_at             TIMESTAMPTZ,
    decision_notes          TEXT,

    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevent redundant pending requests for the same (parent_meet_id, proposed_payload_hash).
-- Covers both exact duplicates (which share the parent's raw_payload_hash) and identical revisions.
CREATE UNIQUE INDEX IF NOT EXISTS uq_owlcms_review_pending
    ON public.owlcms_review_requests (parent_meet_id, proposed_payload_hash)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_owlcms_review_requests_status_created
    ON public.owlcms_review_requests (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_owlcms_review_requests_parent_status
    ON public.owlcms_review_requests (parent_meet_id, status);

-- ----------------------------------------------------------------------------
-- 3. Append-only audit trail: public.owlcms_review_audit
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.owlcms_review_audit (
    audit_id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id              UUID NOT NULL REFERENCES public.owlcms_review_requests(request_id) ON DELETE RESTRICT,
    parent_meet_id          BIGINT NOT NULL REFERENCES public.owlcms_meets(meet_id) ON DELETE RESTRICT,
    action                  TEXT NOT NULL CHECK (action IN ('submitted', 'approved', 'approved_separate', 'rejected', 'rolled_back', 'storage_repaired')),
    actor                   TEXT NOT NULL,
    base_meet_version       INTEGER,
    resulting_meet_version  INTEGER,
    preview_digest          TEXT,
    diff_summary            JSONB,
    rollback_snapshot       JSONB,
    notes                   TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_owlcms_review_audit_request
    ON public.owlcms_review_audit (request_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_owlcms_review_audit_meet
    ON public.owlcms_review_audit (parent_meet_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.prevent_owlcms_review_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'public.owlcms_review_audit is append-only; % is not permitted', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_owlcms_review_audit_mutation ON public.owlcms_review_audit;
CREATE TRIGGER trg_prevent_owlcms_review_audit_mutation
    BEFORE UPDATE OR DELETE ON public.owlcms_review_audit
    FOR EACH ROW
    EXECUTE FUNCTION public.prevent_owlcms_review_audit_mutation();

-- ----------------------------------------------------------------------------
-- 4. Row Level Security (RLS) & Grants (service_role only)
-- ----------------------------------------------------------------------------
ALTER TABLE public.owlcms_review_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.owlcms_review_audit ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.owlcms_review_requests FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.owlcms_review_audit FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.owlcms_review_requests TO service_role, postgres;
GRANT SELECT, INSERT ON TABLE public.owlcms_review_audit TO service_role, postgres;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role, postgres;

-- ----------------------------------------------------------------------------
-- 5. Helper: Forward Year-to-Date (YTD) analytics recompute
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._recompute_owlcms_ytd_forward(
    p_meet_id BIGINT,
    p_lifter_ids BIGINT[]
)
RETURNS VOID AS $$
DECLARE
    v_meet_date DATE;
    v_meet_year INTEGER;
BEGIN
    IF p_lifter_ids IS NULL OR array_length(p_lifter_ids, 1) IS NULL THEN
        RETURN;
    END IF;

    SELECT m.start_date, EXTRACT(YEAR FROM m.start_date)::INTEGER
    INTO v_meet_date, v_meet_year
    FROM public.owlcms_meets m
    WHERE m.meet_id = p_meet_id;

    IF v_meet_date IS NULL OR v_meet_year IS NULL THEN
        RETURN;
    END IF;

    -- Touch later results in the same calendar year so trg_calculate_owlcms_analytics
    -- recalculates best_snatch_ytd, best_cj_ytd, and best_total_ytd forward.
    UPDATE public.owlcms_meet_results r
    SET updated_at = NOW()
    FROM public.owlcms_meets m
    WHERE r.meet_id = m.meet_id
      AND r.lifter_id = ANY(p_lifter_ids)
      AND EXTRACT(YEAR FROM m.start_date)::INTEGER = v_meet_year
      AND m.start_date >= v_meet_date
      AND r.meet_id <> p_meet_id;
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- 6. RPC: Atomic, Idempotent Approval (public.apply_owlcms_review_request)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_owlcms_review_request(
    p_request_id              UUID,
    p_expected_parent_version INTEGER,
    p_expected_file_hash      TEXT,
    p_preview_digest          TEXT,
    p_idempotency_key         TEXT,
    p_actor                   TEXT,
    p_decision_notes          TEXT DEFAULT NULL,
    p_diff_summary            JSONB DEFAULT '{}'::JSONB,
    p_mutations               JSONB DEFAULT '{}'::JSONB
)
RETURNS JSONB AS $$
DECLARE
    v_req               public.owlcms_review_requests%ROWTYPE;
    v_meet              public.owlcms_meets%ROWTYPE;
    v_new_version       INTEGER;
    v_lifter_mut        JSONB;
    v_result_mut        JSONB;
    v_insert_mut        JSONB;
    v_prior_lifter      RECORD;
    v_prior_result      RECORD;
    v_lifter_snapshots  JSONB := '[]'::JSONB;
    v_result_snapshots  JSONB := '[]'::JSONB;
    v_inserted_ids      BIGINT[] := ARRAY[]::BIGINT[];
    v_touched_lifters   BIGINT[] := ARRAY[]::BIGINT[];
    v_new_result_id     BIGINT;
    v_lifters_updated   INTEGER := 0;
    v_results_updated   INTEGER := 0;
    v_results_inserted  INTEGER := 0;
    v_rollback_snapshot JSONB;
    v_response          JSONB;
BEGIN
    IF p_idempotency_key IS NULL OR char_length(trim(p_idempotency_key)) = 0 THEN
        RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: idempotency_key is required';
    END IF;

    -- Lock request row
    SELECT * INTO v_req
    FROM public.owlcms_review_requests
    WHERE request_id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'REQUEST_NOT_FOUND: review request % does not exist', p_request_id;
    END IF;

    -- Idempotent replay: same key already applied this request
    IF v_req.idempotency_key = p_idempotency_key AND v_req.status = 'approved' AND v_req.last_apply_result IS NOT NULL THEN
        RETURN v_req.last_apply_result || jsonb_build_object('idempotent_replay', true);
    END IF;

    IF v_req.status <> 'pending' THEN
        RAISE EXCEPTION 'REQUEST_NOT_PENDING: review request % has status %', p_request_id, v_req.status;
    END IF;

    -- Lock parent meet row
    SELECT * INTO v_meet
    FROM public.owlcms_meets
    WHERE meet_id = v_req.parent_meet_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'MEET_NOT_FOUND: parent meet % does not exist', v_req.parent_meet_id;
    END IF;

    -- Stale preview & file binding checks
    IF v_meet.revision_version <> p_expected_parent_version THEN
        RAISE EXCEPTION 'STALE_PREVIEW: parent meet % is at version %, expected %',
            v_meet.meet_id, v_meet.revision_version, p_expected_parent_version;
    END IF;

    IF v_req.proposed_payload_hash <> p_expected_file_hash THEN
        RAISE EXCEPTION 'FILE_HASH_MISMATCH: request hash does not match expected file hash';
    END IF;

    IF p_preview_digest IS NULL OR char_length(trim(p_preview_digest)) = 0 THEN
        RAISE EXCEPTION 'PREVIEW_DIGEST_REQUIRED: preview_digest is required';
    END IF;

    -- Prevent no-op or exact-duplicate applies from advancing revision_version
    IF jsonb_array_length(COALESCE(p_mutations->'lifter_updates', '[]'::JSONB)) = 0
       AND jsonb_array_length(COALESCE(p_mutations->'result_updates', '[]'::JSONB)) = 0
       AND jsonb_array_length(COALESCE(p_mutations->'result_inserts', '[]'::JSONB)) = 0 THEN
        RAISE EXCEPTION 'NO_APPLICABLE_CHANGES: mutations are empty; resolve exact duplicates or no-op requests via reject_owlcms_review_request';
    END IF;

    -- 1. Apply lifter metadata backfills (non-destructive; captures prior values)
    FOR v_lifter_mut IN
        SELECT value FROM jsonb_array_elements(COALESCE(p_mutations->'lifter_updates', '[]'::JSONB))
    LOOP
        SELECT lifter_id, exact_birth_date, birth_year, membership_number, club_name, country_code
        INTO v_prior_lifter
        FROM public.owlcms_lifters
        WHERE lifter_id = (v_lifter_mut->>'lifter_id')::BIGINT
        FOR UPDATE;

        IF FOUND THEN
            v_lifter_snapshots := v_lifter_snapshots || jsonb_build_array(jsonb_build_object(
                'lifter_id', v_prior_lifter.lifter_id,
                'exact_birth_date', v_prior_lifter.exact_birth_date,
                'birth_year', v_prior_lifter.birth_year,
                'membership_number', v_prior_lifter.membership_number,
                'club_name', v_prior_lifter.club_name,
                'country_code', v_prior_lifter.country_code
            ));

            UPDATE public.owlcms_lifters
            SET
                exact_birth_date  = COALESCE((v_lifter_mut->'fields'->>'exact_birth_date')::DATE, exact_birth_date),
                birth_year        = COALESCE((v_lifter_mut->'fields'->>'birth_year')::INTEGER, birth_year),
                membership_number = COALESCE(v_lifter_mut->'fields'->>'membership_number', membership_number),
                club_name         = COALESCE(v_lifter_mut->'fields'->>'club_name', club_name),
                country_code      = COALESCE(v_lifter_mut->'fields'->>'country_code', country_code),
                updated_at        = NOW()
            WHERE lifter_id = v_prior_lifter.lifter_id;

            v_lifters_updated := v_lifters_updated + 1;
            v_touched_lifters := array_append(v_touched_lifters, v_prior_lifter.lifter_id);
        END IF;
    END LOOP;

    -- 2. Apply result corrections (never deletes omissions)
    FOR v_result_mut IN
        SELECT value FROM jsonb_array_elements(COALESCE(p_mutations->'result_updates', '[]'::JSONB))
    LOOP
        SELECT result_id, lifter_id, category, body_weight_kg, scale_weight_kg, session_name,
               snatch_1, snatch_2, snatch_3, best_snatch,
               cj_1, cj_2, cj_3, best_cj, total,
               eligible_for_individual_ranking, ranking_status_reason
        INTO v_prior_result
        FROM public.owlcms_meet_results
        WHERE result_id = (v_result_mut->>'result_id')::BIGINT
          AND meet_id = v_meet.meet_id
        FOR UPDATE;

        IF FOUND THEN
            v_result_snapshots := v_result_snapshots || jsonb_build_array(to_jsonb(v_prior_result));

            UPDATE public.owlcms_meet_results
            SET
                category                        = CASE WHEN (v_result_mut->'fields') ? 'category' THEN v_result_mut->'fields'->>'category' ELSE category END,
                body_weight_kg                  = CASE WHEN (v_result_mut->'fields') ? 'body_weight_kg' THEN (v_result_mut->'fields'->>'body_weight_kg')::NUMERIC(5,2) ELSE body_weight_kg END,
                scale_weight_kg                 = CASE WHEN (v_result_mut->'fields') ? 'scale_weight_kg' THEN (v_result_mut->'fields'->>'scale_weight_kg')::NUMERIC(5,2) ELSE scale_weight_kg END,
                session_name                    = CASE WHEN (v_result_mut->'fields') ? 'session_name' THEN v_result_mut->'fields'->>'session_name' ELSE session_name END,
                snatch_1                        = CASE WHEN (v_result_mut->'fields') ? 'snatch_1' THEN (v_result_mut->'fields'->>'snatch_1')::NUMERIC(5,1) ELSE snatch_1 END,
                snatch_2                        = CASE WHEN (v_result_mut->'fields') ? 'snatch_2' THEN (v_result_mut->'fields'->>'snatch_2')::NUMERIC(5,1) ELSE snatch_2 END,
                snatch_3                        = CASE WHEN (v_result_mut->'fields') ? 'snatch_3' THEN (v_result_mut->'fields'->>'snatch_3')::NUMERIC(5,1) ELSE snatch_3 END,
                best_snatch                     = CASE WHEN (v_result_mut->'fields') ? 'best_snatch' THEN (v_result_mut->'fields'->>'best_snatch')::NUMERIC(5,1) ELSE best_snatch END,
                cj_1                            = CASE WHEN (v_result_mut->'fields') ? 'cj_1' THEN (v_result_mut->'fields'->>'cj_1')::NUMERIC(5,1) ELSE cj_1 END,
                cj_2                            = CASE WHEN (v_result_mut->'fields') ? 'cj_2' THEN (v_result_mut->'fields'->>'cj_2')::NUMERIC(5,1) ELSE cj_2 END,
                cj_3                            = CASE WHEN (v_result_mut->'fields') ? 'cj_3' THEN (v_result_mut->'fields'->>'cj_3')::NUMERIC(5,1) ELSE cj_3 END,
                best_cj                         = CASE WHEN (v_result_mut->'fields') ? 'best_cj' THEN (v_result_mut->'fields'->>'best_cj')::NUMERIC(5,1) ELSE best_cj END,
                total                           = CASE WHEN (v_result_mut->'fields') ? 'total' THEN (v_result_mut->'fields'->>'total')::NUMERIC(5,1) ELSE total END,
                eligible_for_individual_ranking = CASE WHEN (v_result_mut->'fields') ? 'eligible_for_individual_ranking' THEN (v_result_mut->'fields'->>'eligible_for_individual_ranking')::BOOLEAN ELSE eligible_for_individual_ranking END,
                ranking_status_reason           = CASE WHEN (v_result_mut->'fields') ? 'ranking_status_reason' THEN v_result_mut->'fields'->>'ranking_status_reason' ELSE ranking_status_reason END,
                updated_at                      = NOW()
            WHERE result_id = v_prior_result.result_id;

            v_results_updated := v_results_updated + 1;
            v_touched_lifters := array_append(v_touched_lifters, v_prior_result.lifter_id);
        END IF;
    END LOOP;

    -- 3. Insert explicitly approved added athletes (mapped to existing lifter_id)
    FOR v_insert_mut IN
        SELECT value FROM jsonb_array_elements(COALESCE(p_mutations->'result_inserts', '[]'::JSONB))
    LOOP
        INSERT INTO public.owlcms_meet_results (
            meet_id, lifter_id, category, body_weight_kg, scale_weight_kg, session_name,
            snatch_1, snatch_2, snatch_3, best_snatch,
            cj_1, cj_2, cj_3, best_cj, total,
            eligible_for_individual_ranking, ranking_status_reason, participations, raw_payload
        )
        VALUES (
            v_meet.meet_id,
            (v_insert_mut->>'lifter_id')::BIGINT,
            COALESCE(NULLIF(trim(v_insert_mut->>'category'), ''), 'OPEN'),
            (v_insert_mut->>'body_weight_kg')::NUMERIC(5,2),
            (v_insert_mut->>'scale_weight_kg')::NUMERIC(5,2),
            v_insert_mut->>'session_name',
            (v_insert_mut->>'snatch_1')::NUMERIC(5,1),
            (v_insert_mut->>'snatch_2')::NUMERIC(5,1),
            (v_insert_mut->>'snatch_3')::NUMERIC(5,1),
            (v_insert_mut->>'best_snatch')::NUMERIC(5,1),
            (v_insert_mut->>'cj_1')::NUMERIC(5,1),
            (v_insert_mut->>'cj_2')::NUMERIC(5,1),
            (v_insert_mut->>'cj_3')::NUMERIC(5,1),
            (v_insert_mut->>'best_cj')::NUMERIC(5,1),
            (v_insert_mut->>'total')::NUMERIC(5,1),
            COALESCE((v_insert_mut->>'eligible_for_individual_ranking')::BOOLEAN, true),
            v_insert_mut->>'ranking_status_reason',
            COALESCE(v_insert_mut->'participations', '[]'::JSONB),
            v_insert_mut->'raw_payload'
        )
        RETURNING result_id INTO v_new_result_id;

        v_inserted_ids := array_append(v_inserted_ids, v_new_result_id);
        v_touched_lifters := array_append(v_touched_lifters, (v_insert_mut->>'lifter_id')::BIGINT);
        v_results_inserted := v_results_inserted + 1;
    END LOOP;

    -- 4. Forward YTD recompute for affected lifters
    PERFORM public._recompute_owlcms_ytd_forward(
        v_meet.meet_id,
        ARRAY(SELECT DISTINCT unnest(v_touched_lifters))
    );

    -- 5. Bump meet revision_version
    v_new_version := v_meet.revision_version + 1;
    UPDATE public.owlcms_meets
    SET revision_version = v_new_version,
        updated_at = NOW()
    WHERE meet_id = v_meet.meet_id;

    v_rollback_snapshot := jsonb_build_object(
        'lifters', v_lifter_snapshots,
        'results', v_result_snapshots,
        'inserted_result_ids', to_jsonb(v_inserted_ids)
    );

    v_response := jsonb_build_object(
        'success', true,
        'request_id', v_req.request_id,
        'parent_meet_id', v_meet.meet_id,
        'previous_version', v_meet.revision_version,
        'new_version', v_new_version,
        'lifters_updated', v_lifters_updated,
        'results_updated', v_results_updated,
        'results_inserted', v_results_inserted,
        'idempotent_replay', false
    );

    -- 6. Mark request approved and write audit event
    UPDATE public.owlcms_review_requests
    SET status = 'approved',
        applied_meet_version = v_new_version,
        idempotency_key = p_idempotency_key,
        last_apply_result = v_response,
        resolved_by = p_actor,
        resolved_at = NOW(),
        decision_notes = p_decision_notes,
        updated_at = NOW()
    WHERE request_id = v_req.request_id;

    INSERT INTO public.owlcms_review_audit (
        request_id, parent_meet_id, action, actor,
        base_meet_version, resulting_meet_version, preview_digest,
        diff_summary, rollback_snapshot, notes
    )
    VALUES (
        v_req.request_id, v_meet.meet_id, 'approved', p_actor,
        v_meet.revision_version, v_new_version, p_preview_digest,
        p_diff_summary, v_rollback_snapshot, p_decision_notes
    );

    RETURN v_response;
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- 7. RPC: Last-In-First-Out Rollback (public.rollback_owlcms_review_request)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rollback_owlcms_review_request(
    p_request_id UUID,
    p_actor      TEXT,
    p_reason     TEXT
)
RETURNS JSONB AS $$
DECLARE
    v_req             public.owlcms_review_requests%ROWTYPE;
    v_meet            public.owlcms_meets%ROWTYPE;
    v_audit           public.owlcms_review_audit%ROWTYPE;
    v_snap            JSONB;
    v_lifter_item     JSONB;
    v_result_item     JSONB;
    v_inserted_ids    BIGINT[];
    v_touched_lifters BIGINT[] := ARRAY[]::BIGINT[];
    v_restored_version INTEGER;
BEGIN
    SELECT * INTO v_req
    FROM public.owlcms_review_requests
    WHERE request_id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'REQUEST_NOT_FOUND: review request % does not exist', p_request_id;
    END IF;

    IF v_req.status <> 'approved' THEN
        RAISE EXCEPTION 'REQUEST_NOT_APPROVED: review request % has status %', p_request_id, v_req.status;
    END IF;

    SELECT * INTO v_meet
    FROM public.owlcms_meets
    WHERE meet_id = v_req.parent_meet_id
    FOR UPDATE;

    -- Separate-meet approval rollback: delete the created meet, leave parent untouched
    IF v_req.created_meet_id IS NOT NULL THEN
        DELETE FROM public.owlcms_meets
        WHERE meet_id = v_req.created_meet_id;

        UPDATE public.owlcms_review_requests
        SET status = 'rolled_back',
            updated_at = NOW()
        WHERE request_id = v_req.request_id;

        INSERT INTO public.owlcms_review_audit (
            request_id, parent_meet_id, action, actor,
            base_meet_version, resulting_meet_version, diff_summary, notes
        )
        VALUES (
            v_req.request_id, v_meet.meet_id, 'rolled_back', p_actor,
            v_meet.revision_version, v_meet.revision_version,
            jsonb_build_object('deleted_meet_id', v_req.created_meet_id),
            p_reason
        );

        RETURN jsonb_build_object(
            'success', true,
            'request_id', v_req.request_id,
            'parent_meet_id', v_meet.meet_id,
            'deleted_meet_id', v_req.created_meet_id,
            'restored_version', v_meet.revision_version
        );
    END IF;

    IF v_meet.revision_version <> v_req.applied_meet_version THEN
        RAISE EXCEPTION 'ROLLBACK_NOT_LATEST: meet % is at version %, but request % applied version %',
            v_meet.meet_id, v_meet.revision_version, p_request_id, v_req.applied_meet_version;
    END IF;

    SELECT * INTO v_audit
    FROM public.owlcms_review_audit
    WHERE request_id = p_request_id
      AND action = 'approved'
    ORDER BY audit_id DESC
    LIMIT 1;

    IF NOT FOUND OR v_audit.rollback_snapshot IS NULL THEN
        RAISE EXCEPTION 'ROLLBACK_SNAPSHOT_MISSING: no rollback snapshot found for request %', p_request_id;
    END IF;

    v_snap := v_audit.rollback_snapshot;

    -- 1. Delete results inserted by this approval
    SELECT ARRAY(
        SELECT value::BIGINT
        FROM jsonb_array_elements_text(COALESCE(v_snap->'inserted_result_ids', '[]'::JSONB))
    ) INTO v_inserted_ids;

    IF array_length(v_inserted_ids, 1) IS NOT NULL THEN
        SELECT ARRAY(
            SELECT DISTINCT lifter_id
            FROM public.owlcms_meet_results
            WHERE result_id = ANY(v_inserted_ids)
        ) INTO v_touched_lifters;

        DELETE FROM public.owlcms_meet_results
        WHERE result_id = ANY(v_inserted_ids)
          AND meet_id = v_meet.meet_id;
    END IF;

    -- 2. Restore modified results
    FOR v_result_item IN
        SELECT value FROM jsonb_array_elements(COALESCE(v_snap->'results', '[]'::JSONB))
    LOOP
        UPDATE public.owlcms_meet_results
        SET
            category                        = v_result_item->>'category',
            body_weight_kg                  = (v_result_item->>'body_weight_kg')::NUMERIC(5,2),
            scale_weight_kg                 = (v_result_item->>'scale_weight_kg')::NUMERIC(5,2),
            session_name                    = v_result_item->>'session_name',
            snatch_1                        = (v_result_item->>'snatch_1')::NUMERIC(5,1),
            snatch_2                        = (v_result_item->>'snatch_2')::NUMERIC(5,1),
            snatch_3                        = (v_result_item->>'snatch_3')::NUMERIC(5,1),
            best_snatch                     = (v_result_item->>'best_snatch')::NUMERIC(5,1),
            cj_1                            = (v_result_item->>'cj_1')::NUMERIC(5,1),
            cj_2                            = (v_result_item->>'cj_2')::NUMERIC(5,1),
            cj_3                            = (v_result_item->>'cj_3')::NUMERIC(5,1),
            best_cj                         = (v_result_item->>'best_cj')::NUMERIC(5,1),
            total                           = (v_result_item->>'total')::NUMERIC(5,1),
            eligible_for_individual_ranking = (v_result_item->>'eligible_for_individual_ranking')::BOOLEAN,
            ranking_status_reason           = v_result_item->>'ranking_status_reason',
            updated_at                      = NOW()
        WHERE result_id = (v_result_item->>'result_id')::BIGINT
          AND meet_id = v_meet.meet_id;

        v_touched_lifters := array_append(v_touched_lifters, (v_result_item->>'lifter_id')::BIGINT);
    END LOOP;

    -- 3. Restore modified lifters
    FOR v_lifter_item IN
        SELECT value FROM jsonb_array_elements(COALESCE(v_snap->'lifters', '[]'::JSONB))
    LOOP
        UPDATE public.owlcms_lifters
        SET
            exact_birth_date  = (v_lifter_item->>'exact_birth_date')::DATE,
            birth_year        = (v_lifter_item->>'birth_year')::INTEGER,
            membership_number = v_lifter_item->>'membership_number',
            club_name         = v_lifter_item->>'club_name',
            country_code      = v_lifter_item->>'country_code',
            updated_at        = NOW()
        WHERE lifter_id = (v_lifter_item->>'lifter_id')::BIGINT;

        v_touched_lifters := array_append(v_touched_lifters, (v_lifter_item->>'lifter_id')::BIGINT);
    END LOOP;

    -- 4. Forward YTD recompute for affected lifters
    PERFORM public._recompute_owlcms_ytd_forward(
        v_meet.meet_id,
        ARRAY(SELECT DISTINCT unnest(v_touched_lifters))
    );

    -- 5. Decrement revision_version and record audit
    v_restored_version := GREATEST(1, v_meet.revision_version - 1);
    UPDATE public.owlcms_meets
    SET revision_version = v_restored_version,
        updated_at = NOW()
    WHERE meet_id = v_meet.meet_id;

    UPDATE public.owlcms_review_requests
    SET status = 'rolled_back',
        updated_at = NOW()
    WHERE request_id = v_req.request_id;

    INSERT INTO public.owlcms_review_audit (
        request_id, parent_meet_id, action, actor,
        base_meet_version, resulting_meet_version, notes
    )
    VALUES (
        v_req.request_id, v_meet.meet_id, 'rolled_back', p_actor,
        v_meet.revision_version, v_restored_version, p_reason
    );

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_req.request_id,
        'parent_meet_id', v_meet.meet_id,
        'restored_version', v_restored_version
    );
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- 8. RPC: Reject Review Request (public.reject_owlcms_review_request)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reject_owlcms_review_request(
    p_request_id     UUID,
    p_actor          TEXT,
    p_decision_notes TEXT DEFAULT NULL,
    p_archive_path   TEXT DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
    v_req public.owlcms_review_requests%ROWTYPE;
BEGIN
    SELECT * INTO v_req
    FROM public.owlcms_review_requests
    WHERE request_id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'REQUEST_NOT_FOUND: review request % does not exist', p_request_id;
    END IF;

    IF v_req.status <> 'pending' THEN
        RAISE EXCEPTION 'REQUEST_NOT_PENDING: review request % has status %', p_request_id, v_req.status;
    END IF;

    UPDATE public.owlcms_review_requests
    SET status = 'rejected',
        archive_storage_path = COALESCE(p_archive_path, archive_storage_path),
        resolved_by = p_actor,
        resolved_at = NOW(),
        decision_notes = p_decision_notes,
        updated_at = NOW()
    WHERE request_id = v_req.request_id;

    INSERT INTO public.owlcms_review_audit (
        request_id, parent_meet_id, action, actor,
        base_meet_version, resulting_meet_version, notes
    )
    VALUES (
        v_req.request_id, v_req.parent_meet_id, 'rejected', p_actor,
        v_req.base_meet_version, v_req.base_meet_version, p_decision_notes
    );

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_req.request_id,
        'status', 'rejected'
    );
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- 9. RPC: Transactional Review Submission (public.submit_owlcms_review_request)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_owlcms_review_request(
    p_parent_meet_id          BIGINT,
    p_file_name               TEXT,
    p_quarantine_storage_path TEXT,
    p_proposed_payload_hash   TEXT,
    p_proposed_storage_hash   TEXT,
    p_proposed_storage_bytes  BIGINT,
    p_submitter_name          TEXT,
    p_submitter_email         TEXT,
    p_explanation             TEXT,
    p_submission_source       TEXT DEFAULT 'site',
    p_uploader_ip             TEXT DEFAULT NULL,
    p_uploaded_by             UUID DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
    v_meet         public.owlcms_meets%ROWTYPE;
    v_request_kind TEXT;
    v_request_id   UUID;
BEGIN
    SELECT * INTO v_meet
    FROM public.owlcms_meets
    WHERE meet_id = p_parent_meet_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'MEET_NOT_FOUND: parent meet % does not exist', p_parent_meet_id;
    END IF;

    v_request_kind := CASE
        WHEN v_meet.raw_payload_hash IS NOT NULL AND v_meet.raw_payload_hash = p_proposed_payload_hash
            THEN 'exact_duplicate'
        ELSE 'revision'
    END;

    INSERT INTO public.owlcms_review_requests (
        parent_meet_id, request_kind, status,
        file_name, quarantine_storage_path,
        proposed_payload_hash, proposed_storage_hash, proposed_storage_bytes,
        submitter_name, submitter_email, explanation,
        submission_source, uploader_ip, uploaded_by,
        base_meet_version, base_payload_hash
    )
    VALUES (
        p_parent_meet_id, v_request_kind, 'pending',
        p_file_name, p_quarantine_storage_path,
        p_proposed_payload_hash, p_proposed_storage_hash, p_proposed_storage_bytes,
        p_submitter_name, p_submitter_email, p_explanation,
        p_submission_source, p_uploader_ip, p_uploaded_by,
        v_meet.revision_version, v_meet.raw_payload_hash
    )
    RETURNING request_id INTO v_request_id;

    INSERT INTO public.owlcms_review_audit (
        request_id, parent_meet_id, action, actor,
        base_meet_version, resulting_meet_version, notes
    )
    VALUES (
        v_request_id, p_parent_meet_id, 'submitted', COALESCE(p_submitter_email, p_submitter_name),
        v_meet.revision_version, v_meet.revision_version, p_explanation
    );

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_request_id,
        'parent_meet_id', p_parent_meet_id,
        'request_kind', v_request_kind,
        'status', 'pending',
        'base_meet_version', v_meet.revision_version
    );
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- 10. RPC: Approve Revision as Separate Meet (public.approve_owlcms_review_as_separate_meet)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.approve_owlcms_review_as_separate_meet(
    p_request_id              UUID,
    p_expected_parent_version INTEGER,
    p_expected_file_hash      TEXT,
    p_idempotency_key         TEXT,
    p_actor                   TEXT,
    p_created_meet_id         BIGINT,
    p_decision_notes          TEXT DEFAULT NULL,
    p_archive_path            TEXT DEFAULT NULL
)
RETURNS JSONB AS $$
DECLARE
    v_req      public.owlcms_review_requests%ROWTYPE;
    v_meet     public.owlcms_meets%ROWTYPE;
    v_response JSONB;
BEGIN
    IF p_idempotency_key IS NULL OR char_length(trim(p_idempotency_key)) = 0 THEN
        RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED: idempotency_key is required';
    END IF;

    SELECT * INTO v_req
    FROM public.owlcms_review_requests
    WHERE request_id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'REQUEST_NOT_FOUND: review request % does not exist', p_request_id;
    END IF;

    IF v_req.idempotency_key = p_idempotency_key AND v_req.status = 'approved' AND v_req.last_apply_result IS NOT NULL THEN
        RETURN v_req.last_apply_result || jsonb_build_object('idempotent_replay', true);
    END IF;

    IF v_req.status <> 'pending' THEN
        RAISE EXCEPTION 'REQUEST_NOT_PENDING: review request % has status %', p_request_id, v_req.status;
    END IF;

    IF v_req.request_kind = 'exact_duplicate' THEN
        RAISE EXCEPTION 'EXACT_DUPLICATE_NEW_MEET_FORBIDDEN: exact duplicates cannot create a separate published meet';
    END IF;

    SELECT * INTO v_meet
    FROM public.owlcms_meets
    WHERE meet_id = v_req.parent_meet_id
    FOR UPDATE;

    IF v_meet.revision_version <> p_expected_parent_version THEN
        RAISE EXCEPTION 'STALE_PREVIEW: parent meet % is at version %, expected %',
            v_meet.meet_id, v_meet.revision_version, p_expected_parent_version;
    END IF;

    IF v_req.proposed_payload_hash <> p_expected_file_hash THEN
        RAISE EXCEPTION 'FILE_HASH_MISMATCH: request hash does not match expected file hash';
    END IF;

    v_response := jsonb_build_object(
        'success', true,
        'request_id', v_req.request_id,
        'parent_meet_id', v_meet.meet_id,
        'created_meet_id', p_created_meet_id,
        'parent_version', v_meet.revision_version,
        'status', 'approved',
        'idempotent_replay', false
    );

    UPDATE public.owlcms_review_requests
    SET status = 'approved',
        created_meet_id = p_created_meet_id,
        archive_storage_path = COALESCE(p_archive_path, archive_storage_path),
        idempotency_key = p_idempotency_key,
        last_apply_result = v_response,
        resolved_by = p_actor,
        resolved_at = NOW(),
        decision_notes = p_decision_notes,
        updated_at = NOW()
    WHERE request_id = v_req.request_id;

    INSERT INTO public.owlcms_review_audit (
        request_id, parent_meet_id, action, actor,
        base_meet_version, resulting_meet_version, diff_summary, notes
    )
    VALUES (
        v_req.request_id, v_meet.meet_id, 'approved_separate', p_actor,
        v_meet.revision_version, v_meet.revision_version,
        jsonb_build_object('created_meet_id', p_created_meet_id),
        p_decision_notes
    );

    RETURN v_response;
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- 11. RPC: Post-Approval Storage Repair (public.mark_owlcms_review_storage_repaired)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.mark_owlcms_review_storage_repaired(
    p_request_id   UUID,
    p_archive_path TEXT,
    p_actor        TEXT
)
RETURNS JSONB AS $$
DECLARE
    v_req public.owlcms_review_requests%ROWTYPE;
BEGIN
    SELECT * INTO v_req
    FROM public.owlcms_review_requests
    WHERE request_id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'REQUEST_NOT_FOUND: review request % does not exist', p_request_id;
    END IF;

    UPDATE public.owlcms_review_requests
    SET archive_storage_path = p_archive_path,
        quarantine_storage_path = NULL,
        updated_at = NOW()
    WHERE request_id = v_req.request_id;

    INSERT INTO public.owlcms_review_audit (
        request_id, parent_meet_id, action, actor,
        base_meet_version, resulting_meet_version, diff_summary
    )
    VALUES (
        v_req.request_id, v_req.parent_meet_id, 'storage_repaired', p_actor,
        v_req.base_meet_version, COALESCE(v_req.applied_meet_version, v_req.base_meet_version),
        jsonb_build_object('archive_storage_path', p_archive_path)
    );

    RETURN jsonb_build_object(
        'success', true,
        'request_id', v_req.request_id,
        'archive_storage_path', p_archive_path
    );
END;
$$ LANGUAGE plpgsql;

COMMIT;
