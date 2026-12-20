-- Owner-run integration test for a disposable database with the migration applied.
-- It requires an existing administrator and the federation registry entries.
-- Do not run against production: sequences are not rolled back.
BEGIN;

CREATE FUNCTION public.alias_review_test_fail_ticket_update()
RETURNS TRIGGER LANGUAGE plpgsql AS $function$
BEGIN
    IF NEW.page_entity_id = 'rollback-fixture' AND NEW.status = 'resolved' THEN
        RAISE EXCEPTION 'intentional alias test failure';
    END IF;
    RETURN NEW;
END;
$function$;

CREATE TRIGGER trigger_alias_test_ticket_failure
    BEFORE UPDATE ON public.issue_tickets
    FOR EACH ROW EXECUTE FUNCTION public.alias_review_test_fail_ticket_update();

DO $test$
DECLARE
    v_admin UUID;
    v_usaw_fed UUID;
    v_iwf_fed UUID;
    v_owlcms_fed UUID;
    v_usaw1 BIGINT;
    v_usaw2 BIGINT;
    v_usaw3 BIGINT;
    v_iwf1 BIGINT;
    v_iwf2 BIGINT;
    v_alias1 UUID;
    v_alias2 UUID;
    v_unrelated UUID;
    v_relinked UUID;
    v_ticket UUID;
    v_profile_ticket UUID;
    v_mixed_ticket UUID;
    v_unresolved_ticket UUID;
    v_rollback_ticket UUID;
    v_item UUID;
    v_review TEXT;
    v_mixed_review TEXT;
    v_evidence JSONB;
    v_res JSONB;
    v_failed BOOLEAN := false;
BEGIN
    SELECT id INTO v_admin FROM public.profiles WHERE role = 'admin' LIMIT 1;
    SELECT id INTO v_usaw_fed FROM public.federation_registry WHERE upper(short_code) = 'USAW';
    SELECT id INTO v_iwf_fed FROM public.federation_registry WHERE upper(short_code) = 'IWF';
    SELECT id INTO v_owlcms_fed FROM public.federation_registry WHERE upper(short_code) = 'OWLCMS';
    IF v_admin IS NULL OR NOT public.is_admin(v_admin)
       OR v_usaw_fed IS NULL OR v_iwf_fed IS NULL OR v_owlcms_fed IS NULL THEN
        RAISE EXCEPTION 'A valid administrator and all three federation registry entries are required';
    END IF;
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);

    INSERT INTO public.usaw_lifters (athlete_name) VALUES ('Alias Test One') RETURNING lifter_id INTO v_usaw1;
    INSERT INTO public.usaw_lifters (athlete_name) VALUES ('Alias Test Two') RETURNING lifter_id INTO v_usaw2;
    INSERT INTO public.usaw_lifters (athlete_name) VALUES ('Alias Test Three') RETURNING lifter_id INTO v_usaw3;
    INSERT INTO public.iwf_lifters (athlete_name) VALUES ('Alias Test Bridge') RETURNING db_lifter_id INTO v_iwf1;
    INSERT INTO public.iwf_lifters (athlete_name) VALUES ('Alias Test Unrelated') RETURNING db_lifter_id INTO v_iwf2;

    INSERT INTO public.athlete_aliases (usaw_lifter_id, iwf_db_lifter_id)
        VALUES (v_usaw1, v_iwf1) RETURNING id INTO v_alias1;
    INSERT INTO public.athlete_aliases (usaw_lifter_id, iwf_db_lifter_id, manual_override)
        VALUES (v_usaw2, v_iwf1, true) RETURNING id INTO v_alias2;
    INSERT INTO public.athlete_aliases (usaw_lifter_id, iwf_db_lifter_id)
        VALUES (v_usaw3, v_iwf2) RETURNING id INTO v_unrelated;

    INSERT INTO public.athlete_linking_evaluations (
        source_federation_id, source_athlete_id, target_federation_id,
        target_athlete_id, status, algorithm_version
    ) VALUES
        (v_usaw_fed, v_usaw1, v_iwf_fed, v_iwf1, 'MATCHED', 'alias-test'),
        (v_usaw_fed, v_usaw1, v_owlcms_fed, v_iwf1, 'MATCHED', 'alias-test');

    -- 1. Automatic USAW transitive collision is blocked and staged with snapshot + linker provenance
    INSERT INTO public.athlete_aliases (usaw_lifter_id, iwf_db_lifter_id)
        VALUES (v_usaw3, v_iwf1);
    SELECT evidence INTO v_evidence FROM public.admin_review_queue
    WHERE category = 'usaw_transitive_collision'
      AND candidate_entity_id = v_usaw3 AND status = 'PENDING'
    ORDER BY created_at DESC LIMIT 1;
    IF v_evidence IS NULL OR jsonb_array_length(v_evidence->'usaw_profiles') < 2
       OR jsonb_array_length(v_evidence->'alias_edges') < 2
       OR v_evidence->>'proposing_linker' IS NULL
       OR EXISTS (SELECT 1 FROM public.athlete_aliases WHERE usaw_lifter_id = v_usaw3 AND iwf_db_lifter_id = v_iwf1) THEN
        RAISE EXCEPTION 'Collision staging did not capture the graph, provenance, or block the incoming edge';
    END IF;

    -- 2. External-profile-link combined-athlete report stages alias_decouple_review
    INSERT INTO public.issue_tickets (lookup_token_hash, page_data_source, page_entity_type, page_entity_id, page_url)
    VALUES (gen_random_uuid()::text || gen_random_uuid()::text, 'usaw', 'athlete', v_usaw1::text, '/athlete/test')
    RETURNING id INTO v_ticket;
    INSERT INTO public.issue_ticket_items (
        ticket_id, target_data_source, target_entity_type, target_entity_id, issue_category, target_snapshot
    ) VALUES (
        v_ticket, 'usaw', 'external_profile_link', 'test-profile', 'combined_same_name_athletes',
        jsonb_build_object('lifter_id', v_usaw1, 'internal_id', 'test-profile', 'url', 'https://example.test/profile')
    ) RETURNING id INTO v_item;
    SELECT id::text, evidence INTO v_review, v_evidence FROM public.admin_review_queue
    WHERE category = 'alias_decouple_review' AND evidence->>'issue_ticket_item_id' = v_item::text;
    IF v_review IS NULL OR jsonb_array_length(v_evidence->'usaw_profiles') <> 2
       OR jsonb_array_length(v_evidence->'alias_edges') <> 2 THEN
        RAISE EXCEPTION 'Reported external_profile_link did not stage the complete connected graph';
    END IF;

    -- 3. Profile-level combined-athlete report (u-<lifter_id>) also stages alias_decouple_review
    INSERT INTO public.issue_tickets (lookup_token_hash, page_data_source, page_entity_type, page_entity_id, page_url)
    VALUES (gen_random_uuid()::text || gen_random_uuid()::text, 'usaw', 'athlete', 'u-' || v_usaw1::text, '/athlete/u-test')
    RETURNING id INTO v_profile_ticket;
    INSERT INTO public.issue_ticket_items (
        ticket_id, target_data_source, target_entity_type, target_entity_id, issue_category, target_snapshot
    ) VALUES (
        v_profile_ticket, 'usaw', 'athlete_profile', 'u-' || v_usaw1::text, 'combined_same_name_athletes', '{}'::jsonb
    ) RETURNING id INTO v_item;
    IF NOT EXISTS (
        SELECT 1 FROM public.admin_review_queue
        WHERE category = 'alias_decouple_review'
          AND primary_entity_id = v_usaw1
          AND evidence->>'issue_ticket_item_id' = v_item::text
    ) THEN
        RAISE EXCEPTION 'Profile-level combined_same_name_athletes report was not staged via u-<lifter_id>';
    END IF;

    -- 4. Non-admin caller rejected
    BEGIN
        PERFORM public.resolve_alias_review(v_review, 'APPROVE_SEPARATION', v_alias1, 'Unauthorized', gen_random_uuid());
    EXCEPTION WHEN insufficient_privilege THEN
        v_failed := true;
    END;
    IF NOT v_failed OR (SELECT status FROM public.admin_review_queue WHERE id::text = v_review) <> 'PENDING' THEN
        RAISE EXCEPTION 'A non-administrator resolved the review';
    END IF;

    -- 5. Unstaged edge rejected
    v_failed := false;
    BEGIN
        PERFORM public.resolve_alias_review(v_review, 'APPROVE_SEPARATION', v_unrelated, 'Invalid edge', v_admin);
    EXCEPTION WHEN check_violation THEN
        v_failed := true;
    END;
    IF NOT v_failed OR NOT EXISTS (SELECT 1 FROM public.athlete_aliases WHERE id = v_unrelated)
       OR (SELECT status FROM public.admin_review_queue WHERE id::text = v_review) <> 'PENDING' THEN
        RAISE EXCEPTION 'An unstaged edge was accepted or changed review state';
    END IF;

    -- 6. APPROVE_SEPARATION separates only selected edge, blacklists evaluation, resolves ticket, queues shards
    v_res := public.resolve_alias_review(v_review, 'APPROVE_SEPARATION', v_alias1, 'Incorrect identity link', v_admin);
    IF (v_res->>'success')::boolean IS NOT true
       OR (v_res->>'ticket_status') <> 'resolved'
       OR EXISTS (SELECT 1 FROM public.athlete_aliases WHERE id = v_alias1)
       OR NOT EXISTS (SELECT 1 FROM public.athlete_aliases WHERE id = v_alias2)
       OR NOT EXISTS (SELECT 1 FROM public.athlete_aliases WHERE id = v_unrelated)
       OR (SELECT status FROM public.issue_tickets WHERE id = v_ticket) <> 'resolved'
       OR NOT EXISTS (
           SELECT 1 FROM public.athlete_linking_evaluations
           WHERE source_federation_id = v_usaw_fed AND source_athlete_id = v_usaw1
             AND target_federation_id = v_iwf_fed AND is_blacklisted
             AND evidence_breakdown->'rejected_candidate_ids' @> to_jsonb(ARRAY[v_iwf1])
       )
       OR EXISTS (
           SELECT 1 FROM public.athlete_linking_evaluations
           WHERE source_federation_id = v_usaw_fed AND source_athlete_id = v_usaw1
             AND target_federation_id = v_owlcms_fed AND is_blacklisted
       )
       OR NOT EXISTS (SELECT 1 FROM public.athlete_shard_queue WHERE federation = 'usaw' AND entity_id = v_usaw2) THEN
        RAISE EXCEPTION 'Separation did not preserve unrelated edges, evaluations, or affected shard work';
    END IF;

    -- 7. Automatic re-insert of rejected pair is blocked; explicit admin manual_override = true un-rejects
    v_failed := false;
    BEGIN
        INSERT INTO public.athlete_aliases (usaw_lifter_id, iwf_db_lifter_id, manual_override)
        VALUES (v_usaw1, v_iwf1, false);
    EXCEPTION WHEN check_violation THEN
        v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'Automatic re-insert of rejected edge was not blocked'; END IF;

    INSERT INTO public.athlete_aliases (usaw_lifter_id, iwf_db_lifter_id, manual_override)
    VALUES (v_usaw1, v_iwf1, true) RETURNING id INTO v_relinked;
    IF v_relinked IS NULL THEN
        RAISE EXCEPTION 'Explicit admin manual_override did not un-reject previously rejected edge';
    END IF;
    DELETE FROM public.athlete_aliases WHERE id = v_relinked;

    -- 8. Rollback safety when ticket update fails
    INSERT INTO public.issue_tickets (lookup_token_hash, page_data_source, page_entity_type, page_entity_id, page_url)
    VALUES (gen_random_uuid()::text || gen_random_uuid()::text, 'usaw', 'athlete', 'rollback-fixture', '/athlete/test')
    RETURNING id INTO v_rollback_ticket;
    INSERT INTO public.issue_ticket_items (
        ticket_id, target_data_source, target_entity_type, target_entity_id, issue_category, target_snapshot
    ) VALUES (
        v_rollback_ticket, 'usaw', 'external_profile_link', 'rollback-profile', 'combined_same_name_athletes',
        jsonb_build_object('lifter_id', v_usaw3, 'internal_id', 'rollback-profile')
    ) RETURNING id INTO v_item;
    SELECT id::text INTO v_review FROM public.admin_review_queue
    WHERE category = 'alias_decouple_review' AND evidence->>'issue_ticket_item_id' = v_item::text;
    v_failed := false;
    BEGIN
        PERFORM public.resolve_alias_review(v_review, 'APPROVE_SEPARATION', v_unrelated, 'Rollback test', v_admin);
    EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'intentional alias test failure' THEN RAISE; END IF;
        v_failed := true;
    END;
    IF NOT v_failed OR NOT EXISTS (SELECT 1 FROM public.athlete_aliases WHERE id = v_unrelated)
       OR EXISTS (
           SELECT 1 FROM public.rejected_athlete_aliases
           WHERE federation_a = 'iwf' AND entity_id_a = v_iwf2
             AND federation_b = 'usaw' AND entity_id_b = v_usaw3
       )
       OR (SELECT status FROM public.admin_review_queue WHERE id::text = v_review) <> 'PENDING'
       OR (SELECT status FROM public.issue_tickets WHERE id = v_rollback_ticket) <> 'open' THEN
        RAISE EXCEPTION 'A failed ticket update did not roll back separation';
    END IF;

    -- 9. VERIFY_NO_CHANGE leaves aliases untouched and keeps mixed tickets under_review
    INSERT INTO public.issue_tickets (lookup_token_hash, page_data_source, page_entity_type, page_entity_id, page_url)
    VALUES (gen_random_uuid()::text || gen_random_uuid()::text, 'usaw', 'athlete', v_usaw2::text, '/athlete/test')
    RETURNING id INTO v_mixed_ticket;
    INSERT INTO public.issue_ticket_items (
        ticket_id, target_data_source, target_entity_type, target_entity_id, issue_category, target_snapshot
    ) VALUES (
        v_mixed_ticket, 'usaw', 'external_profile_link', 'another-profile', 'combined_same_name_athletes',
        jsonb_build_object('lifter_id', v_usaw2, 'internal_id', 'another-profile')
    ) RETURNING id INTO v_item;
    INSERT INTO public.issue_ticket_items (ticket_id, target_data_source, target_entity_type, issue_category)
    VALUES (v_mixed_ticket, 'usaw', 'athlete_name', 'name_spelling');
    SELECT id::text INTO v_mixed_review FROM public.admin_review_queue
    WHERE category = 'alias_decouple_review' AND evidence->>'issue_ticket_item_id' = v_item::text;
    PERFORM public.resolve_alias_review(v_mixed_review, 'VERIFY_NO_CHANGE', NULL, 'Verified', v_admin);
    IF NOT EXISTS (SELECT 1 FROM public.athlete_aliases WHERE id = v_alias2)
       OR (SELECT status FROM public.issue_tickets WHERE id = v_mixed_ticket) <> 'under_review' THEN
        RAISE EXCEPTION 'No-change resolution modified an alias or closed a mixed ticket';
    END IF;

    -- 10. Unresolved report stages safely with NULL primary_entity_id
    INSERT INTO public.issue_tickets (lookup_token_hash, page_data_source, page_entity_type, page_entity_id, page_url)
    VALUES (gen_random_uuid()::text || gen_random_uuid()::text, 'usaw', 'athlete', 'unresolved', '/athlete/test')
    RETURNING id INTO v_unresolved_ticket;
    INSERT INTO public.issue_ticket_items (
        ticket_id, target_data_source, target_entity_type, target_entity_id, issue_category, target_snapshot
    ) VALUES (
        v_unresolved_ticket, 'usaw', 'external_profile_link', 'unknown-profile',
        'combined_same_name_athletes', '{"internal_id":"unknown-profile"}'::jsonb
    ) RETURNING id INTO v_item;
    IF NOT EXISTS (
        SELECT 1 FROM public.admin_review_queue
        WHERE category = 'alias_decouple_review' AND primary_entity_id IS NULL
          AND evidence->>'issue_ticket_item_id' = v_item::text
          AND evidence->>'identity_unresolved' = 'true'
          AND evidence->'alias_edges' = '[]'::jsonb
    ) THEN
        RAISE EXCEPTION 'Unresolved report was not safely staged';
    END IF;

    -- 11. Shared membership_number stages a deduplicated PENDING shared_membership_number alert
    UPDATE public.usaw_lifters SET membership_number = 99999901, internal_id = 888801 WHERE lifter_id = v_usaw1;
    UPDATE public.usaw_lifters SET membership_number = 99999901, internal_id = 888802 WHERE lifter_id = v_usaw2;
    IF NOT EXISTS (
        SELECT 1 FROM public.admin_review_queue
        WHERE category = 'shared_membership_number'
          AND status = 'PENDING'
          AND evidence->>'membership_number' = '99999901'
    ) THEN
        RAISE EXCEPTION 'Shared membership_number did not stage a shared_membership_number alert';
    END IF;

    -- 12. Manual IWF alias_decouple_review snapshots connected graph and resolves non-combined_same_name_athletes ticket item
    INSERT INTO public.issue_tickets (lookup_token_hash, page_data_source, page_entity_type, page_entity_id, page_url)
    VALUES (gen_random_uuid()::text || gen_random_uuid()::text, 'iwf', 'athlete', v_iwf2::text, '/athlete/iwf-test')
    RETURNING id INTO v_ticket;
    INSERT INTO public.issue_ticket_items (
        ticket_id, target_data_source, target_entity_type, target_entity_id, issue_category
    ) VALUES (
        v_ticket, 'iwf', 'athlete_profile', v_iwf2::text, 'other'
    ) RETURNING id INTO v_item;
    INSERT INTO public.admin_review_queue (
        category, title, status, primary_entity_type, primary_entity_id, evidence
    ) VALUES (
        'alias_decouple_review',
        'Manual IWF alias review',
        'PENDING',
        'iwf_lifters',
        v_iwf2,
        jsonb_build_object(
            'issue_ticket_id', v_ticket,
            'issue_ticket_item_id', v_item,
            'source_type', 'user_report',
            'staged_by', v_admin
        )
    ) RETURNING id::text, evidence INTO v_review, v_evidence;
    IF jsonb_array_length(v_evidence->'alias_edges') <> 1
       OR (v_evidence->'alias_edges'->0->>'alias_id') <> v_unrelated::text
       OR jsonb_array_length(v_evidence->'usaw_profiles') <> 1 THEN
        RAISE EXCEPTION 'IWF-seeded alias_decouple_review did not snapshot the connected alias graph';
    END IF;
    v_res := public.resolve_alias_review(v_review, 'VERIFY_NO_CHANGE', NULL, 'Verified IWF link', v_admin);
    IF (v_res->>'success')::boolean IS NOT true
       OR (v_res->>'ticket_status') <> 'verified_no_change'
       OR (SELECT status FROM public.issue_tickets WHERE id = v_ticket) <> 'verified_no_change' THEN
        RAISE EXCEPTION 'Manual IWF alias_decouple_review did not resolve linked non-combined_same_name_athletes ticket';
    END IF;

    -- 13. Standalone manual alias_decouple_review without ticket keys resolves cleanly
    INSERT INTO public.admin_review_queue (
        category, title, status, primary_entity_type, primary_entity_id, evidence
    ) VALUES (
        'alias_decouple_review',
        'Standalone IWF alias review',
        'PENDING',
        'iwf_lifters',
        v_iwf1,
        jsonb_build_object('staged_by', v_admin)
    ) RETURNING id::text, evidence INTO v_review, v_evidence;
    IF jsonb_array_length(v_evidence->'alias_edges') <> 1
       OR (v_evidence->'alias_edges'->0->>'alias_id') <> v_alias2::text THEN
        RAISE EXCEPTION 'Standalone IWF alias_decouple_review did not snapshot connected edges';
    END IF;
    v_res := public.resolve_alias_review(v_review, 'VERIFY_NO_CHANGE', NULL, 'Verified standalone', v_admin);
    IF (v_res->>'success')::boolean IS NOT true
       OR (v_res->>'ticket_status') IS NOT NULL THEN
        RAISE EXCEPTION 'Standalone alias_decouple_review did not resolve without a linked ticket';
    END IF;

    -- 14. Multi-link atomic separation + enriched iwf_profiles/owlcms_profiles snapshot + rollback on invalid sibling edge
    DECLARE
        v_owl1 BIGINT;
        v_multi_alias1 UUID;
        v_multi_alias2 UUID;
        v_multi_review TEXT;
    BEGIN
        INSERT INTO public.owlcms_lifters (athlete_name, gender, birth_year, club_name)
        VALUES ('Alias Test OWLCMS', 'M', 1998, 'Test Club')
        RETURNING lifter_id INTO v_owl1;

        INSERT INTO public.athlete_aliases (usaw_lifter_id, owlcms_lifter_id)
        VALUES (v_usaw2, v_owl1) RETURNING id INTO v_multi_alias1;
        INSERT INTO public.athlete_aliases (iwf_db_lifter_id, owlcms_lifter_id)
        VALUES (v_iwf1, v_owl1) RETURNING id INTO v_multi_alias2;

        INSERT INTO public.admin_review_queue (
            category, title, status, primary_entity_type, primary_entity_id, evidence
        ) VALUES (
            'alias_decouple_review',
            'Multi-link cycle separation',
            'PENDING',
            'owlcms_lifters',
            v_owl1,
            jsonb_build_object('staged_by', v_admin)
        ) RETURNING id::text, evidence INTO v_multi_review, v_evidence;

        IF jsonb_array_length(v_evidence->'iwf_profiles') < 1
           OR jsonb_array_length(v_evidence->'owlcms_profiles') <> 1
           OR (v_evidence->'owlcms_profiles'->0->>'club_name') <> 'Test Club' THEN
            RAISE EXCEPTION 'Snapshot did not enrich iwf_profiles and owlcms_profiles';
        END IF;

        -- Mixed valid + unstaged alias ID must fail atomically with zero partial deletions
        v_failed := false;
        BEGIN
            PERFORM public.resolve_alias_review(
                v_multi_review,
                'APPROVE_SEPARATION',
                NULL,
                'Should roll back',
                v_admin,
                ARRAY[v_multi_alias1, v_unrelated]
            );
        EXCEPTION WHEN check_violation THEN
            v_failed := true;
        END;
        IF NOT v_failed
           OR NOT EXISTS (SELECT 1 FROM public.athlete_aliases WHERE id = v_multi_alias1)
           OR (SELECT status FROM public.admin_review_queue WHERE id::text = v_multi_review) <> 'PENDING' THEN
            RAISE EXCEPTION 'Invalid multi-link selection caused partial deletion or status change';
        END IF;

        -- Atomic multi-link separation removes both edges and deduplicates affected entities
        v_res := public.resolve_alias_review(
            v_multi_review,
            'APPROVE_SEPARATION',
            NULL,
            'Sever tangled cycle',
            v_admin,
            ARRAY[v_multi_alias1, v_multi_alias2]
        );
        IF (v_res->>'success')::boolean IS NOT true
           OR (v_res->>'removed_count')::INTEGER <> 2
           OR jsonb_array_length(v_res->'removed_aliases') <> 2
           OR (v_res->'removed_alias') <> 'null'::jsonb
           OR EXISTS (SELECT 1 FROM public.athlete_aliases WHERE id IN (v_multi_alias1, v_multi_alias2))
           OR NOT EXISTS (
               SELECT 1 FROM public.rejected_athlete_aliases
               WHERE federation_a = 'owlcms' AND entity_id_a = v_owl1
                 AND federation_b = 'usaw' AND entity_id_b = v_usaw2
           )
           OR NOT EXISTS (
               SELECT 1 FROM public.rejected_athlete_aliases
               WHERE federation_a = 'iwf' AND entity_id_a = v_iwf1
                 AND federation_b = 'owlcms' AND entity_id_b = v_owl1
           ) THEN
            RAISE EXCEPTION 'Multi-link separation did not atomically remove both aliases and record rejections';
        END IF;
    END;

    -- 15. VERIFY_NO_CHANGE succeeds on already-closed or missing linked ticket; APPROVE_SEPARATION still requires open ticket
    DECLARE
        v_closed_ticket UUID;
        v_closed_item UUID;
        v_closed_review TEXT;
        v_closed_sep_review TEXT;
        v_missing_review TEXT;
        v_closed_resolved_at TIMESTAMPTZ;
        v_closed_note TEXT := 'Previously resolved by admin';
    BEGIN
        INSERT INTO public.issue_tickets (
            lookup_token_hash, page_data_source, page_entity_type, page_entity_id, page_url,
            status, resolved_at, resolved_by_user_id, public_resolution_note
        ) VALUES (
            encode(gen_random_bytes(16), 'hex'), 'usaw', 'athlete', v_usaw1::text, 'https://example.test/closed',
            'resolved', now() - interval '1 hour', v_admin, v_closed_note
        ) RETURNING id, resolved_at INTO v_closed_ticket, v_closed_resolved_at;

        INSERT INTO public.issue_ticket_items (
            ticket_id, target_data_source, target_entity_type, target_entity_id, issue_category
        ) VALUES (
            v_closed_ticket, 'usaw', 'athlete_profile', v_usaw1::text, 'combined_same_name_athletes'
        ) RETURNING id INTO v_closed_item;

        INSERT INTO public.admin_review_queue (
            category, title, status, primary_entity_type, primary_entity_id, evidence
        ) VALUES (
            'alias_decouple_review',
            'Closed ticket VERIFY_NO_CHANGE cleanup',
            'PENDING',
            'usaw_lifters',
            v_usaw1,
            jsonb_build_object(
                'issue_ticket_id', v_closed_ticket::text,
                'issue_ticket_item_id', v_closed_item::text
            )
        ) RETURNING id::text INTO v_closed_review;

        v_res := public.resolve_alias_review(
            v_closed_review, 'VERIFY_NO_CHANGE', NULL, 'Closing stale review', v_admin
        );
        IF (v_res->>'success')::boolean IS NOT true
           OR (v_res->>'ticket_status') <> 'resolved'
           OR (SELECT status FROM public.admin_review_queue WHERE id::text = v_closed_review) <> 'RESOLVED'
           OR (SELECT evidence->'alias_resolution'->>'ticket_update_skipped' FROM public.admin_review_queue WHERE id::text = v_closed_review) <> 'true'
           OR (SELECT status FROM public.issue_tickets WHERE id = v_closed_ticket) <> 'resolved'
           OR (SELECT resolved_at FROM public.issue_tickets WHERE id = v_closed_ticket) <> v_closed_resolved_at
           OR (SELECT public_resolution_note FROM public.issue_tickets WHERE id = v_closed_ticket) <> v_closed_note THEN
            RAISE EXCEPTION 'VERIFY_NO_CHANGE on closed ticket did not preserve ticket state or resolve review';
        END IF;

        -- Missing linked ticket/item: VERIFY_NO_CHANGE succeeds with ticket_status NULL
        INSERT INTO public.admin_review_queue (
            category, title, status, primary_entity_type, primary_entity_id, evidence
        ) VALUES (
            'alias_decouple_review',
            'Missing ticket VERIFY_NO_CHANGE cleanup',
            'PENDING',
            'usaw_lifters',
            v_usaw1,
            jsonb_build_object(
                'issue_ticket_id', gen_random_uuid()::text,
                'issue_ticket_item_id', gen_random_uuid()::text
            )
        ) RETURNING id::text INTO v_missing_review;

        v_res := public.resolve_alias_review(
            v_missing_review, 'VERIFY_NO_CHANGE', NULL, 'Closing orphaned review', v_admin
        );
        IF (v_res->>'success')::boolean IS NOT true
           OR (v_res->>'ticket_status') IS NOT NULL
           OR (SELECT status FROM public.admin_review_queue WHERE id::text = v_missing_review) <> 'RESOLVED'
           OR (SELECT evidence->'alias_resolution'->>'ticket_update_skipped' FROM public.admin_review_queue WHERE id::text = v_missing_review) <> 'true' THEN
            RAISE EXCEPTION 'VERIFY_NO_CHANGE on missing ticket did not resolve review cleanly';
        END IF;

        -- APPROVE_SEPARATION must still reject already-closed linked tickets
        INSERT INTO public.admin_review_queue (
            category, title, status, primary_entity_type, primary_entity_id, evidence
        ) VALUES (
            'alias_decouple_review',
            'Closed ticket APPROVE_SEPARATION rejected',
            'PENDING',
            'usaw_lifters',
            v_usaw1,
            jsonb_build_object(
                'issue_ticket_id', v_closed_ticket::text,
                'issue_ticket_item_id', v_closed_item::text
            )
        ) RETURNING id::text INTO v_closed_sep_review;

        v_failed := false;
        BEGIN
            PERFORM public.resolve_alias_review(
                v_closed_sep_review, 'APPROVE_SEPARATION', v_alias1, 'Should be blocked', v_admin
            );
        EXCEPTION WHEN check_violation THEN
            v_failed := true;
        END;
        IF NOT v_failed
           OR (SELECT status FROM public.admin_review_queue WHERE id::text = v_closed_sep_review) <> 'PENDING' THEN
            RAISE EXCEPTION 'APPROVE_SEPARATION unexpectedly succeeded on a closed ticket';
        END IF;
    END;
END;
$test$;

ROLLBACK;
