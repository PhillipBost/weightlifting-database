const {
    buildEvaluatorArgs,
    parseEvaluatorSummary,
    recoverStaleRunningDrainRuns,
    processNextQueuedDrainRun,
    drainQueuedCrossFederationRuns
} = require('../scripts/production/lib/cross-federation-drain-worker.js');

describe('cross-federation-drain-worker', () => {
    describe('buildEvaluatorArgs', () => {
        test('builds default args and omits ALL/null federation filters', () => {
            expect(buildEvaluatorArgs({
                batch_limit: 100,
                dry_run: false,
                re_evaluate: false,
                source_federation: 'ALL',
                target_federation: null
            })).toEqual(['--limit=100']);
        });

        test('includes dry-run, re-evaluate, and allowed federation filters', () => {
            expect(buildEvaluatorArgs({
                batch_limit: 250,
                dry_run: true,
                re_evaluate: true,
                source_federation: 'usaw',
                target_federation: 'IWF'
            })).toEqual([
                '--limit=250',
                '--dry-run',
                '--re-evaluate',
                '--source-fed=USAW',
                '--target-fed=IWF'
            ]);
        });

        test('clamps out-of-range batch limits and ignores invalid federation values', () => {
            expect(buildEvaluatorArgs({
                batch_limit: 999999,
                source_federation: 'INVALID;rm -rf',
                target_federation: 'OWLCMS'
            })).toEqual(['--limit=10000', '--target-fed=OWLCMS']);

            expect(buildEvaluatorArgs({ batch_limit: -5 })).toEqual(['--limit=100']);
        });
    });

    describe('parseEvaluatorSummary', () => {
        test('extracts summary JSON including orphansPruned from console logs', () => {
            const logs = [
                '[ATHLETE LINKING EVALUATOR] Run Complete',
                '  Orphans Pruned: 11',
                '__ATHLETE_EVALUATOR_SUMMARY_JSON__:{"evaluationsProcessed":15,"matchedCount":2,"reviewNeededCount":1,"isolatedCount":1,"orphansPruned":11,"isDryRun":false,"isReEvaluate":false,"executionTimeMs":412}'
            ].join('\n');

            expect(parseEvaluatorSummary(logs)).toEqual({
                evaluationsProcessed: 15,
                matchedCount: 2,
                reviewNeededCount: 1,
                isolatedCount: 1,
                orphansPruned: 11,
                isDryRun: false,
                isReEvaluate: false,
                executionTimeMs: 412
            });
        });

        test('returns null when marker is missing or malformed', () => {
            expect(parseEvaluatorSummary('no summary marker here')).toBeNull();
            expect(parseEvaluatorSummary('__ATHLETE_EVALUATOR_SUMMARY_JSON__:{bad json')).toBeNull();
            expect(parseEvaluatorSummary(null)).toBeNull();
        });
    });

    describe('processNextQueuedDrainRun', () => {
        test('returns claimed=false when no QUEUED runs exist', async () => {
            const pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
            const res = await processNextQueuedDrainRun(pool);
            expect(res).toEqual({ claimed: false });
            expect(pool.query).toHaveBeenCalledTimes(1);
        });

        test('claims QUEUED run, flushes intermediate logs, and finalizes SUCCESS with telemetry', async () => {
            const queuedRow = {
                id: 214,
                dry_run: false,
                re_evaluate: false,
                batch_limit: 100,
                source_federation: 'ALL',
                target_federation: 'ALL',
                triggered_by: 'phillipbost@gmail.com'
            };
            const pool = {
                query: jest.fn()
                    .mockResolvedValueOnce({ rows: [queuedRow] }) // claim
                    .mockResolvedValueOnce({ rows: [] })          // live log flush
                    .mockResolvedValueOnce({ rows: [] })          // final update
            };

            const mockLogs = [
                'Processing 12 evaluations...',
                '__ATHLETE_EVALUATOR_SUMMARY_JSON__:{"evaluationsProcessed":12,"matchedCount":3,"reviewNeededCount":2,"isolatedCount":5,"orphansPruned":2}'
            ].join('\n');

            const runProcess = jest.fn(async (args, opts) => {
                expect(args).toEqual(['--limit=100']);
                await opts.onLogFlush('Processing 12 evaluations...');
                return {
                    exitCode: 0,
                    logs: mockLogs,
                    timedOut: false,
                    spawnError: null
                };
            });

            const res = await processNextQueuedDrainRun(pool, { runProcess });

            expect(res.claimed).toBe(true);
            expect(res.runId).toBe(214);
            expect(res.status).toBe('SUCCESS');
            expect(res.exitCode).toBe(0);
            expect(res.errorMessage).toBeNull();
            expect(pool.query).toHaveBeenCalledTimes(3);

            // Verify live flush call
            expect(pool.query.mock.calls[1][1]).toEqual([214, 'Processing 12 evaluations...']);

            // Verify final update parameters
            const finalParams = pool.query.mock.calls[2][1];
            expect(finalParams[0]).toBe(214);
            expect(finalParams[1]).toBe('SUCCESS');
            expect(finalParams[3]).toBe(0);  // exit_code
            expect(finalParams[4]).toBe(12); // evaluations_processed
            expect(finalParams[5]).toBe(3);  // matched_count
            expect(finalParams[6]).toBe(2);  // review_needed_count
            expect(finalParams[7]).toBe(5);  // isolated_count
            expect(finalParams[8]).toBe(2);  // orphans_pruned
            expect(JSON.parse(finalParams[9])).toMatchObject({ orphansPruned: 2 });
            expect(finalParams[10]).toBe(mockLogs);
            expect(finalParams[11]).toBeNull();
        });

        test('finalizes FAILED when evaluator exits non-zero', async () => {
            const pool = {
                query: jest.fn()
                    .mockResolvedValueOnce({ rows: [{ id: 215, batch_limit: 50, dry_run: true, re_evaluate: false }] })
                    .mockResolvedValueOnce({ rows: [] })
            };

            const runProcess = jest.fn(async () => ({
                exitCode: 1,
                logs: 'ERROR: Failed to fetch evaluation tasks',
                timedOut: false,
                spawnError: null
            }));

            const res = await processNextQueuedDrainRun(pool, { runProcess });
            expect(res.status).toBe('FAILED');
            expect(res.exitCode).toBe(1);
            expect(res.errorMessage).toBe('Evaluator exited with code 1');
            expect(pool.query.mock.calls[1][1][1]).toBe('FAILED');
            expect(pool.query.mock.calls[1][1][11]).toBe('Evaluator exited with code 1');
        });

        test('finalizes FAILED cleanly on timeout or spawn error', async () => {
            const pool = {
                query: jest.fn()
                    .mockResolvedValueOnce({ rows: [{ id: 216, batch_limit: 50 }] })
                    .mockResolvedValueOnce({ rows: [] })
            };

            const runProcess = jest.fn(async () => ({
                exitCode: null,
                logs: 'Timed out',
                timedOut: true,
                spawnError: null
            }));

            const res = await processNextQueuedDrainRun(pool, { runProcess });
            expect(res.status).toBe('FAILED');
            expect(res.errorMessage).toBe('Drain run exceeded execution timeout');
        });
    });

    describe('drainQueuedCrossFederationRuns & recoverStaleRunningDrainRuns', () => {
        test('drains multiple queued runs until queue is empty', async () => {
            const pool = {
                query: jest.fn()
                    .mockResolvedValueOnce({ rows: [{ id: 1, batch_limit: 10 }] })
                    .mockResolvedValueOnce({ rows: [] })
                    .mockResolvedValueOnce({ rows: [{ id: 2, batch_limit: 20 }] })
                    .mockResolvedValueOnce({ rows: [] })
                    .mockResolvedValueOnce({ rows: [] })
            };

            const runProcess = jest.fn(async () => ({
                exitCode: 0,
                logs: '__ATHLETE_EVALUATOR_SUMMARY_JSON__:{"evaluationsProcessed":0,"matchedCount":0,"reviewNeededCount":0,"isolatedCount":0,"orphansPruned":0}',
                timedOut: false,
                spawnError: null
            }));

            const results = await drainQueuedCrossFederationRuns(pool, { runProcess });
            expect(results).toHaveLength(2);
            expect(results.map(r => r.runId)).toEqual([1, 2]);
            expect(runProcess).toHaveBeenCalledTimes(2);
        });

        test('recovers stale RUNNING drain runs older than threshold', async () => {
            const pool = {
                query: jest.fn().mockResolvedValue({ rows: [{ id: 213 }] })
            };

            const recovered = await recoverStaleRunningDrainRuns(pool, 30);
            expect(recovered).toEqual([213]);
            expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("status = 'RUNNING'"), [30]);
        });
    });
});
