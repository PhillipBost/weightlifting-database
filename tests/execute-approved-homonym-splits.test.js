const {
    executeSplit,
    resolveTriagedCardTarget,
    isUniquePerformanceCollision,
    comparePerformanceRows
} = require('../scripts/production/execute-approved-homonym-splits');

function buildJeremyWilliamsQueueItem() {
    return {
        id: '8e3860b1-d3ab-415a-9c94-e77ea0a6209b',
        status: 'APPROVED',
        title: 'Jeremy Williams (2 Distinct Athletes Collapsed)',
        primary_entity_id: 0,
        resolved_by: 'admin',
        resolved_at: '2026-11-30T23:20:00.000Z',
        evidence: {
            athlete_name: 'Jeremy Williams',
            sport80_verification: {
                status: 'VERIFIED_COMPLETE',
                batch_approvable: true,
                siblings: [
                    { lifter_id: 35467, internal_id: 61459 },
                    { lifter_id: 199013, internal_id: 26341 },
                    { lifter_id: 213866, internal_id: null }
                ],
                reassignments: [
                    {
                        result_id: 465198,
                        meet_id: 7421,
                        meet_name: '2026 USA Weightlifting National Championships, Powered by Rogue Fitness',
                        from_lifter_id: 213866,
                        to_lifter_id: 35467
                    }
                ]
            }
        }
    };
}

function buildDonorRow(overrides = {}) {
    return {
        result_id: 465198,
        lifter_id: 213866,
        meet_id: 7421,
        meet_name: '2026 USA Weightlifting National Championships, Powered by Rogue Fitness',
        date: '2026-06-27',
        age_category: "Open Men's",
        weight_class: '94kg',
        lifter_name: 'Jeremy Williams',
        body_weight_kg: '93.6',
        snatch_lift_1: '128',
        snatch_lift_2: '132',
        snatch_lift_3: '-136',
        best_snatch: '132',
        cj_lift_1: '-160',
        cj_lift_2: '-165',
        cj_lift_3: '-165',
        best_cj: '0',
        total: '0',
        created_at: '2026-07-07T19:28:51.952799',
        ...overrides
    };
}

function buildTargetRow(overrides = {}) {
    return {
        ...buildDonorRow(),
        result_id: 466550,
        lifter_id: 35467,
        created_at: '2026-07-07T22:46:34.588124',
        ...overrides
    };
}

/**
 * Minimal Supabase mock for executeSplit Sport80-verified path
 */
function createMockSupabase({
    donorRow,
    targetRows = [],
    updateError = null,
    deleteRows = [{ result_id: 465198 }]
}) {
    const calls = {
        updates: [],
        deletes: [],
        athleteShardUpserts: [],
        meetShardUpserts: [],
        queueUpdates: []
    };

    const client = {
        from(table) {
            if (table === 'usaw_meet_results') {
                return {
                    update(payload) {
                        const filters = {};
                        const chain = {
                            eq(col, val) {
                                filters[col] = val;
                                return chain;
                            },
                            async select() {
                                calls.updates.push({ table, payload, filters });
                                if (updateError) {
                                    return { data: null, error: updateError };
                                }
                                return { data: [{ result_id: filters.result_id }], error: null };
                            }
                        };
                        return chain;
                    },
                    delete() {
                        const filters = {};
                        const chain = {
                            eq(col, val) {
                                filters[col] = val;
                                return chain;
                            },
                            async select() {
                                calls.deletes.push({ table, filters });
                                return { data: deleteRows, error: null };
                            }
                        };
                        return chain;
                    },
                    select() {
                        const filters = {};
                        const chain = {
                            eq(col, val) {
                                filters[col] = val;
                                return chain;
                            },
                            async maybeSingle() {
                                if (filters.result_id === donorRow?.result_id) {
                                    return { data: donorRow, error: null };
                                }
                                return { data: null, error: null };
                            },
                            then(resolve, reject) {
                                Promise.resolve({ data: targetRows, error: null }).then(resolve, reject);
                            }
                        };
                        return chain;
                    }
                };
            }

            if (table === 'athlete_shard_queue') {
                return {
                    async upsert(rows, opts) {
                        calls.athleteShardUpserts.push({ rows, opts });
                        return { error: null };
                    }
                };
            }

            if (table === 'meet_shard_queue') {
                return {
                    async upsert(rows, opts) {
                        calls.meetShardUpserts.push({ rows, opts });
                        return { error: null };
                    }
                };
            }

            if (table === 'admin_review_queue') {
                return {
                    update(payload) {
                        return {
                            async eq(col, val) {
                                calls.queueUpdates.push({ payload, col, val });
                                return { error: null };
                            }
                        };
                    }
                };
            }

            throw new Error(`Unexpected table in mock: ${table}`);
        }
    };

    return { client, calls };
}

describe('execute-approved-homonym-splits collision handling', () => {
    let logSpy;

    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        logSpy.mockRestore();
    });

    test('detects PostgreSQL unique constraint collisions on meet_results_unique_performance_key', () => {
        expect(isUniquePerformanceCollision({ code: '23505', message: 'duplicate key value' })).toBe(true);
        expect(isUniquePerformanceCollision({ message: 'duplicate key value violates unique constraint "meet_results_unique_performance_key"' })).toBe(true);
        expect(isUniquePerformanceCollision({ code: '42P01', message: 'relation does not exist' })).toBe(false);
        expect(isUniquePerformanceCollision(null)).toBe(false);
    });

    test('compares performance rows across numeric and normalized text fields', () => {
        const donor = buildDonorRow({ body_weight_kg: '93.6', weight_class: '94kg' });
        const identicalTarget = buildTargetRow({ body_weight_kg: '93.60', weight_class: ' 94KG ' });
        expect(comparePerformanceRows(donor, identicalTarget)).toEqual({
            isExactDuplicate: true,
            diffs: []
        });

        const differingTarget = buildTargetRow({ best_cj: '165', total: '297' });
        const result = comparePerformanceRows(donor, differingTarget);
        expect(result.isExactDuplicate).toBe(false);
        expect(result.diffs).toEqual([
            { field: 'best_cj', donor: '0', target: '165' },
            { field: 'total', donor: '0', target: '297' }
        ]);
    });

    test('deletes redundant exact duplicate on collision, records evidence, refreshes shards, and resolves ticket', async () => {
        const { client, calls } = createMockSupabase({
            donorRow: buildDonorRow(),
            targetRows: [buildTargetRow()],
            updateError: {
                code: '23505',
                message: 'duplicate key value violates unique constraint "meet_results_unique_performance_key"'
            }
        });

        const summary = await executeSplit(buildJeremyWilliamsQueueItem(), {
            supabaseClient: client,
            dryRun: false
        });

        expect(summary.reassignments_applied).toBe(0);
        expect(summary.reassignments_deduplicated).toBe(1);
        expect(summary.deduplicated_collisions).toHaveLength(1);
        expect(summary.deduplicated_collisions[0]).toMatchObject({
            action: 'deleted_exact_duplicate',
            deleted_result_id: 465198,
            retained_result_id: 466550,
            from_lifter_id: 213866,
            to_lifter_id: 35467,
            meet_id: 7421,
            date: '2026-06-27',
            weight_class: '94kg'
        });

        expect(calls.deletes).toEqual([
            { table: 'usaw_meet_results', filters: { result_id: 465198, lifter_id: 213866 } }
        ]);
        expect(calls.athleteShardUpserts).toHaveLength(1);
        expect(calls.athleteShardUpserts[0].rows.map(r => r.entity_id).sort((a, b) => a - b)).toEqual([35467, 199013, 213866]);
        expect(calls.meetShardUpserts).toHaveLength(1);
        expect(calls.queueUpdates).toHaveLength(1);
        expect(calls.queueUpdates[0].payload.status).toBe('RESOLVED');
        expect(calls.queueUpdates[0].payload.evidence.execution_summary.reassignments_deduplicated).toBe(1);
    });

    test('fails safely without deleting when colliding target row has differing lifts or total', async () => {
        const { client, calls } = createMockSupabase({
            donorRow: buildDonorRow(),
            targetRows: [buildTargetRow({ best_cj: '165', total: '297' })],
            updateError: {
                code: '23505',
                message: 'duplicate key value violates unique constraint "meet_results_unique_performance_key"'
            }
        });

        await expect(
            executeSplit(buildJeremyWilliamsQueueItem(), {
                supabaseClient: client,
                dryRun: false
            })
        ).rejects.toThrow(/target result_id 466550 differs on \[best_cj: donor="0" vs target="165", total: donor="0" vs target="297"\]/);

        expect(calls.deletes).toHaveLength(0);
        expect(calls.queueUpdates).toHaveLength(0);
    });

    test('previews exact duplicate deduplication cleanly in dry-run mode without mutating database', async () => {
        const { client, calls } = createMockSupabase({
            donorRow: buildDonorRow(),
            targetRows: [buildTargetRow()]
        });

        const summary = await executeSplit(buildJeremyWilliamsQueueItem(), {
            supabaseClient: client,
            dryRun: true
        });

        expect(summary.reassignments_applied).toBe(0);
        expect(summary.reassignments_deduplicated).toBe(1);
        expect(summary.deduplicated_collisions[0].action).toBe('would_delete_exact_duplicate');
        expect(calls.updates).toHaveLength(0);
        expect(calls.deletes).toHaveLength(0);
        expect(calls.queueUpdates).toHaveLength(0);
    });

    test('surfaces differing performance collision during dry-run mode', async () => {
        const { client, calls } = createMockSupabase({
            donorRow: buildDonorRow(),
            targetRows: [buildTargetRow({ best_snatch: '135', total: '300' })]
        });

        await expect(
            executeSplit(buildJeremyWilliamsQueueItem(), {
                supabaseClient: client,
                dryRun: true
            })
        ).rejects.toThrow(/existing target row\(s\) are NOT identical/);

        expect(calls.deletes).toHaveLength(0);
        expect(calls.queueUpdates).toHaveLength(0);
    });
});

describe('execute-approved-homonym-splits lifter_id-first manual triage (PARTIAL / MISSING_INTERNAL_IDS)', () => {
    let logSpy;

    beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        logSpy.mockRestore();
    });

    test('resolveTriagedCardTarget prefers explicit assigned_lifter_id / target_lifter_id over swapped indices and null membership', () => {
        const splitPlan = {
            splits: [
                { lifter_id: 198653, membershipNumber: '1008229' },
                { lifter_id: 24678, membershipNumber: '1053969' },
                { lifter_id: 213852, membershipNumber: null }
            ]
        };
        const targetLifterIds = [198653, 24678, 213852];

        // Even if UI index assigned_to=0 refers to live-sorted order, explicit assigned_lifter_id wins
        expect(
            resolveTriagedCardTarget({ assigned_lifter_id: 24678, assigned_to: 0 }, splitPlan, targetLifterIds)
        ).toEqual({ targetId: 24678, splitIndex: 1, resolvedBy: 'lifter_id' });

        // Works for profiles with null membershipNumber
        expect(
            resolveTriagedCardTarget({ target_lifter_id: 213852 }, splitPlan, targetLifterIds)
        ).toEqual({ targetId: 213852, splitIndex: 2, resolvedBy: 'lifter_id' });

        // Works even if explicit lifter_id is not in split_plan.splits
        expect(
            resolveTriagedCardTarget({ assigned_lifter_id: 999999 }, splitPlan, targetLifterIds)
        ).toEqual({ targetId: 999999, splitIndex: -1, resolvedBy: 'lifter_id' });

        // Legacy fallback order: assigned_membership -> assigned_to -> assigned_person
        expect(
            resolveTriagedCardTarget({ assigned_membership: '1053969' }, splitPlan, targetLifterIds)
        ).toEqual({ targetId: 24678, splitIndex: 1, resolvedBy: 'membership_number' });

        expect(
            resolveTriagedCardTarget({ assigned_to: 2 }, splitPlan, targetLifterIds)
        ).toEqual({ targetId: 213852, splitIndex: 2, resolvedBy: 'assigned_to' });

        expect(
            resolveTriagedCardTarget({ assigned_person: 1 }, splitPlan, targetLifterIds)
        ).toEqual({ targetId: 198653, splitIndex: 0, resolvedBy: 'assigned_person' });
    });

    test('executes sport80_verification.reassignments and lifter_id-first multi-donor triage on manually approved MISSING_INTERNAL_IDS ticket', async () => {
        const calls = {
            usawLifterUpdates: [],
            resultUpdates: [],
            resultDeletes: [],
            athleteShardUpserts: [],
            meetShardUpserts: [],
            queueUpdates: []
        };

        const mockDb = {
            from(table) {
                if (table === 'usaw_lifters') {
                    return {
                        update(payload) {
                            return {
                                async eq(col, val) {
                                    calls.usawLifterUpdates.push({ payload, col, val });
                                    return { error: null };
                                }
                            };
                        }
                    };
                }
                if (table === 'usaw_meet_results') {
                    return {
                        update(payload) {
                            const filters = {};
                            const chain = {
                                in(col, vals) {
                                    filters[col] = vals;
                                    return chain;
                                },
                                eq(col, val) {
                                    filters[col] = val;
                                    return chain;
                                },
                                ilike(col, val) {
                                    filters[col] = val;
                                    return chain;
                                },
                                async select() {
                                    calls.resultUpdates.push({ payload, filters });
                                    if (filters.result_id) {
                                        return { data: [{ result_id: filters.result_id }], error: null };
                                    }
                                    return { data: [], error: null };
                                }
                            };
                            return chain;
                        },
                        select() {
                            const filters = {};
                            const chain = {
                                eq(col, val) {
                                    filters[col] = val;
                                    return chain;
                                },
                                ilike(col, val) {
                                    filters[col] = val;
                                    return chain;
                                },
                                then(resolve, reject) {
                                    // Lookup for legacy meet_id=3627 without result_id on donor lifter_id=24678
                                    const rows = (filters.meet_id === 3627 && filters.lifter_id === 24678)
                                        ? [{ result_id: 263247, lifter_id: 24678, meet_id: 3627, meet_name: 'Cold Iron Classic' }]
                                        : [];
                                    Promise.resolve({ data: rows, error: null }).then(resolve, reject);
                                }
                            };
                            return chain;
                        }
                    };
                }
                if (table === 'athlete_shard_queue') {
                    return {
                        async upsert(rows, opts) {
                            calls.athleteShardUpserts.push({ rows, opts });
                            return { error: null };
                        }
                    };
                }
                if (table === 'meet_shard_queue') {
                    return {
                        async upsert(rows, opts) {
                            calls.meetShardUpserts.push({ rows, opts });
                            return { error: null };
                        }
                    };
                }
                if (table === 'admin_review_queue') {
                    return {
                        update(payload) {
                            return {
                                async eq(col, val) {
                                    calls.queueUpdates.push({ payload, col, val });
                                    return { error: null };
                                }
                            };
                        }
                    };
                }
                throw new Error(`Unexpected table: ${table}`);
            }
        };

        const abigailTicket = {
            id: '7a6f5e61-4e73-4070-9060-3bee52ab4b0d',
            status: 'APPROVED',
            title: 'Abigail Cooper (2 Distinct Athletes Collapsed)',
            primary_entity_id: 0,
            resolved_by: 'admin',
            resolved_at: '2026-11-30T23:55:00.000Z',
            evidence: {
                athlete_name: 'Abigail Cooper',
                split_plan: {
                    originalAthleteName: 'Abigail Cooper',
                    splits: [
                        { lifter_id: 198653, membershipNumber: '1008229', competitions: [1959] },
                        { lifter_id: 24678, membershipNumber: '1053969', competitions: [] },
                        { lifter_id: 213852, membershipNumber: null, competitions: [] }
                    ],
                    unidentifiedCompetitions: [
                        {
                            // Manually reassigned from lifter 24678 -> 198653 using explicit assigned_lifter_id,
                            // even though assigned_to=1 reflects a reordered UI list
                            meet_id: 3627,
                            date: '2019-01-26',
                            lifter_id: 24678,
                            assigned_lifter_id: 198653,
                            assigned_to: 1
                        }
                    ]
                },
                sport80_verification: {
                    status: 'MISSING_INTERNAL_IDS',
                    batch_approvable: false,
                    reassignments: [
                        {
                            result_id: 465183,
                            meet_id: 7421,
                            meet_name: '2026 USA Weightlifting National Championships, Powered by Rogue Fitness',
                            from_lifter_id: 213852,
                            to_lifter_id: 24678
                        }
                    ]
                }
            }
        };

        const summary = await executeSplit(abigailTicket, {
            supabaseClient: mockDb,
            dryRun: false
        });

        expect(summary.verified_reassignments_applied).toBe(1);
        expect(summary.triaged_meets_reassigned).toBe(1);
        expect(summary.reassignments_deduplicated).toBe(0);

        // Both exact result_id moves executed against their true donors
        expect(calls.resultUpdates).toEqual([
            expect.objectContaining({
                payload: expect.objectContaining({ lifter_id: 24678 }),
                filters: { result_id: 465183, lifter_id: 213852 }
            }),
            expect.objectContaining({
                payload: expect.objectContaining({ lifter_id: 198653 }),
                filters: { result_id: 263247, lifter_id: 24678 }
            })
        ]);

        // All 3 lifters and both meets enqueued for shard refresh, and ticket marked RESOLVED
        expect(calls.athleteShardUpserts[0].rows.map(r => r.entity_id).sort((a, b) => a - b)).toEqual([24678, 198653, 213852]);
        expect(calls.meetShardUpserts).toHaveLength(1);
        expect(calls.queueUpdates).toHaveLength(1);
        expect(calls.queueUpdates[0].payload.status).toBe('RESOLVED');
    });
});
