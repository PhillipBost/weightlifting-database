const {
    parseResultDateToIso,
    resolveClusterNamePolicy,
    buildHistoricalNamesByShard
} = require('../scripts/production/assembler');

describe('assembler historical_names chronological sorting & federation attribution', () => {
    describe('parseResultDateToIso', () => {
        test('parses IWF "Mon DD, YYYY" strings accurately without timezone drift', () => {
            expect(parseResultDateToIso('Dec 06, 2013')).toEqual({
                iso: '2013-12-06',
                year: 2013,
                ts: Date.UTC(2013, 11, 6)
            });
            expect(parseResultDateToIso('May 10, 2012')).toEqual({
                iso: '2012-05-10',
                year: 2012,
                ts: Date.UTC(2012, 4, 10)
            });
            expect(parseResultDateToIso('Jul 12, 2025')).toEqual({
                iso: '2025-07-12',
                year: 2025,
                ts: Date.UTC(2025, 6, 12)
            });
        });

        test('parses ISO YYYY-MM-DD, timestamps, year-boundary dates, and alternate formats', () => {
            expect(parseResultDateToIso('2012-01-01')).toEqual({
                iso: '2012-01-01',
                year: 2012,
                ts: Date.UTC(2012, 0, 1)
            });
            expect(parseResultDateToIso('2013-12-31T00:00:00Z')).toEqual({
                iso: '2013-12-31',
                year: 2013,
                ts: Date.UTC(2013, 11, 31)
            });
            expect(parseResultDateToIso('06 Dec 2013')).toEqual({
                iso: '2013-12-06',
                year: 2013,
                ts: Date.UTC(2013, 11, 6)
            });
            expect(parseResultDateToIso('05/10/2012')).toEqual({
                iso: '2012-05-10',
                year: 2012,
                ts: Date.UTC(2012, 4, 10)
            });
            expect(parseResultDateToIso(new Date(Date.UTC(2025, 6, 12)))).toEqual({
                iso: '2025-07-12',
                year: 2025,
                ts: Date.UTC(2025, 6, 12)
            });
        });

        test('returns null for invalid or empty dates', () => {
            expect(parseResultDateToIso(null)).toBeNull();
            expect(parseResultDateToIso('')).toBeNull();
            expect(parseResultDateToIso('2013-02-30')).toBeNull();
            expect(parseResultDateToIso('not-a-date')).toBeNull();
        });
    });

    describe('buildHistoricalNamesByShard', () => {
        test('Jacque Payne (usaw/76/156776 & iwf/45/8245): fixes inverted IWF date span and attributes per shard', () => {
            const byShard = buildHistoricalNamesByShard({
                usawAthleteName: 'Jacque Payne',
                iwfAthleteName: 'Jaque Tiara PAYNE',
                usawResults: [
                    { lifter_name: 'Jacque Payne', date: '2016-05-07' },
                    { lifter_name: 'Jacque Payne', date: '2012-03-03' }
                ],
                iwfResults: [
                    // Intentionally unordered / DESC as returned by SQL
                    { lifter_name: 'Jaque Tiara PAYNE', date: 'Dec 06, 2013' },
                    { lifter_name: 'Jaque Tiara PAYNE', date: 'May 10, 2012' }
                ]
            });

            expect(byShard.usaw).toEqual([
                {
                    name: 'Jaque Tiara PAYNE',
                    source: 'iwf',
                    kind: 'federation_name',
                    start_year: 2012,
                    end_year: 2013,
                    first_seen: '2012-05-10',
                    last_seen: '2013-12-06',
                    meet_count: 2
                }
            ]);

            expect(byShard.iwf).toEqual([
                {
                    name: 'Jacque Payne',
                    source: 'usaw',
                    kind: 'federation_name',
                    start_year: 2012,
                    end_year: 2016,
                    first_seen: '2012-03-03',
                    last_seen: '2016-05-07',
                    meet_count: 2
                }
            ]);
            expect(byShard.iwf.some(e => e.name === 'Jaque Tiara PAYNE')).toBe(false);
        });

        test('Kristen Pearn (usaw/57/1088857 & iwf/66/22166): tags IWF name as federation_name and omits self on IWF shard', () => {
            const byShard = buildHistoricalNamesByShard({
                usawAthleteName: 'Kristen Pearn',
                iwfAthleteName: 'PEARN KRISTEN LEANNE',
                usawResults: [
                    { lifter_name: 'Kristen Pearn', date: '2025-06-21' },
                    { lifter_name: 'Kristen Pearn', date: '2023-11-11' }
                ],
                iwfResults: [
                    { lifter_name: 'PEARN KRISTEN LEANNE', date: 'Jul 12, 2025' }
                ]
            });

            expect(byShard.usaw).toEqual([
                {
                    name: 'PEARN KRISTEN LEANNE',
                    source: 'iwf',
                    kind: 'federation_name',
                    start_year: 2025,
                    end_year: 2025,
                    first_seen: '2025-07-12',
                    last_seen: '2025-07-12',
                    meet_count: 1
                }
            ]);

            expect(byShard.iwf).toEqual([
                {
                    name: 'Kristen Pearn',
                    source: 'usaw',
                    kind: 'federation_name',
                    start_year: 2023,
                    end_year: 2025,
                    first_seen: '2023-11-11',
                    last_seen: '2025-06-21',
                    meet_count: 2
                }
            ]);
            expect(byShard.iwf.some(e => e.name === 'PEARN KRISTEN LEANNE')).toBe(false);
        });

        test('Angelica Truett / Angelica Romero (usaw/46/1030146): classifies intra-USAW former name as kind: "former"', () => {
            const byShard = buildHistoricalNamesByShard({
                usawAthleteName: 'Angelica Truett',
                usawResults: [
                    { lifter_name: 'Angelica Truett', date: '2026-06-01' },
                    { lifter_name: 'Angelica Romero', date: '2026-02-15' },
                    { lifter_name: 'Angelica Romero', date: '2018-04-14' }
                ]
            });

            expect(byShard.usaw).toEqual([
                {
                    name: 'Angelica Romero',
                    source: 'usaw',
                    kind: 'former',
                    start_year: 2018,
                    end_year: 2026,
                    first_seen: '2018-04-14',
                    last_seen: '2026-02-15',
                    meet_count: 2
                }
            ]);
        });

        test('ignores case-only and whitespace-only differences across federations', () => {
            const byShard = buildHistoricalNamesByShard({
                usawAthleteName: 'Kristen Pearn',
                iwfAthleteName: 'KRISTEN   PEARN',
                usawResults: [{ lifter_name: 'Kristen Pearn', date: '2025-01-10' }],
                iwfResults: [{ lifter_name: 'KRISTEN   PEARN', date: 'Jul 12, 2025' }]
            });

            expect(byShard.usaw).toEqual([]);
            expect(byShard.iwf).toEqual([]);
        });

        test('preserves exclusion rules for typos, email/digit defects, and admin_review_queue display_former_name === false', () => {
            const byShard = buildHistoricalNamesByShard({
                usawAthleteName: 'Darius Castillo',
                usawResults: [
                    { lifter_name: 'Darius Castillo', date: '2025-05-01' },
                    { lifter_name: 'Darius Castllo', date: '2024-03-01' }, // clerical typo
                    { lifter_name: 'darius@example.com', date: '2023-03-01' }, // email artifact
                    { lifter_name: 'Darius 123', date: '2023-01-01' }, // numeric artifact
                    { lifter_name: 'Darius Oldname', date: '2022-02-01' } // suppressed via review queue
                ],
                nameChangeReviews: [
                    {
                        category: 'name_change_merge',
                        status: 'RESOLVED',
                        display_former_name: false,
                        former_name: 'Darius Oldname',
                        primary_name: 'Darius Oldname',
                        candidate_name: 'Darius Castillo'
                    }
                ]
            });

            expect(byShard.usaw).toEqual([]);
        });

        test('preserves approved admin_review_queue name_change_merge with display_former_name !== false', () => {
            const byShard = buildHistoricalNamesByShard({
                usawAthleteName: 'Angelica Truett',
                usawResults: [
                    { lifter_name: 'Angelica Truett', date: '2026-06-01' }
                ],
                nameChangeReviews: [
                    {
                        category: 'name_change_merge',
                        status: 'APPROVED',
                        display_former_name: true,
                        former_name: 'Angelica Romero',
                        former_start_year: 2018,
                        former_end_year: 2021,
                        former_meet_count: 4
                    }
                ]
            });

            expect(byShard.usaw).toEqual([
                {
                    name: 'Angelica Romero',
                    source: 'usaw',
                    kind: 'former',
                    start_year: 2018,
                    end_year: 2021,
                    first_seen: null,
                    last_seen: null,
                    meet_count: 4
                }
            ]);
        });

        test('attributes OWLCMS names with source: "owlcms" and anchors OWLCMS shard historical_names on owlcms_athlete_name', () => {
            const byShard = buildHistoricalNamesByShard({
                usawAthleteName: 'Jane Smith',
                owlcmsAthleteName: 'SMITH, Jane',
                usawResults: [{ lifter_name: 'Jane Smith', date: '2025-04-01' }],
                owlcmsResults: [
                    { lifter_name: 'SMITH, Jane', date: '2025-08-10' },
                    { lifter_name: 'DOE, Jane', date: '2023-05-15' }
                ]
            });

            expect(byShard.usaw).toEqual([
                {
                    name: 'SMITH, Jane',
                    source: 'owlcms',
                    kind: 'federation_name',
                    start_year: 2025,
                    end_year: 2025,
                    first_seen: '2025-08-10',
                    last_seen: '2025-08-10',
                    meet_count: 1
                },
                {
                    name: 'DOE, Jane',
                    source: 'owlcms',
                    kind: 'federation_name',
                    start_year: 2023,
                    end_year: 2023,
                    first_seen: '2023-05-15',
                    last_seen: '2023-05-15',
                    meet_count: 1
                }
            ]);

            expect(byShard.owlcms).toEqual([
                {
                    name: 'DOE, Jane',
                    source: 'owlcms',
                    kind: 'federation_name',
                    start_year: 2023,
                    end_year: 2023,
                    first_seen: '2023-05-15',
                    last_seen: '2023-05-15',
                    meet_count: 1
                },
                {
                    name: 'Jane Smith',
                    source: 'usaw',
                    kind: 'federation_name',
                    start_year: 2025,
                    end_year: 2025,
                    first_seen: '2025-04-01',
                    last_seen: '2025-04-01',
                    meet_count: 1
                }
            ]);
            expect(byShard.owlcms.some(e => e.name === 'SMITH, Jane')).toBe(false);
        });

        test('Isabella Brown (owlcms-2696) / BROWN Isabella Janay Macmillan (iwf-18463): anchors OWLCMS shard on owlcms_athlete_name with linked IWF name toggle-gated', () => {
            const byShard = buildHistoricalNamesByShard({
                iwfAthleteName: 'BROWN Isabella Janay Macmillan',
                owlcmsAthleteName: 'Isabella Brown',
                iwfResults: [
                    { lifter_name: 'BROWN Isabella Janay Macmillan', date: 'Jul 12, 2025' }
                ],
                owlcmsResults: [
                    { lifter_name: 'Isabella Brown', date: '2022-05-14' }
                ],
                owlcmsClusterNames: ['Isabella Brown']
            });

            expect(byShard.iwf).toEqual([
                {
                    name: 'Isabella Brown',
                    source: 'owlcms',
                    kind: 'federation_name',
                    start_year: 2022,
                    end_year: 2022,
                    first_seen: '2022-05-14',
                    last_seen: '2022-05-14',
                    meet_count: 1
                }
            ]);
            expect(byShard.iwf.some(e => e.name === 'BROWN Isabella Janay Macmillan')).toBe(false);

            expect(byShard.owlcms).toEqual([
                {
                    name: 'BROWN Isabella Janay Macmillan',
                    source: 'iwf',
                    kind: 'federation_name',
                    start_year: 2025,
                    end_year: 2025,
                    first_seen: '2025-07-12',
                    last_seen: '2025-07-12',
                    meet_count: 1
                }
            ]);
            expect(byShard.owlcms.some(e => e.name === 'Isabella Brown')).toBe(false);
        });

        test('Aizen-Alexandre Villeneuve (#295) / Aizen Alexandre Villeneuve (#822): preserves hyphen/punctuation alternate name across intra-OWLCMS cluster', () => {
            const byShard = buildHistoricalNamesByShard({
                owlcmsAthleteName: 'Aizen-Alexandre Villeneuve',
                owlcmsResults: [
                    { lifter_name: 'Aizen-Alexandre Villeneuve', date: '2025-03-15' },
                    { lifter_name: 'Aizen Alexandre Villeneuve', date: '2024-05-11' }
                ],
                owlcmsClusterNames: [
                    'Aizen-Alexandre Villeneuve',
                    'Aizen Alexandre Villeneuve'
                ]
            });

            expect(byShard.owlcms).toEqual([
                {
                    name: 'Aizen Alexandre Villeneuve',
                    source: 'owlcms',
                    kind: 'federation_name',
                    start_year: 2024,
                    end_year: 2024,
                    first_seen: '2024-05-11',
                    last_seen: '2024-05-11',
                    meet_count: 1
                }
            ]);
            expect(byShard.owlcms.some(e => e.name === 'Aizen-Alexandre Villeneuve')).toBe(false);
        });

        test('Thierry Gauthier (#3518) / Thierry Gauhtier (#2925): SUPPRESS_TYPO sets canonical display name and excludes misspelled peer from historical_names', () => {
            const aliasPolicies = [
                {
                    alias_id: 'alias-3518-2925',
                    canonical_display_name: 'Thierry Gauthier',
                    suppress_alternate_name: true,
                    updated_at: '2026-12-15T22:00:00Z',
                    federations: ['owlcms'],
                    endpoint_names: ['Thierry Gauhtier', 'Thierry Gauthier']
                }
            ];

            const policy = resolveClusterNamePolicy({ aliasPolicies });
            expect(policy.canonicalDisplayName).toBe('Thierry Gauthier');
            expect(policy.canonicalScope).toBe('owlcms');
            expect(policy.suppressedAlternateNorms.has('thierry gauhtier')).toBe(true);
            expect(policy.suppressedAlternateNorms.has('thierry gauthier')).toBe(false);

            const byShard = buildHistoricalNamesByShard({
                owlcmsAthleteName: 'Thierry Gauhtier', // Lower ID (#2925) selected by ORDER BY id ASC
                owlcmsResults: [
                    { lifter_name: 'Thierry Gauhtier', date: '2024-06-01' },
                    { lifter_name: 'Thierry Gauthier', date: '2023-05-10' }
                ],
                owlcmsClusterNames: ['Thierry Gauhtier', 'Thierry Gauthier'],
                aliasPolicies
            });

            expect(byShard.owlcms).toEqual([]);
        });

        test('SHOW_ALTERNATE on athlete_aliases overrides primary display name while preserving legitimate alternate spelling in historical_names', () => {
            const aliasPolicies = [
                {
                    alias_id: 'alias-show-alt',
                    canonical_display_name: 'Thierry Gauthier',
                    suppress_alternate_name: false,
                    updated_at: '2026-12-15T22:00:00Z',
                    federations: ['owlcms'],
                    endpoint_names: ['Thierry Gauthier-Tremblay', 'Thierry Gauthier']
                }
            ];

            const byShard = buildHistoricalNamesByShard({
                owlcmsAthleteName: 'Thierry Gauthier-Tremblay',
                owlcmsResults: [
                    { lifter_name: 'Thierry Gauthier-Tremblay', date: '2024-06-01' },
                    { lifter_name: 'Thierry Gauthier', date: '2023-05-10' }
                ],
                owlcmsClusterNames: ['Thierry Gauthier-Tremblay', 'Thierry Gauthier'],
                aliasPolicies
            });

            expect(byShard.owlcms).toEqual([
                {
                    name: 'Thierry Gauthier-Tremblay',
                    source: 'owlcms',
                    kind: 'federation_name',
                    start_year: 2024,
                    end_year: 2024,
                    first_seen: '2024-06-01',
                    last_seen: '2024-06-01',
                    meet_count: 1
                }
            ]);
        });

        test('Standalone OWLCMS & IWF data_hygiene_typo reviews survive re-scrape/re-upload and suppress the misspelled original name', () => {
            const iwfReviews = [
                {
                    category: 'data_hygiene_typo',
                    status: 'RESOLVED',
                    primary_entity_type: 'iwf_lifters',
                    resolution_action: 'APPROVE_CORRECTION',
                    canonical_display_name: 'SMITH John',
                    original_name: 'SMTIH John',
                    suppress_original_name: true,
                    suppressed_names: ['SMTIH John'],
                    resolved_at: '2026-12-15T22:10:00Z'
                }
            ];

            const policy = resolveClusterNamePolicy({ nameChangeReviews: iwfReviews });
            expect(policy.canonicalDisplayName).toBe('SMITH John');
            expect(policy.canonicalScope).toBe('iwf');
            expect(policy.suppressedAlternateNorms.has('smtih john')).toBe(true);

            // Simulate re-scrape where iwf_lifters.athlete_name and iwf_meet_results.lifter_name still carry the typo
            const byShard = buildHistoricalNamesByShard({
                iwfAthleteName: 'SMTIH John',
                iwfResults: [
                    { lifter_name: 'SMTIH John', date: 'Jul 12, 2025' }
                ],
                nameChangeReviews: iwfReviews
            });

            expect(byShard.iwf).toEqual([]);
        });

        test('More recent data_hygiene_typo resolution takes precedence over an older athlete_aliases canonical_display_name and never self-suppresses', () => {
            const policy = resolveClusterNamePolicy({
                aliasPolicies: [
                    {
                        alias_id: 'alias-older',
                        canonical_display_name: 'Thierry Gauhtier',
                        suppress_alternate_name: true,
                        updated_at: '2026-12-10T10:00:00Z',
                        federations: ['owlcms'],
                        endpoint_names: ['Thierry Gauhtier', 'Thierry Gauthier']
                    }
                ],
                nameChangeReviews: [
                    {
                        category: 'data_hygiene_typo',
                        status: 'RESOLVED',
                        primary_entity_type: 'owlcms_lifters',
                        resolution_action: 'APPROVE_CORRECTION',
                        canonical_display_name: 'Thierry Gauthier',
                        original_name: 'Thierry Gauhtier',
                        suppress_original_name: true,
                        suppressed_names: ['Thierry Gauhtier'],
                        resolved_at: '2026-12-15T22:15:00Z'
                    }
                ]
            });

            expect(policy.canonicalDisplayName).toBe('Thierry Gauthier');
            expect(policy.suppressedAlternateNorms.has('thierry gauhtier')).toBe(true);
            expect(policy.suppressedAlternateNorms.has('thierry gauthier')).toBe(false);
        });

        test('Standalone IWF (/athlete/iwf/13310): suppresses Busranur DALMIZRAK (2016) via athlete_name_overrides and merges manual_former_names', () => {
            const byShard = buildHistoricalNamesByShard({
                iwfAthleteName: 'Busranur DALMIZRAK',
                iwfResults: [
                    { lifter_name: 'Busranur DALMIZRAK', date: 'Dec 06, 2016' }
                ],
                nameOverrides: [
                    {
                        entity_type: 'iwf_lifters',
                        entity_id: 13310,
                        canonical_display_name: 'DALMIZRAK Busranur',
                        suppressed_names: ['  busranur   dalmizrak '],
                        manual_former_names: [
                            { name: 'NUR DALMIZRAK Busra', start_year: null, end_year: null, kind: 'former' },
                            { name: 'DALMIZRAK B.', start_year: 2018, end_year: 2020, kind: 'former' }
                        ],
                        updated_at: '2026-12-16T15:00:00Z'
                    }
                ]
            });

            expect(byShard.iwf).toEqual([
                {
                    name: 'NUR DALMIZRAK Busra',
                    source: 'iwf',
                    kind: 'former',
                    start_year: null,
                    end_year: null,
                    first_seen: null,
                    last_seen: null,
                    meet_count: 0,
                    manual: true
                },
                {
                    name: 'DALMIZRAK B.',
                    source: 'iwf',
                    kind: 'former',
                    start_year: 2018,
                    end_year: 2020,
                    first_seen: null,
                    last_seen: null,
                    meet_count: 0,
                    manual: true
                }
            ]);
        });

        test('Standalone IWF data_hygiene_typo review with current_name suppresses result-level spelling even when original_name matches canonical', () => {
            const byShard = buildHistoricalNamesByShard({
                iwfAthleteName: 'DALMIZRAK Busranur',
                iwfResults: [
                    { lifter_name: 'Busranur DALMIZRAK', date: 'Dec 06, 2016' }
                ],
                nameChangeReviews: [
                    {
                        category: 'data_hygiene_typo',
                        status: 'RESOLVED',
                        primary_entity_type: 'iwf_lifters',
                        resolution_action: 'APPROVE_CORRECTION',
                        canonical_display_name: 'DALMIZRAK Busranur',
                        original_name: 'DALMIZRAK Busranur',
                        current_name: 'Busranur DALMIZRAK',
                        suppress_original_name: true,
                        suppressed_names: [],
                        resolved_at: '2026-12-16T14:00:00Z'
                    }
                ]
            });

            expect(byShard.iwf).toEqual([]);
        });

        test('Authoritative athlete_name_overrides supersedes legacy data_hygiene_typo suppressions so manual_former_names are emitted', () => {
            const nameChangeReviews = [
                {
                    category: 'data_hygiene_typo',
                    status: 'RESOLVED',
                    primary_entity_type: 'iwf_lifters',
                    resolution_action: 'APPROVE_CORRECTION',
                    canonical_display_name: 'DALMIZRAK Busranur',
                    original_name: 'NUR DALMIZRAK Busra',
                    current_name: 'Busranur DALMIZRAK',
                    suppress_original_name: true,
                    suppressed_names: ['NUR DALMIZRAK Busra', 'Busranur DALMIZRAK'],
                    resolved_at: '2026-12-16T10:00:00Z'
                }
            ];
            const nameOverrides = [
                {
                    entity_type: 'iwf_lifters',
                    entity_id: 52590,
                    canonical_display_name: 'DALMIZRAK Busranur',
                    suppressed_names: ['Busranur DALMIZRAK'],
                    manual_former_names: [
                        { name: 'NUR DALMIZRAK Busra', start_year: 2014, end_year: 2014, kind: 'former' }
                    ],
                    updated_at: '2026-12-16T12:00:00Z'
                }
            ];

            const policy = resolveClusterNamePolicy({ nameChangeReviews, nameOverrides });
            expect(policy.suppressedNames).toEqual(['Busranur DALMIZRAK']);
            expect(policy.manualFormerNames).toHaveLength(1);

            const byShard = buildHistoricalNamesByShard({
                iwfAthleteName: 'Busranur DALMIZRAK',
                iwfResults: [
                    { lifter_name: 'Busranur DALMIZRAK', date: 'Dec 06, 2016' }
                ],
                nameChangeReviews,
                nameOverrides
            });

            expect(byShard.iwf).toEqual([
                {
                    name: 'NUR DALMIZRAK Busra',
                    source: 'iwf',
                    kind: 'former',
                    start_year: 2014,
                    end_year: 2014,
                    first_seen: null,
                    last_seen: null,
                    meet_count: 0,
                    manual: true
                }
            ]);
        });
    });
});
