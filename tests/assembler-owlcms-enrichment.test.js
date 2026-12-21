const {
    buildOwlcmsSessionsMap,
    enrichResultsWithConfirmedOwlcms
} = require('../scripts/production/assembler');

describe('buildOwlcmsSessionsMap', () => {
    test('sorts full meet sessions chronologically by competitionTime and filters to referenced sessions only', () => {
        const rawLinkRows = [
            {
                owlcms_meet_id: 4,
                owlcms_sessions: [
                    {
                        name: 'M55/60',
                        platformName: 'A',
                        weighInTime: '2026-08-26T16:00:00',
                        competitionTime: '2026-08-26T18:00:00',
                        firstSnatchTime: '2026-08-26T18:13:00',
                        lastCJDecisionTime: '2026-08-26T19:39:00'
                    },
                    {
                        name: 'W48/53',
                        platformName: 'A',
                        weighInTime: '2026-08-26T08:00:00',
                        competitionTime: '2026-08-26T10:00:00',
                        firstSnatchTime: '2026-08-26T10:05:00',
                        lastCJDecisionTime: '2026-08-26T11:40:00'
                    },
                    {
                        name: 'W58/63',
                        platformName: 'B',
                        weighInTime: '2026-08-26T12:00:00',
                        competitionTime: '2026-08-26T14:00:00',
                        firstSnatchTime: '2026-08-26T14:08:00',
                        lastCJDecisionTime: '2026-08-26T15:30:00'
                    }
                ]
            }
        ];

        const referenced = new Map([['4', new Set(['M55/60'])]]);
        const result = buildOwlcmsSessionsMap(rawLinkRows, referenced);

        expect(result).toEqual({
            '4': {
                'M55/60': {
                    session_number: 3,
                    platform_name: 'A',
                    weigh_in_time: '2026-08-26T16:00:00',
                    competition_time: '2026-08-26T18:00:00',
                    first_snatch_time: '2026-08-26T18:13:00',
                    last_cj_decision_time: '2026-08-26T19:39:00'
                }
            }
        });
    });

    test('preserves raw local timestamp strings without UTC conversion and nulls missing fields', () => {
        const rawLinkRows = [
            {
                owlcms_meet_id: 9,
                owlcms_sessions: [
                    {
                        name: 'Session Late',
                        competitionTime: '2026-08-26T22:00:00.123'
                    }
                ]
            }
        ];

        const referenced = new Map([['9', new Set(['Session Late'])]]);
        const result = buildOwlcmsSessionsMap(rawLinkRows, referenced);

        expect(result).toEqual({
            '9': {
                'Session Late': {
                    session_number: 1,
                    platform_name: null,
                    weigh_in_time: null,
                    competition_time: '2026-08-26T22:00:00',
                    first_snatch_time: null,
                    last_cj_decision_time: null
                }
            }
        });
    });

    test('formats Java LocalDateTime arrays (5- and 7-element) to YYYY-MM-DDTHH:mm:ss and sorts chronologically', () => {
        const rawLinkRows = [
            {
                owlcms_meet_id: 4,
                owlcms_sessions: [
                    {
                        name: 'Oct Session',
                        platformName: 'A',
                        weighInTime: [2026, 10, 1, 7, 5],
                        competitionTime: [2026, 10, 1, 9, 5],
                        firstSnatchTime: [2026, 10, 1, 9, 13, 4, 123000000],
                        lastCJDecisionTime: [2026, 10, 1, 10, 40, 2, 987000000]
                    },
                    {
                        name: 'M55/60',
                        platformName: 'A',
                        weighInTime: [2026, 8, 26, 16, 0],
                        competitionTime: [2026, 8, 26, 18, 0],
                        firstSnatchTime: [2026, 8, 26, 18, 13, 56, 916188000],
                        lastCJDecisionTime: [2026, 8, 26, 19, 39, 26, 876045000]
                    },
                    {
                        name: 'Morning',
                        platformName: 'A',
                        weighInTime: [2026, 8, 26, 8, 0],
                        competitionTime: [2026, 8, 26, 10, 0]
                    }
                ]
            }
        ];

        const referenced = new Map([['4', new Set(['M55/60', 'Oct Session'])]]);
        const result = buildOwlcmsSessionsMap(rawLinkRows, referenced);

        expect(result).toEqual({
            '4': {
                'M55/60': {
                    session_number: 2,
                    platform_name: 'A',
                    weigh_in_time: '2026-08-26T16:00:00',
                    competition_time: '2026-08-26T18:00:00',
                    first_snatch_time: '2026-08-26T18:13:56',
                    last_cj_decision_time: '2026-08-26T19:39:26'
                },
                'Oct Session': {
                    session_number: 3,
                    platform_name: 'A',
                    weigh_in_time: '2026-10-01T07:05:00',
                    competition_time: '2026-10-01T09:05:00',
                    first_snatch_time: '2026-10-01T09:13:04',
                    last_cj_decision_time: '2026-10-01T10:40:02'
                }
            }
        });
    });
});

describe('enrichResultsWithConfirmedOwlcms', () => {
    test('attaches numeric body_weight_kg, keeps scale_weight_kg, keys owlcms_sessions by meet id, and strips raw sessions from linked_owlcms_meets', async () => {
        const fakeClient = {
            query: jest.fn()
                .mockResolvedValueOnce({
                    rows: [
                        {
                            owlcms_meet_id: '4',
                            meet_name: 'Test Meet A',
                            start_date: '2026-08-26',
                            end_date: '2026-08-26',
                            relationship_type: 'same_meet',
                            date_delta_days: 0,
                            exact_snatch_cj_matches: 10,
                            latitude: 37.7749,
                            longitude: -122.4194,
                            city: 'San Francisco',
                            country: 'United States',
                            venue: 'Civic Auditorium',
                            host_country_code: 'USA',
                            owlcms_sessions: [
                                {
                                    name: 'Early',
                                    platformName: 'A',
                                    competitionTime: '2026-08-26T10:00:00'
                                },
                                {
                                    name: 'M55/60',
                                    platformName: 'A',
                                    weighInTime: '2026-08-26T16:00:00',
                                    competitionTime: '2026-08-26T18:00:00',
                                    firstSnatchTime: '2026-08-26T18:13:00',
                                    lastCJDecisionTime: '2026-08-26T19:39:00'
                                }
                            ]
                        },
                        {
                            owlcms_meet_id: '7',
                            meet_name: 'Test Meet B',
                            start_date: '2026-08-27',
                            end_date: '2026-08-27',
                            relationship_type: 'overlap',
                            date_delta_days: 1,
                            exact_snatch_cj_matches: 1,
                            latitude: null,
                            longitude: null,
                            city: null,
                            country: null,
                            venue: null,
                            host_country_code: null,
                            owlcms_sessions: [
                                {
                                    name: 'M55/60',
                                    platformName: 'B',
                                    competitionTime: '2026-08-27T12:00:00'
                                }
                            ]
                        }
                    ]
                })
                .mockResolvedValueOnce({
                    rows: [
                        {
                            target_lifter_id: '101',
                            owlcms_meet_id: '4',
                            owlcms_result_id: '5001',
                            owlcms_best_snatch: '80',
                            owlcms_best_cj: '100',
                            snatch_1_time: '2026-08-26T18:13:00',
                            snatch_2_time: null,
                            snatch_3_time: null,
                            cj_1_time: null,
                            cj_2_time: null,
                            cj_3_time: null,
                            session_name: 'M55/60',
                            lot_number: 5,
                            start_number: 12,
                            body_weight_kg: '59.25',
                            scale_weight_kg: 59.3,
                            category: 'P17_M60',
                            participations: [
                                {
                                    categoryCode: 'P17_M60',
                                    championshipType: 'PanAmU17',
                                    totalRank: '1',
                                    snatchRank: 1,
                                    cleanJerkRank: 2,
                                    teamMember: true
                                },
                                {
                                    categoryCode: 'JR_M60',
                                    championshipType: null,
                                    totalRank: null,
                                    snatchRank: 3,
                                    cleanJerkRank: null
                                }
                            ],
                            raw_payload: null,
                            exact_birth_date: '2000-01-01'
                        },
                        {
                            target_lifter_id: '202',
                            owlcms_meet_id: '7',
                            owlcms_result_id: '9001',
                            owlcms_best_snatch: '70',
                            owlcms_best_cj: '90',
                            snatch_1_time: null,
                            snatch_2_time: null,
                            snatch_3_time: null,
                            cj_1_time: null,
                            cj_2_time: null,
                            cj_3_time: null,
                            session_name: 'M55/60',
                            lot_number: 2,
                            start_number: 4,
                            body_weight_kg: null,
                            scale_weight_kg: 58.9,
                            category: ' ',
                            participations: null,
                            raw_payload: {
                                participations: [
                                    {
                                        categoryCode: 'P17_M60',
                                        totalRank: 3,
                                        snatchRank: 4,
                                        cleanJerkRank: 3
                                    }
                                ]
                            },
                            exact_birth_date: null
                        }
                    ]
                })
        };

        const results = [
            { lifter_id: 101, best_snatch: 80, best_cj: 100, body_weight_kg: 59.5 },
            { lifter_id: 202, best_snatch: 70, best_cj: 90, body_weight_kg: 59.0 }
        ];

        const { linkedOwlcmsMeets, owlcmsSessions } = await enrichResultsWithConfirmedOwlcms(
            fakeClient,
            'usaw',
            '7496',
            results,
            'lifter_id'
        );

        expect(results[0].owlcms_enrichment.body_weight_kg).toBe(59.25);
        expect(results[0].owlcms_enrichment.scale_weight_kg).toBe(59.3);
        expect(results[0].owlcms_enrichment.category).toBe('P17_M60');
        expect(results[0].owlcms_enrichment.participations).toEqual([
            {
                categoryCode: 'P17_M60',
                championshipType: 'PanAmU17',
                totalRank: 1,
                snatchRank: 1,
                cleanJerkRank: 2,
                teamMember: true
            },
            {
                categoryCode: 'JR_M60',
                championshipType: null,
                totalRank: null,
                snatchRank: 3,
                cleanJerkRank: null
            }
        ]);
        expect(results[0].body_weight_kg).toBe(59.5);
        expect(results[1].owlcms_enrichment.body_weight_kg).toBeNull();
        expect(results[1].owlcms_enrichment.scale_weight_kg).toBe(58.9);
        expect(results[1].owlcms_enrichment.category).toBeNull();
        expect(results[1].owlcms_enrichment.participations).toEqual([
            {
                categoryCode: 'P17_M60',
                totalRank: 3,
                snatchRank: 4,
                cleanJerkRank: 3
            }
        ]);

        expect(linkedOwlcmsMeets).toHaveLength(2);
        expect(linkedOwlcmsMeets[0]).not.toHaveProperty('owlcms_sessions');
        expect(linkedOwlcmsMeets[0]).toMatchObject({
            latitude: 37.7749,
            longitude: -122.4194,
            city: 'San Francisco',
            country: 'United States',
            venue: 'Civic Auditorium',
            host_country_code: 'USA'
        });
        expect(linkedOwlcmsMeets[1]).not.toHaveProperty('owlcms_sessions');
        expect(linkedOwlcmsMeets[1]).toMatchObject({
            latitude: null,
            longitude: null,
            city: null,
            country: null,
            venue: null,
            host_country_code: null
        });

        expect(owlcmsSessions).toEqual({
            '4': {
                'M55/60': {
                    session_number: 2,
                    platform_name: 'A',
                    weigh_in_time: '2026-08-26T16:00:00',
                    competition_time: '2026-08-26T18:00:00',
                    first_snatch_time: '2026-08-26T18:13:00',
                    last_cj_decision_time: '2026-08-26T19:39:00'
                }
            },
            '7': {
                'M55/60': {
                    session_number: 1,
                    platform_name: 'B',
                    weigh_in_time: null,
                    competition_time: '2026-08-27T12:00:00',
                    first_snatch_time: null,
                    last_cj_decision_time: null
                }
            }
        });
    });
});
