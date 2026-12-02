const {
    VERIFICATION_VERSION,
    meetNamesMatch,
    datesMatch,
    extractWeightClassToken,
    weightClassesMatch,
    doesScorecardMatchSport80Row,
    reconcileHomonymTicket
} = require('../scripts/production/lib/homonym-sport80-matcher');

describe('homonym-sport80-matcher v1.0', () => {
    test('exposes verification version constant', () => {
        expect(VERIFICATION_VERSION).toBe('v1.0-sport80-member-verifier');
    });

    describe('Meet name, date window, and boundary-safe weight class matching', () => {
        test('matches meet names across casing and punctuation normalization', () => {
            expect(meetNamesMatch('2024 National Championships', '2024 national championships')).toBe(true);
            expect(meetNamesMatch('2024 National Championships - Open', '2024 National Championships Open')).toBe(true);
            expect(meetNamesMatch('2024 National Championships', '2023 National Championships')).toBe(false);
        });

        test('enforces 14-day standard window and 30-day Online Qualifier window', () => {
            expect(datesMatch('2024-06-15', '2024-06-25', '2024 National Championships')).toBe(true);
            expect(datesMatch('2024-06-15', '2024-07-05', '2024 National Championships')).toBe(false);
            expect(datesMatch('2024-06-01', '2024-06-29', '2024 AO Online Qualifier')).toBe(true);
            expect(datesMatch('2024-06-01', '2024-07-10', '2024 AO Online Qualifier')).toBe(false);
        });

        test('extracts weight classes safely without age-group or substring collisions', () => {
            expect(extractWeightClassToken("Open Men's 81kg")).toBe('81');
            expect(extractWeightClassToken("Open Women's +81kg")).toBe('+81');
            expect(extractWeightClassToken("Open Women's 81+ kg")).toBe('+81');
            expect(extractWeightClassToken("Youth 13U Men's 49kg")).toBe('49');
            expect(extractWeightClassToken('Masters Men (40-44) 89 kg')).toBe('89');
            expect(extractWeightClassToken('181kg')).toBe('181');

            expect(weightClassesMatch('81kg', "Open Men's 81kg")).toBe(true);
            expect(weightClassesMatch('81kg', "Open Women's +81kg")).toBe(false);
            expect(weightClassesMatch('81kg', '181kg')).toBe(false);
            expect(weightClassesMatch('+81kg', "Open Women's 81+ kg")).toBe(true);
        });

        test('verifies totals, snatches, clean & jerks, and bodyweights within tolerances', () => {
            const card = {
                meet_name: '2024 National Championships',
                date: '2024-06-15',
                weight_class: '64kg',
                body_weight_kg: '63.50',
                best_snatch: '85',
                best_cj: '110',
                total: '195'
            };
            const matching = {
                name: '2024 National Championships',
                date: '2024-06-16',
                category: "Open Women's 64kg",
                bodyweight: 63.6,
                snatch: 85,
                cj: 110,
                total: 195
            };
            expect(doesScorecardMatchSport80Row(card, matching)).toBe(true);
            expect(doesScorecardMatchSport80Row(card, { ...matching, total: 198 })).toBe(false);
            expect(doesScorecardMatchSport80Row(card, { ...matching, bodyweight: 64.0 })).toBe(false);
        });

        test('matches when Sport80 date aligns with either result_date or meet_date within tolerance', () => {
            const s80Row = {
                name: '2015 Wisconsin LWC Championship',
                date: '2015-04-19',
                category: "Open Men's 85kg",
                total: 220
            };

            // meet_date is 91 days stale (2015-01-18), but result_date matches Sport80 (2015-04-19)
            expect(doesScorecardMatchSport80Row({
                meet_name: '2015 Wisconsin LWC Championship',
                date: '2015-01-18',
                meet_date: '2015-01-18',
                result_date: '2015-04-19',
                weight_class: '85kg',
                total: '220'
            }, s80Row)).toBe(true);

            // result_date is stale/corrupted, but meet_date matches Sport80 within ±14 days
            expect(doesScorecardMatchSport80Row({
                meet_name: '2015 Wisconsin LWC Championship',
                date: '2015-04-15',
                meet_date: '2015-04-15',
                result_date: '1991-07-26',
                weight_class: '85kg',
                total: '220'
            }, s80Row)).toBe(true);

            // Neither result_date nor meet_date is within ±14 days
            expect(doesScorecardMatchSport80Row({
                meet_name: '2015 Wisconsin LWC Championship',
                date: '2015-01-18',
                meet_date: '2015-01-18',
                result_date: '2015-06-01',
                weight_class: '85kg',
                total: '220'
            }, s80Row)).toBe(false);

            // Online qualifier preserves ±30-day window across result_date and meet_date
            expect(doesScorecardMatchSport80Row({
                meet_name: '2024 AO Online Qualifier',
                date: '2024-06-01',
                meet_date: '2024-01-01',
                result_date: '2024-06-01',
                weight_class: '85kg',
                total: '220'
            }, {
                name: '2024 AO Online Qualifier',
                date: '2024-06-29',
                category: "Open Men's 85kg",
                total: 220
            })).toBe(true);
        });
    });

    describe('Ticket reconciliation and status classification', () => {
        const siblings = [
            { lifter_id: 101, athlete_name: 'Jane Doe', membership_number: '100001', internal_id: 5001 },
            { lifter_id: 202, athlete_name: 'Jane Doe', membership_number: '200002', internal_id: 5002 }
        ];

        test('classifies VERIFIED_NO_CHANGES_NEEDED when all scorecards are already on verified siblings', () => {
            const histories = new Map([
                ['5001', { scrape_status: 'OK', scraped_gender: 'F', meets: [{ name: 'Spring Open', date: '2024-03-10', category: "Open Women's 64kg", total: 180 }] }],
                ['5002', { scrape_status: 'OK', scraped_gender: 'F', meets: [{ name: 'Fall Classic', date: '2024-10-12', category: "Open Women's 71kg", total: 205 }] }]
            ]);
            const scorecards = [
                { result_id: 1, lifter_id: 101, meet_id: 10, meet_name: 'Spring Open', date: '2024-03-10', weight_class: '64kg', total: '180' },
                { result_id: 2, lifter_id: 202, meet_id: 20, meet_name: 'Fall Classic', date: '2024-10-12', weight_class: '71kg', total: '205' }
            ];

            const { verification } = reconcileHomonymTicket({
                siblings,
                scorecards,
                sport80HistoriesByInternalId: histories
            });

            expect(verification.status).toBe('VERIFIED_NO_CHANGES_NEEDED');
            expect(verification.batch_approvable).toBe(true);
            expect(verification.totals.reassignments_needed).toBe(0);
            expect(verification.totals.already_correct).toBe(2);
        });

        test('classifies VERIFIED_COMPLETE and builds exact reassignments & split_plan annotations', () => {
            const histories = new Map([
                ['5001', { scrape_status: 'OK', scraped_gender: 'F', meets: [{ name: 'Spring Open', date: '2024-03-10', category: "Open Women's 64kg", total: 180 }] }],
                ['5002', { scrape_status: 'OK', scraped_gender: 'F', meets: [{ name: 'Fall Classic', date: '2024-10-12', category: "Open Women's 71kg", total: 205 }] }]
            ]);
            // Scorecard #2 is wrongly sitting on lifter 101 instead of 202
            const scorecards = [
                { result_id: 1, lifter_id: 101, meet_id: 10, meet_name: 'Spring Open', date: '2024-03-10', weight_class: '64kg', total: '180' },
                { result_id: 2, lifter_id: 101, meet_id: 20, meet_name: 'Fall Classic', date: '2024-10-12', weight_class: '71kg', total: '205' }
            ];
            const existingSplitPlan = {
                originalAthleteName: 'Jane Doe',
                splits: [
                    { lifter_id: 101, membershipNumber: '100001', competitions: [10] },
                    { lifter_id: 202, membershipNumber: '200002', competitions: [] }
                ],
                unidentifiedCompetitions: [
                    { result_id: 2, meet_id: 20, date: '2024-10-12' }
                ]
            };

            const { verification, updatedSplitPlan } = reconcileHomonymTicket({
                siblings,
                scorecards,
                sport80HistoriesByInternalId: histories,
                existingSplitPlan
            });

            expect(verification.status).toBe('VERIFIED_COMPLETE');
            expect(verification.batch_approvable).toBe(true);
            expect(verification.reassignments).toHaveLength(1);
            expect(verification.reassignments[0]).toMatchObject({
                result_id: 2,
                from_lifter_id: 101,
                to_lifter_id: 202,
                to_membership_number: '200002'
            });
            expect(updatedSplitPlan.unidentifiedCompetitions[0]).toMatchObject({
                assigned_to: 1,
                assigned_person: 2,
                assigned_lifter_id: 202,
                assigned_membership: '200002',
                sport80_verified: true
            });
        });

        test('blocks batch approval as PARTIAL when two siblings match the same scorecard (AMBIGUOUS_MULTI_SIBLING)', () => {
            const sameMeetRow = { name: 'Shared Meet', date: '2024-05-01', category: "Open Women's 64kg", total: 180 };
            const histories = new Map([
                ['5001', { scrape_status: 'OK', meets: [sameMeetRow] }],
                ['5002', { scrape_status: 'OK', meets: [sameMeetRow] }]
            ]);
            const scorecards = [
                { result_id: 9, lifter_id: 101, meet_id: 99, meet_name: 'Shared Meet', date: '2024-05-01', weight_class: '64kg', total: '180' }
            ];

            const { verification } = reconcileHomonymTicket({
                siblings,
                scorecards,
                sport80HistoriesByInternalId: histories
            });

            expect(verification.status).toBe('PARTIAL');
            expect(verification.batch_approvable).toBe(false);
            expect(verification.totals.ambiguous).toBe(1);
            expect(verification.ambiguous_scorecards[0].candidate_lifter_ids).toEqual([101, 202]);
        });

        test('classifies MISSING_INTERNAL_IDS when a sibling lacks internal_id and a scorecard is unmatched', () => {
            const sibsMissing = [
                { lifter_id: 101, athlete_name: 'Jane Doe', membership_number: '100001', internal_id: 5001 },
                { lifter_id: 202, athlete_name: 'Jane Doe', membership_number: '200002', internal_id: null }
            ];
            const histories = new Map([
                ['5001', { scrape_status: 'OK', meets: [{ name: 'Spring Open', date: '2024-03-10', category: "Open Women's 64kg", total: 180 }] }]
            ]);
            const scorecards = [
                { result_id: 1, lifter_id: 101, meet_id: 10, meet_name: 'Spring Open', date: '2024-03-10', weight_class: '64kg', total: '180' },
                { result_id: 2, lifter_id: 101, meet_id: 20, meet_name: 'Fall Classic', date: '2024-10-12', weight_class: '71kg', total: '205' }
            ];

            const { verification } = reconcileHomonymTicket({
                siblings: sibsMissing,
                scorecards,
                sport80HistoriesByInternalId: histories
            });

            expect(verification.status).toBe('MISSING_INTERNAL_IDS');
            expect(verification.batch_approvable).toBe(false);
            expect(verification.totals.unmatched).toBe(1);
        });

        test('classifies SCRAPE_ERROR and blocks batch approval when any sibling scrape failed', () => {
            const histories = new Map([
                ['5001', { scrape_status: 'OK', meets: [{ name: 'Spring Open', date: '2024-03-10', category: "Open Women's 64kg", total: 180 }] }],
                ['5002', { scrape_status: 'ERROR', error: 'Navigation timeout', meets: [] }]
            ]);
            const scorecards = [
                { result_id: 1, lifter_id: 101, meet_id: 10, meet_name: 'Spring Open', date: '2024-03-10', weight_class: '64kg', total: '180' }
            ];

            const { verification } = reconcileHomonymTicket({
                siblings,
                scorecards,
                sport80HistoriesByInternalId: histories
            });

            expect(verification.status).toBe('SCRAPE_ERROR');
            expect(verification.batch_approvable).toBe(false);
        });

        test('promotes ticket to VERIFIED_COMPLETE when meet_date and result_date diverge but result_date matches Sport80', () => {
            const histories = new Map([
                ['5001', { scrape_status: 'OK', scraped_gender: 'M', meets: [{ name: 'Spring Open', date: '2024-03-10', category: "Open Men's 85kg", total: 210 }] }],
                ['5002', { scrape_status: 'OK', scraped_gender: 'M', meets: [{ name: '2015 Wisconsin LWC Championship', date: '2015-04-19', category: "Open Men's 85kg", total: 220 }] }]
            ]);
            const scorecards = [
                { result_id: 1, lifter_id: 101, meet_id: 10, meet_name: 'Spring Open', date: '2024-03-10', result_date: '2024-03-10', meet_date: '2024-03-10', weight_class: '85kg', total: '210' },
                { result_id: 19415, lifter_id: 101, meet_id: 186, meet_name: '2015 Wisconsin LWC Championship', date: '2015-04-19', result_date: '2015-04-19', meet_date: '2015-01-18', weight_class: '85kg', total: '220' }
            ];
            const existingSplitPlan = {
                originalAthleteName: 'Jane Doe',
                splits: [
                    { lifter_id: 101, membershipNumber: '100001', competitions: [10] },
                    { lifter_id: 202, membershipNumber: '200002', competitions: [] }
                ],
                unidentifiedCompetitions: [
                    { meet_id: 186, date: '2015-01-18' }
                ]
            };

            const { verification, updatedSplitPlan } = reconcileHomonymTicket({
                siblings,
                scorecards,
                sport80HistoriesByInternalId: histories,
                existingSplitPlan
            });

            expect(verification.status).toBe('VERIFIED_COMPLETE');
            expect(verification.batch_approvable).toBe(true);
            expect(verification.totals.unmatched).toBe(0);
            expect(verification.reassignments).toHaveLength(1);
            expect(verification.reassignments[0]).toMatchObject({
                result_id: 19415,
                from_lifter_id: 101,
                to_lifter_id: 202
            });
            expect(updatedSplitPlan.unidentifiedCompetitions[0]).toMatchObject({
                assigned_lifter_id: 202,
                sport80_verified: true
            });
        });
    });
});
