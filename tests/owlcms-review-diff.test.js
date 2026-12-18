const {
    buildReviewPreview,
    buildApplyMutations,
    isTotalInconsistentWithAttempts
} = require('../scripts/production/lib/owlcms-review-diff.js');

describe('owlcms-review-diff', () => {
    const parentMeet = { meet_id: 412, revision_version: 1 };

    const existingLifters = [
        {
            lifter_id: 77,
            athlete_name: 'Jane Doe',
            gender: 'F',
            birth_year: 1995,
            exact_birth_date: '1995-01-01',
            membership_number: '10001',
            club_name: null,
            country_code: 'USA'
        },
        {
            lifter_id: 78,
            athlete_name: 'John Smith',
            gender: 'M',
            birth_year: 1992,
            exact_birth_date: '1992-06-15',
            membership_number: '10002',
            club_name: 'Iron Club',
            country_code: 'USA'
        },
        {
            lifter_id: 91,
            athlete_name: 'Pat Kim',
            gender: 'F',
            birth_year: 1998,
            exact_birth_date: '1998-03-10',
            membership_number: '10003',
            club_name: 'Metro WLC',
            country_code: 'USA'
        }
    ];

    const existingResults = [
        {
            result_id: 901,
            meet_id: 412,
            lifter_id: 77,
            category: 'W64',
            body_weight_kg: 63.5,
            scale_weight_kg: null,
            session_name: 'A',
            snatch_1: 80,
            snatch_2: 83,
            snatch_3: -85,
            best_snatch: 83,
            cj_1: 100,
            cj_2: 105,
            cj_3: -108,
            best_cj: 105,
            total: 188,
            eligible_for_individual_ranking: true,
            ranking_status_reason: null
        },
        {
            result_id: 902,
            meet_id: 412,
            lifter_id: 78,
            category: 'M89',
            body_weight_kg: 88.2,
            scale_weight_kg: null,
            session_name: 'A',
            snatch_1: 105,
            snatch_2: 110,
            snatch_3: -112,
            best_snatch: 110,
            cj_1: 135,
            cj_2: 140,
            cj_3: -145,
            best_cj: 140,
            total: 250,
            eligible_for_individual_ranking: true,
            ranking_status_reason: null
        },
        {
            result_id: 915,
            meet_id: 412,
            lifter_id: 91,
            category: 'W71',
            body_weight_kg: 70.1,
            scale_weight_kg: null,
            session_name: 'B',
            snatch_1: 75,
            snatch_2: 78,
            snatch_3: 80,
            best_snatch: 80,
            cj_1: 95,
            cj_2: 100,
            cj_3: 102,
            best_cj: 102,
            total: 182,
            eligible_for_individual_ranking: true,
            ranking_status_reason: null
        }
    ];

    test('distinguishes metadata backfills, result corrections, added athletes, and omissions without deleting omissions', () => {
        const proposedPayload = {
            athletes: [
                // Jane Doe: metadata backfill only (club_name + non-Jan-1 DOB)
                {
                    key: 'ath_1',
                    firstName: 'Jane',
                    lastName: 'Doe',
                    gender: 'F',
                    isoBirthDate: '1995-04-20',
                    membership: '10001',
                    club: 'Apex WLC',
                    categoryCode: 'W64',
                    bodyWeight: 63.5,
                    sessionName: 'A',
                    snatch1ActualLift: 80,
                    snatch2ActualLift: 83,
                    snatch3ActualLift: -85,
                    bestSnatch: 83,
                    cleanJerk1ActualLift: 100,
                    cleanJerk2ActualLift: 105,
                    cleanJerk3ActualLift: -108,
                    bestCleanJerk: 105,
                    total: 188
                },
                // John Smith: cj_2 overturned to miss, best_cj 135, total 245
                {
                    key: 'ath_2',
                    firstName: 'John',
                    lastName: 'Smith',
                    gender: 'M',
                    isoBirthDate: '1992-06-15',
                    membership: '10002',
                    club: 'Iron Club',
                    categoryCode: 'M89',
                    bodyWeight: 88.2,
                    sessionName: 'A',
                    snatch1ActualLift: 105,
                    snatch2ActualLift: 110,
                    snatch3ActualLift: -112,
                    bestSnatch: 110,
                    cleanJerk1ActualLift: 135,
                    cleanJerk2ActualLift: -140,
                    cleanJerk3ActualLift: -145,
                    bestCleanJerk: 135,
                    total: 245
                },
                // Alex Roe: added athlete
                {
                    key: 'ath_17',
                    firstName: 'Alex',
                    lastName: 'Roe',
                    gender: 'F',
                    yearOfBirth: 2000,
                    categoryCode: 'W64',
                    bodyWeight: 62.9,
                    snatch1ActualLift: 85,
                    bestSnatch: 85,
                    cleanJerk1ActualLift: 105,
                    bestCleanJerk: 105,
                    total: 190
                }
                // Pat Kim omitted intentionally
            ]
        };

        const preview = buildReviewPreview({
            requestId: 'req-1',
            requestKind: 'revision',
            parentMeet,
            existingResults,
            existingLifters,
            proposedPayload,
            fileName: '412_hash_export.json.gz',
            fileHash: 'abc123'
        });

        expect(preview.summary).toEqual({
            metadataBackfills: 1,
            resultCorrections: 1,
            addedAthletes: 1,
            ambiguousMatches: 0,
            omissions: 1
        });

        expect(preview.metadataBackfills[0].lifterId).toBe(77);
        expect(preview.metadataBackfills[0].fields).toEqual({
            exact_birth_date: { from: '1995-01-01', to: '1995-04-20' },
            club_name: { from: null, to: 'Apex WLC' }
        });

        expect(preview.resultCorrections[0].resultId).toBe(902);
        expect(preview.resultCorrections[0].changes).toEqual({
            cj_2: { from: 140, to: -140 },
            best_cj: { from: 140, to: 135 },
            total: { from: 250, to: 245 }
        });
        expect(preview.resultCorrections[0].totalInconsistentWithAttempts).toBe(false);

        expect(preview.addedAthletes[0].proposedKey).toBe('ath_17');
        expect(preview.omissions[0].resultId).toBe(915);

        const mutations = buildApplyMutations(
            preview,
            { applyMetadataBackfills: true, applyResultCorrections: true, applyAddedAthletes: true },
            { ath_17: { mode: 'map_lifter', lifterId: 55 } }
        );

        expect(mutations.lifter_updates).toEqual([
            { lifter_id: 77, fields: { exact_birth_date: '1995-04-20', club_name: 'Apex WLC' } }
        ]);
        expect(mutations.result_updates).toEqual([
            { result_id: 902, fields: { cj_2: -140, best_cj: 135, total: 245 } }
        ]);
        expect(mutations.result_inserts).toHaveLength(1);
        expect(mutations.result_inserts[0].lifter_id).toBe(55);
        // Omissions must never produce deletions
        expect(mutations.result_deletes).toBeUndefined();
    });

    test('flags ambiguous matches and blocks mutation build until disambiguated', () => {
        const homonymLifters = [
            { lifter_id: 84, athlete_name: 'Chris Lee', gender: 'M', birth_year: 1995 },
            { lifter_id: 99, athlete_name: 'Chris Lee', gender: 'M', birth_year: 1995 }
        ];
        const homonymResults = [
            { result_id: 910, meet_id: 412, lifter_id: 84, category: 'M81', total: 220 },
            { result_id: 911, meet_id: 412, lifter_id: 99, category: 'M81', total: 230 }
        ];

        const preview = buildReviewPreview({
            requestId: 'req-2',
            parentMeet,
            existingResults: homonymResults,
            existingLifters: homonymLifters,
            proposedPayload: {
                athletes: [{
                    key: 'ath_22',
                    firstName: 'Chris',
                    lastName: 'Lee',
                    gender: 'M',
                    yearOfBirth: 1995,
                    categoryCode: 'M81',
                    snatch1ActualLift: 100,
                    bestSnatch: 100,
                    cleanJerk1ActualLift: 125,
                    bestCleanJerk: 125,
                    total: 225
                }]
            },
            fileHash: 'def456'
        });

        expect(preview.ambiguousMatches).toHaveLength(1);
        expect(preview.ambiguousMatches[0].candidateResults.map(c => c.resultId)).toEqual([910, 911]);

        expect(() => buildApplyMutations(preview, {}, {})).toThrow(/Unresolved ambiguous matches/);

        const resolved = buildApplyMutations(
            preview,
            { applyResultCorrections: true },
            { ath_22: { mode: 'map_result', resultId: 910 } }
        );
        expect(resolved.result_updates).toHaveLength(1);
        expect(resolved.result_updates[0].result_id).toBe(910);
    });

    test('detects inconsistent proposed totals and binds previewDigest to parentVersion', () => {
        expect(isTotalInconsistentWithAttempts({
            snatch_1: 100, snatch_2: null, snatch_3: null,
            cj_1: 120, cj_2: null, cj_3: null,
            total: 225
        })).toBe(true);

        const p1 = buildReviewPreview({
            requestId: 'req-3',
            parentMeet: { meet_id: 412, revision_version: 1 },
            existingResults: [],
            existingLifters: [],
            proposedPayload: { athletes: [] },
            fileHash: 'samehash'
        });
        const p2 = buildReviewPreview({
            requestId: 'req-3',
            parentMeet: { meet_id: 412, revision_version: 2 },
            existingResults: [],
            existingLifters: [],
            proposedPayload: { athletes: [] },
            fileHash: 'samehash'
        });

        expect(p1.previewDigest).not.toBe(p2.previewDigest);
    });

    test('unchanged export with category references, sessionPattern, alternate lift fields, and derived totals produces zero diffs', () => {
        const unchangedPayload = {
            categories: [
                { id: 10, code: 'M89', name: 'Men 89kg' }
            ],
            athletes: [
                {
                    key: 'ath_2',
                    firstName: 'John',
                    lastName: 'Smith',
                    gender: 'M',
                    isoBirthDate: '1992-06-15',
                    membership: '10002',
                    club: 'Iron Club',
                    categoryId: 10,
                    bodyWeight: 88.2,
                    sessionPattern: 'A',
                    snatch1: 105,
                    snatch2: 110,
                    snatch3: -112,
                    cj1: 135,
                    cj2: 140,
                    cj3: -145
                    // bestSnatch, bestCleanJerk, and total intentionally omitted to test derivation
                }
            ]
        };

        const preview = buildReviewPreview({
            requestId: 'req-unchanged',
            requestKind: 'exact_duplicate',
            parentMeet,
            existingResults: [existingResults[1]],
            existingLifters: [existingLifters[1]],
            proposedPayload: unchangedPayload,
            fileName: '412_same_export.json.gz',
            fileHash: 'samehash'
        });

        expect(preview.summary).toEqual({
            metadataBackfills: 0,
            resultCorrections: 0,
            addedAthletes: 0,
            ambiguousMatches: 0,
            omissions: 0
        });
    });
});
