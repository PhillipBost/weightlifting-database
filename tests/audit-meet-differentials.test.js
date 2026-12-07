const {
    parseSport80PaginationTotal,
    normalizeWeightClass,
    diffMeetRows,
    classifyMeetStatus,
    buildDuplicateReviewPayload
} = require('../scripts/production/audit-meet-differentials');

describe('audit-meet-differentials pure diff logic', () => {
    test('parseSport80PaginationTotal extracts total from Vuetify pagination text', () => {
        expect(parseSport80PaginationTotal('1-30 of 111', 30)).toBe(111);
        expect(parseSport80PaginationTotal('1-12 of 12', 12)).toBe(12);
        expect(parseSport80PaginationTotal(null, 8)).toBe(8);
    });

    test('normalizeWeightClass handles spacing and + suffixes', () => {
        expect(normalizeWeightClass('89 kg')).toBe('89kg');
        expect(normalizeWeightClass('89+ kg')).toBe('89+kg');
        expect(normalizeWeightClass('59kg')).toBe('59kg');
    });

    test('identifies extra_in_db phantom row when DB has 1 more row than Sport80', () => {
        const dbRows = [
            { result_id: 1, lifter_id: 10, lifter_name: 'Alice Smith', weight_class: '64kg', best_snatch: 70, best_cj: 90, total: 160 },
            { result_id: 2, lifter_id: 11, lifter_name: 'Bob Jones', weight_class: '89kg', best_snatch: 100, best_cj: 120, total: 220 }
        ];
        const s80Rows = [
            { lifter_name: 'Alice Smith', weight_class: '64kg', best_snatch: 70, best_cj: 90, total: 160 }
        ];

        const diff = diffMeetRows(dbRows, s80Rows);
        expect(diff.missing_from_db).toHaveLength(0);
        expect(diff.extra_in_db).toHaveLength(1);
        expect(diff.extra_in_db[0].result_id).toBe(2);
        expect(classifyMeetStatus(2, 1, diff)).toBe('EXTRA_IN_DB');
    });

    test('identifies missing_from_db when Sport80 added a lifter after initial scrape', () => {
        const dbRows = [
            { result_id: 1, lifter_id: 10, lifter_name: 'Alice Smith', weight_class: '64kg', best_snatch: 70, best_cj: 90, total: 160 }
        ];
        const s80Rows = [
            { lifter_name: 'Alice Smith', weight_class: '64kg', best_snatch: 70, best_cj: 90, total: 160 },
            { lifter_name: 'Cara Lee', weight_class: '71kg', best_snatch: 80, best_cj: 100, total: 180 }
        ];

        const diff = diffMeetRows(dbRows, s80Rows);
        expect(diff.missing_from_db).toHaveLength(1);
        expect(diff.missing_from_db[0].lifter_name).toBe('Cara Lee');
        expect(diff.extra_in_db).toHaveLength(0);
        expect(classifyMeetStatus(1, 2, diff)).toBe('MISSING_IN_DB');
    });

    test('classifies Sport80-side duplicate rows separately from truly missing athletes', () => {
        const dbRows = [
            { result_id: 1, lifter_id: 10, lifter_name: 'Alice Smith', weight_class: '64kg', best_snatch: 70, best_cj: 90, total: 160 }
        ];
        const s80Rows = [
            { lifter_name: 'Alice Smith', weight_class: '64kg', best_snatch: 70, best_cj: 90, total: 160 },
            { lifter_name: 'Alice Smith', weight_class: '64kg', best_snatch: 70, best_cj: 90, total: 160 }
        ];

        const diff = diffMeetRows(dbRows, s80Rows);
        expect(diff.missing_from_db).toHaveLength(0);
        expect(diff.sport80_duplicate_rows).toHaveLength(1);
        expect(classifyMeetStatus(1, 2, diff)).toBe('SPORT80_DUPLICATES_ONLY');
    });

    test('anchors Sport80 match to verified profile so extra_in_db flags unverified orphan and links duplicate_of_result', () => {
        const dbRows = [
            // Unverified orphan appears FIRST with lower result_id (Evan Miller regression)
            { result_id: 450023, lifter_id: 204224, lifter_name: 'Evan Miller', weight_class: '79kg', best_snatch: 0, best_cj: 67, total: 0, usaw_lifters: { internal_id: null, membership_number: null } },
            { result_id: 450133, lifter_id: 48827, lifter_name: 'Evan Miller', weight_class: '79kg', best_snatch: 0, best_cj: 67, total: 0, usaw_lifters: { internal_id: 49532, membership_number: 1054478 } }
        ];
        const s80Rows = [
            { lifter_name: 'Evan Miller', weight_class: '79kg', best_snatch: 0, best_cj: 67, total: 0 }
        ];

        const diff = diffMeetRows(dbRows, s80Rows);
        expect(diff.missing_from_db).toHaveLength(0);
        expect(diff.extra_in_db).toHaveLength(1);
        expect(diff.extra_in_db[0]).toMatchObject({
            result_id: 450023,
            lifter_id: 204224,
            internal_id: null,
            membership_number: null,
            duplicate_of_result: {
                result_id: 450133,
                lifter_id: 48827,
                internal_id: 49532,
                membership_number: 1054478
            }
        });

        const stagedPayload = buildDuplicateReviewPayload(
            { meet_id: 7237, meet_name: '2026 Spud Thud', date: '2026-02-07', sport80_url: 'https://usaweightlifting.sport80.com/public/rankings/results/7237' },
            diff.extra_in_db[0]
        );
        expect(stagedPayload).toMatchObject({
            category: 'duplicate_profile',
            status: 'PENDING',
            primary_entity_id: 204224,
            candidate_entity_id: 48827,
            confidence_score: 90,
            evidence: {
                source: 'meet_differential_auditor',
                meet_id: 7237,
                extra_result_id: 450023,
                verified_result_id: 450133,
                membership_number: 1054478,
                internal_ids: [49532]
            }
        });
    });
});
