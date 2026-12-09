/**
 * Cross-Federation Drain Queue Worker
 *
 * Atomically claims QUEUED rows from public.cross_federation_drain_runs,
 * executes scripts/production/run-athlete-linking-evaluator.js on the backend
 * worker host, streams periodic console_logs updates while RUNNING, parses
 * __ATHLETE_EVALUATOR_SUMMARY_JSON__, and finalizes each run as SUCCESS or FAILED.
 */

const { spawn } = require('child_process');
const path = require('path');

const ALLOWED_FEDERATIONS = new Set(['IWF', 'USAW', 'OWLCMS']);
const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2 MB defensive cap
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_LOG_FLUSH_INTERVAL_MS = 2000;
const SUMMARY_MARKER = '__ATHLETE_EVALUATOR_SUMMARY_JSON__:';

/**
 * Convert a cross_federation_drain_runs row into safe CLI arguments for
 * scripts/production/run-athlete-linking-evaluator.js.
 */
function buildEvaluatorArgs(run = {}) {
    const parsedLimit = parseInt(run.batch_limit, 10);
    const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(Math.max(parsedLimit, 1), 10000)
        : 100;

    const args = [`--limit=${safeLimit}`];

    if (run.dry_run === true) {
        args.push('--dry-run');
    }
    if (run.re_evaluate === true) {
        args.push('--re-evaluate');
    }

    const srcFed = typeof run.source_federation === 'string'
        ? run.source_federation.trim().toUpperCase()
        : '';
    if (ALLOWED_FEDERATIONS.has(srcFed)) {
        args.push(`--source-fed=${srcFed}`);
    }

    const tgtFed = typeof run.target_federation === 'string'
        ? run.target_federation.trim().toUpperCase()
        : '';
    if (ALLOWED_FEDERATIONS.has(tgtFed)) {
        args.push(`--target-fed=${tgtFed}`);
    }

    return args;
}

/**
 * Extract the last __ATHLETE_EVALUATOR_SUMMARY_JSON__ payload from captured logs.
 */
function parseEvaluatorSummary(logs) {
    if (!logs || typeof logs !== 'string') return null;
    const lines = logs.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        const idx = line.indexOf(SUMMARY_MARKER);
        if (idx === -1) continue;
        const rawJson = line.slice(idx + SUMMARY_MARKER.length).trim();
        if (!rawJson) continue;
        try {
            const parsed = JSON.parse(rawJson);
            if (parsed && typeof parsed === 'object') {
                return parsed;
            }
        } catch {
            // Keep scanning upward if a partial line was encountered
        }
    }
    return null;
}

/**
 * Mark abandoned RUNNING runs older than staleMinutes as FAILED on daemon startup.
 */
async function recoverStaleRunningDrainRuns(pool, staleMinutes = 30, logPrefix = '[DAEMON-DRAIN]') {
    const safeMinutes = Number.isFinite(Number(staleMinutes)) && Number(staleMinutes) > 0
        ? Math.floor(Number(staleMinutes))
        : 30;

    const { rows } = await pool.query(
        `UPDATE public.cross_federation_drain_runs
         SET status = 'FAILED',
             completed_at = now(),
             error_message = COALESCE(
                 error_message,
                 'Marked failed on daemon startup after exceeding stale-run threshold'
             )
         WHERE status = 'RUNNING'
           AND COALESCE(started_at, created_at) < now() - ($1::int * interval '1 minute')
         RETURNING id`,
        [safeMinutes]
    );

    const recoveredIds = (rows || []).map(r => r.id);
    if (recoveredIds.length > 0) {
        console.warn(`${logPrefix} ⚠️ Recovered ${recoveredIds.length} stale RUNNING drain run(s): [${recoveredIds.join(', ')}]`);
    }
    return recoveredIds;
}

/**
 * Spawn scripts/production/run-athlete-linking-evaluator.js, capture stdout/stderr,
 * throttle periodic log flushes, and enforce a hard execution timeout.
 */
function runEvaluatorProcess(args, options = {}) {
    const repoRoot = options.repoRoot || path.resolve(__dirname, '..', '..', '..');
    const scriptPath = options.scriptPath || path.join(repoRoot, 'scripts', 'production', 'run-athlete-linking-evaluator.js');
    const envTimeout = parseInt(process.env.DRAIN_RUN_TIMEOUT_MS, 10);
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TIMEOUT_MS);
    const logFlushIntervalMs = Number.isFinite(options.logFlushIntervalMs) && options.logFlushIntervalMs > 0
        ? options.logFlushIntervalMs
        : DEFAULT_LOG_FLUSH_INTERVAL_MS;
    const maxLogBytes = Number.isFinite(options.maxLogBytes) && options.maxLogBytes > 0
        ? options.maxLogBytes
        : MAX_LOG_BYTES;
    const onLogFlush = typeof options.onLogFlush === 'function' ? options.onLogFlush : null;

    return new Promise((resolve) => {
        let settled = false;
        let timedOut = false;
        let spawnError = null;
        let truncated = false;
        let logBuffer = '';
        let logByteLength = 0;
        let dirtySinceLastFlush = false;
        let killEscalationTimer = null;

        const child = spawn(process.execPath, [scriptPath, ...args], {
            cwd: repoRoot,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe']
        });

        const appendChunk = (chunk) => {
            if (truncated) return;
            const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            const chunkBytes = Buffer.byteLength(text, 'utf8');
            if (logByteLength + chunkBytes > maxLogBytes) {
                const remaining = Math.max(0, maxLogBytes - logByteLength);
                if (remaining > 0) {
                    logBuffer += Buffer.from(text, 'utf8').subarray(0, remaining).toString('utf8');
                }
                logBuffer += '\n[LOG TRUNCATED: exceeded maximum capture size]\n';
                logByteLength = maxLogBytes;
                truncated = true;
            } else {
                logBuffer += text;
                logByteLength += chunkBytes;
            }
            dirtySinceLastFlush = true;
        };

        if (child.stdout) child.stdout.on('data', appendChunk);
        if (child.stderr) child.stderr.on('data', appendChunk);

        let flushInterval = null;
        if (onLogFlush) {
            flushInterval = setInterval(() => {
                if (!dirtySinceLastFlush) return;
                dirtySinceLastFlush = false;
                Promise.resolve(onLogFlush(logBuffer)).catch(() => {});
            }, logFlushIntervalMs);
            if (typeof flushInterval.unref === 'function') flushInterval.unref();
        }

        const timeoutTimer = setTimeout(() => {
            timedOut = true;
            appendChunk(`\n[DAEMON-DRAIN] Execution exceeded timeout (${timeoutMs}ms). Sending SIGTERM...\n`);
            try { child.kill('SIGTERM'); } catch {}
            killEscalationTimer = setTimeout(() => {
                try { child.kill('SIGKILL'); } catch {}
            }, 5000);
            if (typeof killEscalationTimer.unref === 'function') killEscalationTimer.unref();
        }, timeoutMs);
        if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

        const finalize = (exitCode) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutTimer);
            if (killEscalationTimer) clearTimeout(killEscalationTimer);
            if (flushInterval) clearInterval(flushInterval);
            resolve({
                exitCode: exitCode === undefined ? null : exitCode,
                logs: logBuffer,
                timedOut,
                spawnError
            });
        };

        child.on('error', (err) => {
            spawnError = err ? err.message : 'Unknown spawn error';
            appendChunk(`\n[DAEMON-DRAIN] Spawn error: ${spawnError}\n`);
            finalize(null);
        });

        child.on('close', (code) => {
            finalize(code);
        });
    });
}

/**
 * Atomically claim and execute the oldest QUEUED cross_federation_drain_runs row.
 */
async function processNextQueuedDrainRun(pool, options = {}) {
    const logPrefix = options.logPrefix || '[DAEMON-DRAIN]';
    const runProcess = options.runProcess || runEvaluatorProcess;

    const claimRes = await pool.query(
        `UPDATE public.cross_federation_drain_runs
         SET status = 'RUNNING',
             started_at = now(),
             error_message = NULL
         WHERE id = (
             SELECT id
             FROM public.cross_federation_drain_runs
             WHERE status = 'QUEUED'
             ORDER BY created_at ASC, id ASC
             FOR UPDATE SKIP LOCKED
             LIMIT 1
         )
         RETURNING id, dry_run, re_evaluate, batch_limit, source_federation, target_federation, triggered_by, created_at, started_at`
    );

    if (!claimRes || !claimRes.rows || claimRes.rows.length === 0) {
        return { claimed: false };
    }

    const run = claimRes.rows[0];
    const startedMs = Date.now();
    const args = buildEvaluatorArgs(run);

    console.log(
        `${logPrefix} ⚡ Claimed QUEUED drain run #${run.id} ` +
        `(${run.source_federation || 'ALL'} -> ${run.target_federation || 'ALL'}, ` +
        `limit=${run.batch_limit}, dry_run=${Boolean(run.dry_run)}, re_evaluate=${Boolean(run.re_evaluate)})`
    );

    const flushLogs = async (partialLogs) => {
        try {
            await pool.query(
                `UPDATE public.cross_federation_drain_runs
                 SET console_logs = $2
                 WHERE id = $1 AND status = 'RUNNING'`,
                [run.id, partialLogs]
            );
        } catch (flushErr) {
            console.warn(`${logPrefix} ⚠️ Live log flush failed for run #${run.id}: ${flushErr.message}`);
        }
    };

    let procResult;
    try {
        procResult = await runProcess(args, {
            ...options,
            onLogFlush: flushLogs
        });
    } catch (unexpectedErr) {
        procResult = {
            exitCode: null,
            logs: `Unexpected worker error: ${unexpectedErr.message}`,
            timedOut: false,
            spawnError: unexpectedErr.message
        };
    }

    const durationMs = Math.max(0, Date.now() - startedMs);
    const logs = procResult.logs || '';
    const summary = parseEvaluatorSummary(logs);
    const succeeded = procResult.exitCode === 0 && !procResult.timedOut && !procResult.spawnError;
    const finalStatus = succeeded ? 'SUCCESS' : 'FAILED';

    let errorMessage = null;
    if (!succeeded) {
        if (procResult.timedOut) {
            errorMessage = `Drain run exceeded execution timeout`;
        } else if (procResult.spawnError) {
            errorMessage = procResult.spawnError;
        } else {
            errorMessage = `Evaluator exited with code ${procResult.exitCode}`;
        }
    }

    const evaluationsProcessed = Number.isFinite(Number(summary?.evaluationsProcessed))
        ? Number(summary.evaluationsProcessed)
        : 0;
    const matchedCount = Number.isFinite(Number(summary?.matchedCount))
        ? Number(summary.matchedCount)
        : 0;
    const reviewNeededCount = Number.isFinite(Number(summary?.reviewNeededCount))
        ? Number(summary.reviewNeededCount)
        : 0;
    const isolatedCount = Number.isFinite(Number(summary?.isolatedCount))
        ? Number(summary.isolatedCount)
        : 0;
    const orphansPruned = Number.isFinite(Number(summary?.orphansPruned))
        ? Number(summary.orphansPruned)
        : 0;

    await pool.query(
        `UPDATE public.cross_federation_drain_runs
         SET status = $2,
             completed_at = now(),
             duration_ms = $3,
             exit_code = $4,
             evaluations_processed = $5,
             matched_count = $6,
             review_needed_count = $7,
             isolated_count = $8,
             orphans_pruned = $9,
             summary_json = $10::jsonb,
             console_logs = $11,
             error_message = $12
         WHERE id = $1`,
        [
            run.id,
            finalStatus,
            durationMs,
            procResult.exitCode,
            evaluationsProcessed,
            matchedCount,
            reviewNeededCount,
            isolatedCount,
            orphansPruned,
            summary ? JSON.stringify(summary) : null,
            logs,
            errorMessage
        ]
    );

    if (succeeded) {
        console.log(
            `${logPrefix} ✅ Drain run #${run.id} finished in ${durationMs}ms ` +
            `(processed=${evaluationsProcessed}, matched=${matchedCount}, review=${reviewNeededCount}, isolated=${isolatedCount}, orphans=${orphansPruned})`
        );
    } else {
        console.error(`${logPrefix} ❌ Drain run #${run.id} FAILED in ${durationMs}ms: ${errorMessage}`);
    }

    return {
        claimed: true,
        runId: run.id,
        status: finalStatus,
        exitCode: procResult.exitCode,
        summary,
        durationMs,
        errorMessage
    };
}

/**
 * Drain all currently QUEUED cross-federation drain runs sequentially.
 */
async function drainQueuedCrossFederationRuns(pool, options = {}) {
    const results = [];
    while (true) {
        const res = await processNextQueuedDrainRun(pool, options);
        if (!res.claimed) break;
        results.push(res);
    }
    return results;
}

module.exports = {
    ALLOWED_FEDERATIONS,
    MAX_LOG_BYTES,
    DEFAULT_TIMEOUT_MS,
    buildEvaluatorArgs,
    parseEvaluatorSummary,
    recoverStaleRunningDrainRuns,
    runEvaluatorProcess,
    processNextQueuedDrainRun,
    drainQueuedCrossFederationRuns
};
