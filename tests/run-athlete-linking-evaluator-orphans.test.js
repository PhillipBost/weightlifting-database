const {
    lookupAthleteProfileById,
    handleMissingSourceEvaluation,
    shouldSkipBroadBlacklist,
    buildAliasComponentIndex,
    dedupeCandidatesByComponent,
    insertAlias,
    updateEvaluationIfUnchanged
} = require('../scripts/production/run-athlete-linking-evaluator.js');

function createMockSupabaseClient(responsesByTable = {}, deleteResponse = { error: null }) {
    const deleteCalls = [];
    return {
        deleteCalls,
        from(table) {
            return {
                select() {
                    return {
                        eq() {
                            return {
                                async maybeSingle() {
                                    if (responsesByTable[table]) {
                                        return responsesByTable[table];
                                    }
                                    return { data: null, error: null };
                                }
                            };
                        }
                    };
                },
                delete() {
                    return {
                        async eq(column, value) {
                            deleteCalls.push({ table, column, value });
                            return deleteResponse;
                        }
                    };
                }
            };
        }
    };
}

describe('run-athlete-linking-evaluator orphan lookup & pruning safety', () => {
    describe('alias rejection safeguards', () => {
        test('does not reevaluate a broad blacklist, including targeted runs', () => {
            expect(shouldSkipBroadBlacklist({ is_blacklisted: true }, new Set())).toBe(true);
            expect(shouldSkipBroadBlacklist({ is_blacklisted: true }, new Set([12]))).toBe(false);
            expect(shouldSkipBroadBlacklist({ is_blacklisted: false }, new Set())).toBe(false);
        });

        test.each([
            [{ data: [], error: null }, false, false],
            [{ data: [{ id: 'edge' }], error: null }, true, false],
            [{ data: null, error: { code: '23505' } }, false, true],
            [{ data: null, error: { code: '23514' } }, false, false]
        ])('distinguishes inserted, duplicate, and rejected edges', async (response, inserted, alreadyExists) => {
            const select = jest.fn().mockResolvedValue(response);
            const insert = jest.fn().mockReturnValue({ select });
            const client = { from: jest.fn().mockReturnValue({ insert }) };
            const result = await insertAlias(client, { usaw_lifter_id: 1, iwf_db_lifter_id: 2 });
            expect(result).toMatchObject({ inserted, alreadyExists });
        });

        test('preserves a concurrently changed evaluation', async () => {
            const select = jest.fn().mockResolvedValue({ data: [], error: null });
            const query = { eq: jest.fn(), select };
            query.eq.mockReturnValue(query);
            const client = { from: jest.fn().mockReturnValue({ update: jest.fn().mockReturnValue(query) }) };
            const updated = await updateEvaluationIfUnchanged(client, {
                evaluation_id: 7,
                updated_at: '2026-12-10T00:00:00Z'
            }, { status: 'MATCHED' });
            expect(updated).toBe(false);
            expect(query.eq).toHaveBeenCalledWith('updated_at', '2026-12-10T00:00:00Z');
        });

        test('surfaces evaluation update errors', async () => {
            const query = { eq: jest.fn(), select: jest.fn().mockResolvedValue({
                data: null, error: { message: 'update failed' }
            }) };
            query.eq.mockReturnValue(query);
            const client = { from: jest.fn().mockReturnValue({ update: jest.fn().mockReturnValue(query) }) };
            await expect(updateEvaluationIfUnchanged(client, {
                evaluation_id: 7, updated_at: '2026-12-10T00:00:00Z'
            }, { status: 'MATCHED' })).rejects.toThrow('update failed');
        });
    });

    describe('lookupAthleteProfileById', () => {
        test('returns profile when USAW athlete exists in distinct_usaw_lifters_view', async () => {
            const client = createMockSupabaseClient({
                distinct_usaw_lifters_view: {
                    data: { lifter_id: 101, lifter_name: 'Jane Doe', gender: 'F', birth_year: 1995 },
                    error: null
                }
            });

            const res = await lookupAthleteProfileById(client, 'USAW', 101);
            expect(res.notFound).toBe(false);
            expect(res.error).toBeNull();
            expect(res.unsupportedFederation).toBe(false);
            expect(res.profile).toEqual({
                id: 101,
                name: 'Jane Doe',
                gender: 'F',
                birth_year: 1995,
                country: 'USA',
                country_code: 'USA'
            });
        });

        test('falls back to usaw_lifters when USAW athlete is omitted from distinct_usaw_lifters_view', async () => {
            const client = createMockSupabaseClient({
                distinct_usaw_lifters_view: { data: null, error: null },
                usaw_lifters: {
                    data: { lifter_id: 202, athlete_name: 'Debut Lifter' },
                    error: null
                }
            });

            const res = await lookupAthleteProfileById(client, 'USAW', 202);
            expect(res.notFound).toBe(false);
            expect(res.error).toBeNull();
            expect(res.profile).toMatchObject({ id: 202, name: 'Debut Lifter' });
        });

        test('falls back to usaw_lifters even if distinct_usaw_lifters_view returns a transient error', async () => {
            const client = createMockSupabaseClient({
                distinct_usaw_lifters_view: { data: null, error: { message: 'view timeout' } },
                usaw_lifters: {
                    data: { lifter_id: 203, athlete_name: 'Recovered Lifter' },
                    error: null
                }
            });

            const res = await lookupAthleteProfileById(client, 'USAW', 203);
            expect(res.notFound).toBe(false);
            expect(res.error).toBeNull();
            expect(res.profile).toMatchObject({ id: 203, name: 'Recovered Lifter' });
        });

        test('marks USAW athlete as notFound only when authoritative usaw_lifters returns null with no error', async () => {
            const client = createMockSupabaseClient({
                distinct_usaw_lifters_view: { data: null, error: null },
                usaw_lifters: { data: null, error: null }
            });

            const res = await lookupAthleteProfileById(client, 'USAW', 51668);
            expect(res.notFound).toBe(true);
            expect(res.profile).toBeNull();
            expect(res.error).toBeNull();
        });

        test('does NOT mark notFound when authoritative usaw_lifters returns a database error', async () => {
            const client = createMockSupabaseClient({
                distinct_usaw_lifters_view: { data: null, error: { message: '502 Bad Gateway' } },
                usaw_lifters: { data: null, error: { message: '502 Bad Gateway' } }
            });

            const res = await lookupAthleteProfileById(client, 'USAW', 51668);
            expect(res.notFound).toBe(false);
            expect(res.profile).toBeNull();
            expect(res.error).toEqual({ message: '502 Bad Gateway' });
        });

        test('handles IWF hit, true miss, and transient error', async () => {
            const hitClient = createMockSupabaseClient({
                iwf_lifters: {
                    data: { db_lifter_id: 77, athlete_name: 'Lasha TALAKHADZE', gender: 'M', birth_year: 1993, country_code: 'GEO', country_name: 'Georgia' },
                    error: null
                }
            });
            const hit = await lookupAthleteProfileById(hitClient, 'IWF', 77);
            expect(hit.notFound).toBe(false);
            expect(hit.profile).toMatchObject({ id: 77, name: 'Lasha TALAKHADZE', country_code: 'GEO' });

            const missClient = createMockSupabaseClient({
                iwf_lifters: { data: null, error: null }
            });
            const miss = await lookupAthleteProfileById(missClient, 'IWF', 999999);
            expect(miss.notFound).toBe(true);
            expect(miss.error).toBeNull();

            const errClient = createMockSupabaseClient({
                iwf_lifters: { data: null, error: { message: 'connection reset' } }
            });
            const errRes = await lookupAthleteProfileById(errClient, 'IWF', 999999);
            expect(errRes.notFound).toBe(false);
            expect(errRes.error).toEqual({ message: 'connection reset' });
        });

        test('handles OWLCMS hit, true miss, and transient error', async () => {
            const hitClient = createMockSupabaseClient({
                owlcms_lifters: {
                    data: { lifter_id: 300, athlete_name: 'Alex Smith', gender: 'M', birth_year: 2000, country_code: 'CAN', club_name: 'Toronto' },
                    error: null
                }
            });
            const hit = await lookupAthleteProfileById(hitClient, 'OWLCMS', 300);
            expect(hit.notFound).toBe(false);
            expect(hit.profile).toMatchObject({ id: 300, name: 'Alex Smith', club_name: 'Toronto' });

            const missClient = createMockSupabaseClient({
                owlcms_lifters: { data: null, error: null }
            });
            const miss = await lookupAthleteProfileById(missClient, 'OWLCMS', 301);
            expect(miss.notFound).toBe(true);

            const errClient = createMockSupabaseClient({
                owlcms_lifters: { data: null, error: { message: 'timeout' } }
            });
            const errRes = await lookupAthleteProfileById(errClient, 'OWLCMS', 301);
            expect(errRes.notFound).toBe(false);
            expect(errRes.error).toEqual({ message: 'timeout' });
        });

        test('flags unsupported federations without marking notFound', async () => {
            const client = createMockSupabaseClient();
            const res = await lookupAthleteProfileById(client, 'WCH', 1234);
            expect(res.unsupportedFederation).toBe(true);
            expect(res.notFound).toBe(false);
            expect(res.profile).toBeNull();
        });

        test('returns error and notFound=false on invalid numeric athlete ID', async () => {
            const client = createMockSupabaseClient();
            const res = await lookupAthleteProfileById(client, 'USAW', 'not-a-number');
            expect(res.notFound).toBe(false);
            expect(res.error).toBeInstanceOf(Error);
        });
    });

    describe('handleMissingSourceEvaluation', () => {
        const sampleTask = { evaluation_id: 9001, source_athlete_id: 51668 };

        test('deletes orphaned row in LIVE mode and returns pruned=true', async () => {
            const client = createMockSupabaseClient({}, { error: null });
            const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

            const res = await handleMissingSourceEvaluation({
                client,
                task: sampleTask,
                sCode: 'USAW',
                isDryRun: false,
                logger
            });

            expect(res).toEqual({ pruned: true, dryRun: false, error: null });
            expect(client.deleteCalls).toEqual([
                { table: 'athlete_linking_evaluations', column: 'evaluation_id', value: 9001 }
            ]);
            expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Pruned orphaned evaluation 9001'));
        });

        test('returns pruned=false when LIVE delete fails', async () => {
            const client = createMockSupabaseClient({}, { error: { message: 'permission denied' } });
            const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

            const res = await handleMissingSourceEvaluation({
                client,
                task: sampleTask,
                sCode: 'USAW',
                isDryRun: false,
                logger
            });

            expect(res.pruned).toBe(false);
            expect(res.error).toEqual({ message: 'permission denied' });
            expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to prune orphaned evaluation 9001'));
        });

        test('logs preview without mutating database in DRY RUN mode', async () => {
            const client = createMockSupabaseClient({}, { error: null });
            const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

            const res = await handleMissingSourceEvaluation({
                client,
                task: sampleTask,
                sCode: 'USAW',
                isDryRun: true,
                logger
            });

            expect(res).toEqual({ pruned: true, dryRun: true, error: null });
            expect(client.deleteCalls).toHaveLength(0);
            expect(logger.log).toHaveBeenCalledWith(
                expect.stringContaining('[DRY RUN] Would prune orphaned evaluation 9001 for missing source athlete [USAW] 51668.')
            );
        });
    });

    describe('connected component resolution', () => {
        test('resolves transitive peers across pairwise edges without closure rows', () => {
            const index = buildAliasComponentIndex([
                { owlcms_lifter_id: 10, owlcms_lifter_id_2: 20 },
                { owlcms_lifter_id: 10, iwf_db_lifter_id: 300 }
            ]);

            expect(index.areConnected('OWLCMS', 20, 'IWF', 300)).toBe(true);
            expect(index.areConnected('OWLCMS', 20, 'IWF', 999)).toBe(false);
            expect(index.getComponentPeers('OWLCMS', 20, 'IWF')).toEqual([300]);
            expect(index.getComponentPeers('IWF', 300, 'OWLCMS')).toEqual([10, 20]);
            expect(index.getComponentPeers('OWLCMS', 10, 'OWLCMS')).toEqual([20]);
        });

        test('updates connected components after union on newly inserted edge', () => {
            const index = buildAliasComponentIndex([
                { owlcms_lifter_id: 10, owlcms_lifter_id_2: 20 }
            ]);
            expect(index.areConnected('OWLCMS', 20, 'IWF', 300)).toBe(false);

            index.union('OWLCMS:10', 'IWF:300');
            expect(index.areConnected('OWLCMS', 20, 'IWF', 300)).toBe(true);
        });

        test('collapses qualifying candidates in the same connected component into one cluster candidate', () => {
            const index = buildAliasComponentIndex([
                { owlcms_lifter_id: 10, owlcms_lifter_id_2: 20 }
            ]);
            const collapsed = dedupeCandidatesByComponent(
                [
                    { candidate: { id: 10 }, result: { score: 80, status: 'MATCHED' } },
                    { candidate: { id: 20 }, result: { score: 85, status: 'MATCHED' } },
                    { candidate: { id: 99 }, result: { score: 75, status: 'REVIEW_NEEDED' } }
                ],
                'OWLCMS',
                index
            );

            expect(collapsed).toHaveLength(2);
            expect(collapsed[0].candidate.id).toBe(20);
            expect(collapsed[1].candidate.id).toBe(99);
        });
    });
});
