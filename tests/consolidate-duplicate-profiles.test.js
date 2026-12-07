const {
    selectCanonicalSurvivor,
    classifyScorecardCollision,
    classifyDuplicateTicket,
    verifyBucketBAgainstSport80
} = require('../scripts/production/consolidate-duplicate-profiles');
const {
    buildMemberCollisionReviewRecord
} = require('../scripts/production/scan-usaw-name-changes');

describe('duplicate_profile canonical survivor ordering', () => {
    test('selectCanonicalSurvivor prioritizes internal_id -> meet count -> lower lifter_id', () => {
        // Priority 1: Sport80 internal_id wins even with fewer results and higher lifter_id
        const p1 = selectCanonicalSurvivor(
            { lifter_id: 100, athlete_name: 'Jane Doe', internal_id: null },
            { lifter_id: 200, athlete_name: 'Jane Doe', internal_id: 55555 },
            10,
            1
        );
        expect(p1.survivor.lifter_id).toBe(200);
        expect(p1.donor.lifter_id).toBe(100);

        // Priority 2: More results wins when internal_id presence ties
        const p2 = selectCanonicalSurvivor(
            { lifter_id: 100, athlete_name: 'Jane Doe', internal_id: null },
            { lifter_id: 200, athlete_name: 'Jane Doe', internal_id: null },
            1,
            5
        );
        expect(p2.survivor.lifter_id).toBe(200);
        expect(p2.donor.lifter_id).toBe(100);

        // Priority 3: Lower lifter_id wins when internal_id and result count tie
        const p3 = selectCanonicalSurvivor(
            { lifter_id: 300, athlete_name: 'Jane Doe', internal_id: 55555 },
            { lifter_id: 150, athlete_name: 'Jane Doe', internal_id: 55555 },
            3,
            3
        );
        expect(p3.survivor.lifter_id).toBe(150);
        expect(p3.donor.lifter_id).toBe(300);
    });

    test('scan-usaw-name-changes stages stronger profile as candidate_entity_id for duplicate_profile', () => {
        const stats = new Map([
            [27667, { count: 26, minDate: '2018-01-01', maxDate: '2025-01-01', startYear: 2018, endYear: 2025, birthYears: new Set([1990]), genders: new Set(['M']), wsos: new Set(['Ohio']), clubs: new Set() }],
            [201087, { count: 1, minDate: '2020-01-01', maxDate: '2020-01-01', startYear: 2020, endYear: 2020, birthYears: new Set([1990]), genders: new Set(['M']), wsos: new Set(['Ohio']), clubs: new Set() }]
        ]);

        // Even though stronger profile has LOWER lifter_id (27667 < 201087), it must be candidate_entity_id
        const record = buildMemberCollisionReviewRecord(
            1014557,
            [
                { lifter_id: 27667, athlete_name: 'Michael Owens Jr.', membership_number: 1014557, internal_id: 41234 },
                { lifter_id: 201087, athlete_name: 'Michael Owens Jr.', membership_number: 1014557, internal_id: null }
            ],
            stats
        );

        expect(record.category).toBe('duplicate_profile');
        expect(record.primary_entity_id).toBe(201087);
        expect(record.candidate_entity_id).toBe(27667);
    });
});

describe('scorecard collision & ticket bucket classification', () => {
    test('blocks total=0 vs total>0 collisions for human review regardless of donor/survivor side', () => {
        const zeroRow = { result_id: 1, meet_id: 4578, weight_class: '59kg', total: 0, best_snatch: 0, best_cj: 0 };
        const posRow = { result_id: 2, meet_id: 4578, weight_class: '59kg', total: 72, best_snatch: 32, best_cj: 40 };

        expect(classifyScorecardCollision(zeroRow, posRow).action).toBe('BLOCK_MISMATCHED_TOTAL');
        expect(classifyScorecardCollision(posRow, zeroRow).action).toBe('BLOCK_MISMATCHED_TOTAL');
    });

    test('blocks conflicting non-zero totals on same (meet_id, weight_class) and routes ticket to BUCKET_C', () => {
        const resA = [{ result_id: 1, meet_id: 5000, weight_class: '81kg', total: 200, best_snatch: 90, best_cj: 110, birth_year: 1995, gender: 'M' }];
        const resB = [{ result_id: 2, meet_id: 5000, weight_class: '81kg', total: 230, best_snatch: 105, best_cj: 125, birth_year: 1995, gender: 'M' }];

        const plan = classifyDuplicateTicket({
            ticket: { id: 't1', primary_entity_id: 10, candidate_entity_id: 20 },
            primaryLifter: { lifter_id: 10, athlete_name: 'Alex Smith', membership_number: '1001', internal_id: 9001 },
            candidateLifter: { lifter_id: 20, athlete_name: 'Alex Smith', membership_number: '1001', internal_id: null },
            primaryResults: resA,
            candidateResults: resB
        });

        expect(plan.bucket).toBe('BUCKET_C');
        expect(plan.reasons).toContain('conflicting_nonzero_total_same_meet');
    });

    test('classifies Bucket A empty orphan and STALE_CLEAN / STALE_STILL_DUPLICATED accurately', () => {
        const bucketA = classifyDuplicateTicket({
            ticket: { id: 't2', primary_entity_id: 10, candidate_entity_id: 20 },
            primaryLifter: { lifter_id: 10, athlete_name: 'Angela Towery', membership_number: '1087863', internal_id: null },
            candidateLifter: { lifter_id: 20, athlete_name: 'Angela Towery', membership_number: '1087863', internal_id: 70001 },
            primaryResults: [],
            candidateResults: [{ result_id: 100, meet_id: 7000, weight_class: '64kg', total: 120 }]
        });
        expect(bucketA.bucket).toBe('BUCKET_A');
        expect(bucketA.survivor.lifter_id).toBe(20);
        expect(bucketA.donor.lifter_id).toBe(10);

        const staleClean = classifyDuplicateTicket({
            ticket: { id: 't3', primary_entity_id: 10, candidate_entity_id: 20 },
            primaryLifter: null,
            candidateLifter: { lifter_id: 20, athlete_name: 'Angela Towery', membership_number: '1087863', internal_id: 70001 },
            membershipGroupLifters: [{ lifter_id: 20 }]
        });
        expect(staleClean.bucket).toBe('STALE_CLEAN');

        const staleStillDup = classifyDuplicateTicket({
            ticket: { id: 't4', primary_entity_id: 10, candidate_entity_id: 20 },
            primaryLifter: null,
            candidateLifter: { lifter_id: 20, athlete_name: 'Sloan Bargle', membership_number: '1074544', internal_id: 62601 },
            membershipGroupLifters: [{ lifter_id: 20 }, { lifter_id: 30 }]
        });
        expect(staleStillDup.bucket).toBe('STALE_STILL_DUPLICATED');
    });
});

describe('Bucket B mandatory Sport80 member-page verification', () => {
    const survivor = { lifter_id: 43416, athlete_name: 'Sydney Raymond', membership_number: '1044344', internal_id: 46353 };
    const donor = { lifter_id: 201113, athlete_name: 'Sydney Raymond', membership_number: '1044344', internal_id: null };

    const survivorResults = [
        { result_id: 304409, meet_id: 4578, meet_name: '2021 Spring Open', date: '2021-04-10', weight_class: '59kg', best_snatch: 32, best_cj: 40, total: 72, body_weight_kg: 58.1 }
    ];
    const donorZeroDupResults = [
        { result_id: 443512, meet_id: 4578, meet_name: '2021 Spring Open', date: '2021-04-10', weight_class: '59kg', best_snatch: 0, best_cj: 0, total: 0, body_weight_kg: 58.1 }
    ];
    const sport80History = {
        scrape_status: 'OK',
        scraped_membership_number: '1044344',
        meets: [
            { name: '2021 Spring Open', date: '2021-04-10', category: "Open Women's 59kg", bodyweight: 58.1, snatch: 32, cj: 40, total: 72 }
        ]
    };

    test('routes total=0 vs total>0 collision to BUCKET_C and fails direct Sport80 verification', () => {
        const plan = classifyDuplicateTicket({
            ticket: { id: 'tb1', primary_entity_id: 43416, candidate_entity_id: 201113 },
            primaryLifter: survivor,
            candidateLifter: donor,
            primaryResults: survivorResults,
            candidateResults: donorZeroDupResults
        });
        expect(plan.bucket).toBe('BUCKET_C');
        expect(plan.reasons).toContain('mismatched_zero_vs_nonzero_same_meet');

        const verification = verifyBucketBAgainstSport80({
            survivor: plan.survivor,
            donor: plan.donor,
            survivorResults: plan.survivorResults,
            donorResults: plan.donorResults,
            sport80History
        });

        expect(verification.status).toBe('UNMATCHED_SCORECARDS');
        expect(verification.eligibleToMerge).toBe(false);
        expect(verification.unmatched_donor_results).toHaveLength(1);
    });

    test('approves Bucket B merge when 100% of survivor and donor scorecards match Sport80 directly', () => {
        const donorVerified = [
            { result_id: 443513, meet_id: 4600, meet_name: '2021 Fall Classic', date: '2021-10-12', weight_class: '59kg', best_snatch: 35, best_cj: 45, total: 80, body_weight_kg: 58.4 }
        ];
        const twoMeetSport80 = {
            scrape_status: 'OK',
            scraped_membership_number: '1044344',
            meets: [
                ...sport80History.meets,
                { name: '2021 Fall Classic', date: '2021-10-12', category: "Open Women's 59kg", bodyweight: 58.4, snatch: 35, cj: 45, total: 80 }
            ]
        };

        const plan = classifyDuplicateTicket({
            ticket: { id: 'tb_ok', primary_entity_id: 43416, candidate_entity_id: 201113 },
            primaryLifter: survivor,
            candidateLifter: donor,
            primaryResults: survivorResults,
            candidateResults: donorVerified
        });
        expect(plan.bucket).toBe('BUCKET_B');

        const verification = verifyBucketBAgainstSport80({
            survivor: plan.survivor,
            donor: plan.donor,
            survivorResults: plan.survivorResults,
            donorResults: plan.donorResults,
            sport80History: twoMeetSport80
        });

        expect(verification.status).toBe('VERIFIED_BOTH_PROFILES');
        expect(verification.eligibleToMerge).toBe(true);
        expect(verification.donor_matched_direct).toBe(1);
    });

    test('blocks Bucket B merge when donor has an unmatched competition absent from Sport80', () => {
        const donorUnmatched = [
            { result_id: 999999, meet_id: 8888, meet_name: '2022 Mystery Classic', date: '2022-09-01', weight_class: '59kg', best_snatch: 55, best_cj: 70, total: 125, body_weight_kg: 58.5 }
        ];

        const verification = verifyBucketBAgainstSport80({
            survivor,
            donor,
            survivorResults,
            donorResults: donorUnmatched,
            collisionPlan: [],
            sport80History
        });

        expect(verification.status).toBe('UNMATCHED_SCORECARDS');
        expect(verification.eligibleToMerge).toBe(false);
        expect(verification.unmatched_donor_results).toHaveLength(1);
    });

    test('blocks Bucket B merge when neither profile has a Sport80 internal_id', () => {
        const verification = verifyBucketBAgainstSport80({
            survivor: { ...survivor, internal_id: null },
            donor,
            survivorResults,
            donorResults: donorZeroDupResults,
            collisionPlan: [],
            sport80History: null
        });

        expect(verification.status).toBe('MISSING_INTERNAL_ID');
        expect(verification.eligibleToMerge).toBe(false);
    });

    test('blocks Bucket B merge when Sport80 reports a conflicting membership number', () => {
        const verification = verifyBucketBAgainstSport80({
            survivor,
            donor,
            survivorResults,
            donorResults: donorZeroDupResults,
            collisionPlan: [],
            sport80History: { ...sport80History, scraped_membership_number: '9999999' }
        });

        expect(verification.status).toBe('MEMBERSHIP_MISMATCH_ON_SPORT80');
        expect(verification.eligibleToMerge).toBe(false);
    });
});
