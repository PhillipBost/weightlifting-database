-- Owner-run after add_owlcms_review_queue.sql. Existing requests retain NULL.
BEGIN;

ALTER TABLE public.owlcms_review_requests
    ADD COLUMN IF NOT EXISTS uploader_selections JSONB;

ALTER TABLE public.owlcms_review_requests
    DROP CONSTRAINT IF EXISTS owlcms_review_uploader_selections_shape,
    ADD CONSTRAINT owlcms_review_uploader_selections_shape CHECK (
        uploader_selections IS NULL OR (
            jsonb_typeof(uploader_selections) = 'object'
            AND (NOT (uploader_selections ? 'host_country_code')
                OR jsonb_typeof(uploader_selections -> 'host_country_code') IN ('string', 'null'))
            AND (NOT (uploader_selections ? 'cleared') OR (
                jsonb_typeof(uploader_selections -> 'cleared') = 'array'
                AND NOT jsonb_path_exists(uploader_selections, '$.cleared[*] ? (@.type() != "string")')
            ))
        )
    );

COMMENT ON COLUMN public.owlcms_review_requests.uploader_selections IS
    'Explicit direct-upload selections including host_country_code and cleared. NULL means no selections supplied. Independent of the archived competition file and its hashes.';

-- Leaving the shorter overload would make calls with omitted defaults ambiguous.
DROP FUNCTION IF EXISTS public.submit_owlcms_review_request(
    BIGINT, TEXT, TEXT, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID
);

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
    p_uploaded_by             UUID DEFAULT NULL,
    p_uploader_selections     JSONB DEFAULT NULL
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
        base_meet_version, base_payload_hash, uploader_selections
    )
    VALUES (
        p_parent_meet_id, v_request_kind, 'pending',
        p_file_name, p_quarantine_storage_path,
        p_proposed_payload_hash, p_proposed_storage_hash, p_proposed_storage_bytes,
        p_submitter_name, p_submitter_email, p_explanation,
        p_submission_source, p_uploader_ip, p_uploaded_by,
        v_meet.revision_version, v_meet.raw_payload_hash, p_uploader_selections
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

REVOKE ALL ON FUNCTION public.submit_owlcms_review_request(
    BIGINT, TEXT, TEXT, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, JSONB
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_owlcms_review_request(
    BIGINT, TEXT, TEXT, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, JSONB
) TO service_role, postgres;

NOTIFY pgrst, 'reload schema';
COMMIT;
