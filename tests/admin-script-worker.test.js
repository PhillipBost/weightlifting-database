const {
    SCRIPT_REGISTRY,
    validateScriptArgs,
    parseSummaryJsonByMarker,
    recoverStaleRunningAdminScriptRuns,
    processNextQueuedAdminScriptRun,
    drainQueuedAdminScriptRuns
} = require('../scripts/production/lib/admin-script-worker.js');

describe('admin-script-worker', () => {
    describe('validateScriptArgs', () => {
        test('accepts allowlisted audit_meet_differentials flags in both --k=v and --k v forms', () => {
            const res = validateScriptArgs('audit_meet_differentials', [
                '--year=2026',
                '--only-mismatches',
                '--delay=500'
            ]);
            expect(res.ok).toBe(true);
            expect(res.args).toEqual(['--year=2026', '--only-mismatches', '--delay=500']);
            expect(res.commandPreview).toBe(
                'node scripts/production/audit-meet-differentials.js --year=2026 --only-mismatches --delay=500'
            );

            const res2 = validateScriptArgs('audit_meet_differentials', [
                '--meet-ids', '7237,7238',
                '--stage-review'
            ]);
            expect(res2.ok).toBe(true);
            expect(res2.args).toEqual(['--meet-ids', '7237,7238', '--stage-review']);
        });

        test('rejects unknown script_key values', () => {
            const res = validateScriptArgs('rm_rf_everything', []);
            expect(res.ok).toBe(false);
            expect(res.error).toMatch(/Unsupported or unallowlisted script_key/);
        });

        test('rejects unallowlisted flags, bare separators, and null bytes', () => {
            expect(validateScriptArgs('audit_meet_differentials', ['--eval=process.exit(1)']).ok).toBe(false);
            expect(validateScriptArgs('audit_meet_differentials', ['--']).ok).toBe(false);
            expect(validateScriptArgs('audit_meet_differentials', ['--year=2026\0']).ok).toBe(false);
            expect(validateScriptArgs('audit_meet_differentials', ['--year']).ok).toBe(false);
            expect(validateScriptArgs('audit_meet_differentials', ['--year', '--only-mismatches']).ok).toBe(false);
        });
    });

    describe('parseSummaryJsonByMarker', () => {
        test('extracts __MEET_DIFF_SUMMARY_JSON__ from captured logs', () => {
            const logs = [
                '[MEET DIFFERENTIAL AUDITOR] Complete',
                '__MEET_DIFF_SUMMARY_JSON__:{"meetsScanned":12,"matched":10,"missingInDbCount":1,"extraInDbCount":1}'
            ].join('\n');

            expect(parseSummaryJsonByMarker(logs, SCRIPT_REGISTRY.audit_meet_differentials.summaryMarker)).toEqual({
                meetsScanned: 12,
                matched: 10,
                missingInDbCount: 1,
                extraInDbCount: 1
            });
        });

        test('returns null when marker is null, missing, or malformed', () => {
            expect(parseSummaryJsonByMarker('hello', null)).toBeNull();
            expect(parseSummaryJsonByMarker('hello', '__MEET_DIFF_SUMMARY_JSON__:')).toBeNull();
            expect(parseSummaryJsonByMarker('__MEET_DIFF_SUMMARY_JSON__:{bad', '__MEET_DIFF_SUMMARY_JSON__:')).toBeNull();
        });
    });

    describe('processNextQueuedAdminScriptRun', () => {
        test('returns claimed=false when no QUEUED runs exist', async () => {
            const pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
            const res = await processNextQueuedAdminScriptRun(pool);
            expect(res).toEqual({ claimed: false });
        });

        test('rejects unallowlisted args as FAILED without spawning a process', async () => {
            const pool = {
                query: jest.fn()
                    .mockResolvedValueOnce({
                        rows: [{ id: 10, script_key: 'audit_meet_differentials', args_json: ['--bad-flag'], command_preview: null }]
                    })
                    .mockResolvedValueOnce({ rows: [] })
            };
            const runProcess = jest.fn();

            const res = await processNextQueuedAdminScriptRun(pool, { runProcess });
            expect(res.status).toBe('FAILED');
            expect(runProcess).not.toHaveBeenCalled();
            expect(pool.query).toHaveBeenCalledTimes(2);
            expect(pool.query.mock.calls[1][1][2]).toMatch(/Unallowlisted argument/);
        });

        test('claims QUEUED audit run, flushes live logs, and persists SUCCESS + summary_json', async () => {
            const pool = {
                query: jest.fn()
                    .mockResolvedValueOnce({
                        rows: [{
                            id: 42,
                            script_key: 'audit_meet_differentials',
                            args_json: ['--year=2026', '--only-mismatches', '--delay=500'],
                            command_preview: null,
                            triggered_by: 'phillipbost@gmail.com'
                        }]
                    })
                    .mockResolvedValueOnce({ rows: [] }) // command_preview backfill
                    .mockResolvedValueOnce({ rows: [] }) // live log flush
                    .mockResolvedValueOnce({ rows: [] }) // final update
            };

            const mockLogs = [
                'Loaded 5 meets to audit.',
                '__MEET_DIFF_SUMMARY_JSON__:{"meetsScanned":5,"matched":4,"missingInDbCount":1,"extraInDbCount":0}'
            ].join('\n');

            const runProcess = jest.fn(async (scriptPath, args, opts) => {
                expect(scriptPath).toMatch(/audit-meet-differentials\.js$/);
                expect(args).toEqual(['--year=2026', '--only-mismatches', '--delay=500']);
                await opts.onLogFlush('Loaded 5 meets to audit.');
                return { exitCode: 0, logs: mockLogs, timedOut: false, spawnError: null };
            });

            const res = await processNextQueuedAdminScriptRun(pool, { runProcess });
            expect(res.claimed).toBe(true);
            expect(res.runId).toBe(42);
            expect(res.status).toBe('SUCCESS');
            expect(res.summary).toMatchObject({ meetsScanned: 5, missingInDbCount: 1 });

            const finalParams = pool.query.mock.calls[3][1];
            expect(finalParams[0]).toBe(42);
            expect(finalParams[1]).toBe('SUCCESS');
            expect(finalParams[3]).toBe(0);
            expect(JSON.parse(finalParams[4])).toMatchObject({ meetsScanned: 5 });
            expect(finalParams[5]).toBe(mockLogs);
            expect(finalParams[6]).toBeNull();
        });

        test('finalizes FAILED on non-zero exit or timeout', async () => {
            const pool = {
                query: jest.fn()
                    .mockResolvedValueOnce({
                        rows: [{
                            id: 43,
                            script_key: 'audit_meet_differentials',
                            args_json: ['--year=2026'],
                            command_preview: 'node scripts/production/audit-meet-differentials.js --year=2026'
                        }]
                    })
                    .mockResolvedValueOnce({ rows: [] })
            };

            const runProcess = jest.fn(async () => ({
                exitCode: null,
                logs: 'Timed out',
                timedOut: true,
                spawnError: null
            }));

            const res = await processNextQueuedAdminScriptRun(pool, { runProcess });
            expect(res.status).toBe('FAILED');
            expect(res.errorMessage).toMatch(/exceeded execution timeout/);
        });
    });

    describe('drainQueuedAdminScriptRuns & recoverStaleRunningAdminScriptRuns', () => {
        test('drains multiple queued runs sequentially until queue is empty', async () => {
            const pool = {
                query: jest.fn()
                    .mockResolvedValueOnce({ rows: [{ id: 1, script_key: 'audit_meet_differentials', args_json: ['--year=2026'], command_preview: 'cmd1' }] })
                    .mockResolvedValueOnce({ rows: [] })
                    .mockResolvedValueOnce({ rows: [{ id: 2, script_key: 'execute_homonym_splits', args_json: ['--dry-run'], command_preview: 'cmd2' }] })
                    .mockResolvedValueOnce({ rows: [] })
                    .mockResolvedValueOnce({ rows: [] })
            };

            const runProcess = jest.fn(async () => ({ exitCode: 0, logs: 'ok', timedOut: false, spawnError: null }));
            const results = await drainQueuedAdminScriptRuns(pool, { runProcess });
            expect(results.map(r => r.runId)).toEqual([1, 2]);
            expect(runProcess).toHaveBeenCalledTimes(2);
        });

        test('recovers stale RUNNING admin script runs older than threshold', async () => {
            const pool = { query: jest.fn().mockResolvedValue({ rows: [{ id: 99 }] }) };
            const ids = await recoverStaleRunningAdminScriptRuns(pool, 45);
            expect(ids).toEqual([99]);
            expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("status = 'RUNNING'"), [45]);
        });
    });
});
