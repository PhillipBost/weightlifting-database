const {
    buildUsawExternalLinks,
    detectAndStageShardConflicts
} = require('../scripts/production/assembler');

describe('assembler USAW external_links & conflicting shard alerts', () => {
    describe('buildUsawExternalLinks', () => {
        test('emits url, lifter_id, membership_number (including null), and internal_id for every distinct USAW profile', () => {
            const links = buildUsawExternalLinks([
                { lifter_id: 36739, athlete_name: 'Amelia Phillips', internal_id: 52092, membership_number: '1059140' },
                { lifter_id: 198694, athlete_name: 'Amelia Phillips', internal_id: 46293, membership_number: null },
                { lifter_id: 36739, athlete_name: 'Amelia Phillips', internal_id: 52092, membership_number: '1059140' }
            ]);

            expect(links).toEqual([
                {
                    type: 'usaw',
                    url: 'https://usaweightlifting.sport80.com/public/rankings/member/52092',
                    lifter_id: 36739,
                    membership_number: '1059140',
                    internal_id: 52092
                },
                {
                    type: 'usaw',
                    url: 'https://usaweightlifting.sport80.com/public/rankings/member/46293',
                    lifter_id: 198694,
                    membership_number: null,
                    internal_id: 46293
                }
            ]);
        });

        test('falls back to row.internal_id when usaw_profiles is empty', () => {
            const links = buildUsawExternalLinks([], {
                usaw_internal_id: 12345,
                internal_id: 98765,
                membership_number: '1002003'
            });

            expect(links).toEqual([
                {
                    type: 'usaw',
                    url: 'https://usaweightlifting.sport80.com/public/rankings/member/98765',
                    lifter_id: 12345,
                    membership_number: '1002003',
                    internal_id: 98765
                }
            ]);
        });
    });

    describe('detectAndStageShardConflicts', () => {
        test('stages conflicting_shard_write when 2+ distinct usaw_lifters share a membership_number shard key', async () => {
            const queries = [];
            const mockClient = {
                query: jest.fn(async (sql, params) => {
                    queries.push({ sql, params });
                    if (sql.includes('FROM public.usaw_lifters')) {
                        return {
                            rows: [
                                { lifter_id: 101, athlete_name: 'Jane Doe', internal_id: 5001, membership_number: '1050001' },
                                { lifter_id: 202, athlete_name: 'Jane Doe', internal_id: 5002, membership_number: '1050001' }
                            ]
                        };
                    }
                    if (sql.includes('SELECT id') && sql.includes('public.admin_review_queue')) {
                        return { rows: [] };
                    }
                    if (sql.includes('INSERT INTO public.admin_review_queue')) {
                        return { rows: [{ id: 77 }] };
                    }
                    return { rows: [] };
                })
            };

            const alerts = await detectAndStageShardConflicts(mockClient, {
                usawProfiles: [
                    { lifter_id: 101, athlete_name: 'Jane Doe', internal_id: 5001, membership_number: '1050001' }
                ],
                shardIds: { usaw_ids: ['1050001'] },
                hasManualUsawMerge: false
            });

            expect(alerts).toEqual([
                { staged: true, id: 77, conflictReason: 'shared_membership_shard_key', shardKey: '1050001' }
            ]);
            const insertCall = queries.find(q => q.sql.includes('INSERT INTO public.admin_review_queue'));
            expect(insertCall).toBeTruthy();
            const evidence = JSON.parse(insertCall.params[3]);
            expect(evidence).toMatchObject({
                shard_key: '1050001',
                conflict_reason: 'shared_membership_shard_key',
                conflicting_lifter_ids: [101, 202],
                conflicting_internal_ids: ['5001', '5002']
            });
        });

        test('deduplicates when a PENDING conflicting_shard_write alert already exists', async () => {
            const mockClient = {
                query: jest.fn(async (sql) => {
                    if (sql.includes('FROM public.usaw_lifters')) {
                        return {
                            rows: [
                                { lifter_id: 101, athlete_name: 'Jane Doe', internal_id: 5001, membership_number: '1050001' },
                                { lifter_id: 202, athlete_name: 'Jane Doe', internal_id: 5002, membership_number: '1050001' }
                            ]
                        };
                    }
                    if (sql.includes('SELECT id') && sql.includes('public.admin_review_queue')) {
                        return { rows: [{ id: 42 }] };
                    }
                    return { rows: [] };
                })
            };

            const alerts = await detectAndStageShardConflicts(mockClient, {
                usawProfiles: [
                    { lifter_id: 101, athlete_name: 'Jane Doe', internal_id: 5001, membership_number: '1050001' }
                ],
                shardIds: { usaw_ids: ['1050001'] },
                hasManualUsawMerge: false
            });

            expect(alerts).toEqual([
                { staged: false, reason: 'duplicate_pending', existingId: 42 }
            ]);
        });

        test('stages conflicting_shard_write when a shard aggregates 2+ distinct USAW internal_ids without manual merge', async () => {
            const mockClient = {
                query: jest.fn(async (sql) => {
                    if (sql.includes('FROM public.usaw_lifters')) {
                        return {
                            rows: [
                                { lifter_id: 36739, athlete_name: 'Amelia Phillips', internal_id: 52092, membership_number: '1059140' }
                            ]
                        };
                    }
                    if (sql.includes('SELECT id') && sql.includes('public.admin_review_queue')) {
                        return { rows: [] };
                    }
                    if (sql.includes('INSERT INTO public.admin_review_queue')) {
                        return { rows: [{ id: 88 }] };
                    }
                    return { rows: [] };
                })
            };

            const alerts = await detectAndStageShardConflicts(mockClient, {
                usawProfiles: [
                    { lifter_id: 36739, athlete_name: 'Amelia Phillips', internal_id: 52092, membership_number: '1059140' },
                    { lifter_id: 198694, athlete_name: 'Amelia Phillips', internal_id: 46293, membership_number: '1031635' }
                ],
                shardIds: { usaw_ids: ['1059140'] },
                hasManualUsawMerge: false
            });

            expect(alerts).toEqual([
                { staged: true, id: 88, conflictReason: 'unverified_multi_internal_id_shard', shardKey: '1059140' }
            ]);
        });

        test('does not stage alerts for clean single-lifter shards or verified manual merges', async () => {
            const mockClient = {
                query: jest.fn(async (sql) => {
                    if (sql.includes('FROM public.usaw_lifters')) {
                        return {
                            rows: [
                                { lifter_id: 36739, athlete_name: 'Amelia Phillips', internal_id: 52092, membership_number: '1059140' }
                            ]
                        };
                    }
                    return { rows: [] };
                })
            };

            const alerts = await detectAndStageShardConflicts(mockClient, {
                usawProfiles: [
                    { lifter_id: 36739, athlete_name: 'Amelia Phillips', internal_id: 52092, membership_number: '1059140' },
                    { lifter_id: 198694, athlete_name: 'Amelia Phillips', internal_id: 46293, membership_number: '1031635' }
                ],
                shardIds: { usaw_ids: ['1059140'] },
                hasManualUsawMerge: true
            });

            expect(alerts).toEqual([]);
        });
    });
});
