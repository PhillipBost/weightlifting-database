-- Owner only, on a disposable test database with the review and geography
-- migrations installed. Rows roll back. Identity sequences can still advance.
BEGIN;
DO $test$
DECLARE
    parent public.owlcms_meets%ROWTYPE;
    request public.owlcms_review_requests%ROWTYPE;
    submitted jsonb;
    approval jsonb;
    selection jsonb;
    child_id bigint;
    token text;
    file_text text := '{"competition":{"competitionCity":"3055 Bd Rome, Brossard, QC J4Y 1S9","country":"Canada"}}';
    payload jsonb := file_text::jsonb;
    -- gzip of the exact UTF-8 file above, before parsing or adding selections.
    compressed bytea := decode('1f8b080000000000000aab564acecf2d482dc92cc9cccf53b2aa46e63a6796542a5929191b989a2a38a52804e5e7a6ea283815e517172716a5e828043a2b7899442a18065b2ae92825e797e6951481943b27e625a6242ad5d60200cf198e915b000000','hex');
    file_digest text := encode(sha256(convert_to(file_text,'UTF8')), 'hex');
    storage_digest text := encode(sha256(compressed), 'hex');
    signature regprocedure := 'public.submit_owlcms_review_request(bigint,text,text,text,text,bigint,text,text,text,text,text,uuid,jsonb)'::regprocedure;
    started timestamptz;
    published_count integer;
BEGIN
    IF NOT has_function_privilege('service_role', signature, 'EXECUTE')
       OR has_function_privilege('anon', signature, 'EXECUTE')
       OR has_function_privilege('authenticated', signature, 'EXECUTE')
       OR (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
           AND proname = 'submit_owlcms_review_request') <> 1 THEN
        RAISE EXCEPTION 'Unexpected submission privileges or overloads';
    END IF;
    INSERT INTO public.owlcms_meets (meet_name, status, city, raw_payload, raw_payload_hash)
    VALUES ('Review fixture ' || gen_random_uuid(), 'pending_review', 'Reviewed city', payload, repeat('a',64))
    RETURNING * INTO parent;

    FOREACH selection IN ARRAY ARRAY[
        NULL::jsonb,
        '{"host_country_code":"CAN","cleared":[],"country_id":"002","organizer_id":"42","additional_notes":"keep"}'::jsonb,
        '{"host_country_code":"CAN","cleared":["city"]}'::jsonb,
        '{"host_country_code":"CAN","cleared":["host_subdivision_code"]}'::jsonb
    ] LOOP
        started := clock_timestamp();
        token := gen_random_uuid()::text;
        IF selection IS NULL THEN
            -- Existing callers omit the trailing parameter entirely.
            submitted := public.submit_owlcms_review_request(parent.meet_id, 'sample.json',
                'quarantine/sample', file_digest, storage_digest, octet_length(compressed),
                'Test user', 'user@example.invalid', 'Test separate meet');
        ELSE
            submitted := public.submit_owlcms_review_request(parent.meet_id, 'sample.json',
                'quarantine/sample', file_digest, storage_digest, octet_length(compressed),
                'Test user', 'user@example.invalid', 'Test separate meet',
                p_uploader_selections => selection);
        END IF;
        -- A second submission with different selections must lose the race.
        BEGIN
            PERFORM public.submit_owlcms_review_request(parent.meet_id, 'sample.json',
                'quarantine/sample', file_digest, storage_digest, octet_length(compressed),
                'Other user', 'other@example.invalid', 'Duplicate request',
                p_uploader_selections => '{"host_country_code":"USA","cleared":["venue"]}'::jsonb);
            RAISE EXCEPTION 'Duplicate pending request accepted';
        EXCEPTION WHEN unique_violation THEN
            IF SQLERRM NOT LIKE '%uq_owlcms_review_pending%' THEN RAISE; END IF;
        END;
        SELECT * INTO STRICT request FROM public.owlcms_review_requests
        WHERE request_id = (submitted->>'request_id')::uuid;
        IF request.uploader_selections IS DISTINCT FROM selection
           OR request.base_payload_hash IS DISTINCT FROM parent.raw_payload_hash
           OR request.base_meet_version <> parent.revision_version
           OR request.proposed_payload_hash IS DISTINCT FROM file_digest
           OR request.proposed_storage_hash IS DISTINCT FROM storage_digest
           OR request.proposed_storage_bytes IS DISTINCT FROM octet_length(compressed)
           OR request.request_kind <> 'revision' THEN
            RAISE EXCEPTION 'Review submission changed request evidence';
        END IF;

        -- Simulate the server staging the child from the retrieved request.
        INSERT INTO public.owlcms_meets (meet_name, status, raw_payload, raw_payload_hash, uploader_selections,
            host_country_code, city)
        VALUES ('Child ' || token, 'pending_review', payload, request.proposed_payload_hash, request.uploader_selections,
            coalesce(request.uploader_selections->>'host_country_code','CAN'),
            CASE WHEN request.uploader_selections->'cleared' ? 'city' THEN NULL ELSE 'Brossard' END)
        RETURNING meet_id INTO child_id;
        BEGIN
            PERFORM public.approve_owlcms_review_as_separate_meet(request.request_id,
                parent.revision_version + 1, request.proposed_payload_hash, token, 'tester', child_id);
            RAISE EXCEPTION 'Stale version accepted';
        EXCEPTION WHEN raise_exception THEN
            IF SQLERRM NOT LIKE 'STALE_PREVIEW:%' THEN RAISE; END IF;
        END;
        BEGIN
            PERFORM public.approve_owlcms_review_as_separate_meet(request.request_id,
                parent.revision_version, repeat('d',64), token, 'tester', child_id);
            RAISE EXCEPTION 'Incorrect file hash accepted';
        EXCEPTION WHEN raise_exception THEN
            IF SQLERRM NOT LIKE 'FILE_HASH_MISMATCH:%' THEN RAISE; END IF;
        END;
        approval := public.approve_owlcms_review_as_separate_meet(request.request_id,
            parent.revision_version, request.proposed_payload_hash, token, 'tester', child_id);
        IF approval->>'status' IS DISTINCT FROM 'approved' THEN RAISE EXCEPTION 'Approval failed'; END IF;
        -- Simulate the guarded publishSeparate update, then replay the same key.
        UPDATE public.owlcms_meets SET status = 'published', raw_storage_path = 'test/' || token,
            raw_storage_hash = request.proposed_storage_hash, raw_storage_bytes = request.proposed_storage_bytes
        WHERE meet_id = child_id AND status = 'pending_review' AND raw_payload_hash = file_digest;
        IF NOT FOUND THEN RAISE EXCEPTION 'Child was not staged for publication'; END IF;
        approval := public.approve_owlcms_review_as_separate_meet(request.request_id,
            parent.revision_version, request.proposed_payload_hash, token, 'tester', child_id);
        UPDATE public.owlcms_meets SET status = 'published'
        WHERE meet_id = (approval->>'created_meet_id')::bigint AND status = 'pending_review'
            AND raw_payload_hash = file_digest;
        IF FOUND THEN RAISE EXCEPTION 'Replay published a second time'; END IF;
        SELECT count(*) INTO published_count FROM public.owlcms_meets
        WHERE meet_name = 'Child ' || token AND status = 'published';
        IF approval->>'idempotent_replay' IS DISTINCT FROM 'true'
           OR (approval->>'created_meet_id')::bigint IS DISTINCT FROM child_id
           OR NOT EXISTS (SELECT FROM public.owlcms_review_requests r WHERE r.request_id = request.request_id
                AND r.uploader_selections IS NOT DISTINCT FROM selection AND r.status = 'approved'
                AND r.created_meet_id = child_id AND r.proposed_payload_hash = file_digest
                AND r.proposed_storage_hash = storage_digest)
           OR published_count <> 1
           OR NOT EXISTS (SELECT FROM public.owlcms_meets WHERE meet_id = child_id
                AND uploader_selections IS NOT DISTINCT FROM selection AND raw_payload = payload
                AND raw_payload_hash = file_digest AND raw_storage_hash = storage_digest
                AND raw_storage_bytes = octet_length(compressed) AND host_country_code = 'CAN'
                AND city IS NOT DISTINCT FROM (CASE WHEN selection->'cleared' ? 'city' THEN NULL ELSE 'Brossard' END))
           OR (SELECT count(*) FROM public.owlcms_review_audit a WHERE a.request_id = request.request_id
                AND a.action = 'approved_separate') <> 1 THEN
            RAISE EXCEPTION 'Approval replay changed evidence or duplicated approval';
        END IF;
        RAISE NOTICE 'Rollback fixture meet %, elapsed % milliseconds', child_id,
            round(extract(epoch FROM clock_timestamp() - started) * 1000, 2);
    END LOOP;
    IF NOT EXISTS (SELECT FROM public.owlcms_meets WHERE meet_id = parent.meet_id
        AND city = 'Reviewed city' AND revision_version = parent.revision_version
        AND raw_payload = payload AND raw_payload_hash = parent.raw_payload_hash) THEN
        RAISE EXCEPTION 'Parent changed';
    END IF;
    FOREACH selection IN ARRAY ARRAY['[]'::jsonb, '{"host_country_code":1}'::jsonb,
        '{"cleared":"city"}'::jsonb, '{"cleared":[null]}'::jsonb] LOOP
        BEGIN
            PERFORM public.submit_owlcms_review_request(parent.meet_id, 'sample.json',
                'quarantine/sample', repeat('b',64), repeat('c',64), 123,
                'Test user', 'user@example.invalid', 'Test invalid selection',
                p_uploader_selections => selection);
            RAISE EXCEPTION 'Invalid selections accepted';
        EXCEPTION WHEN check_violation THEN NULL;
        END;
    END LOOP;
END;
$test$;
ROLLBACK;
