/**
 * Universal Allowlisted Admin Script Queue Worker
 *
 * Atomically claims QUEUED rows from public.admin_script_runs, validates the
 * script_key and CLI flags against a strict hardcoded allowlist, executes the
 * backend script with shell: false, flushes live console_logs periodically while
 * RUNNING, parses structured __*_SUMMARY_JSON__ markers into summary_json, and
 * finalizes each run as SUCCESS or FAILED.
 */

const { spawn } = require('child_process');
const path = require('path');

const MAX_LOG_BYTES = 4 * 1024 * 1024; // 4 MB defensive cap for rich audit diffs
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes for multi-meet Puppeteer audits
const DEFAULT_LOG_FLUSH_INTERVAL_MS = 2000;

// In-memory registry of currently executing child processes keyed by String(runId)
const activeRunProcesses = new Map();

/**
 * Terminate a spawned child process and, when detached on POSIX, its entire
 * process group (including headless Chromium / Puppeteer descendants).
 */
function terminateChildProcessTree(child, signal, isDetached) {
    if (!child || !child.pid) return;
    if (isDetached && process.platform !== 'win32') {
        try {
            process.kill(-child.pid, signal);
            return;
        } catch {
            // Fall back to direct child kill if process group no longer exists
        }
    }
    try {
        child.kill(signal);
    } catch {}
}

/**
 * Request immediate cancellation of an actively executing run by its runId.
 * Returns true if an active child process was found and signalled.
 */
function requestCancelActiveAdminScriptRun(runId, reason = 'Cancellation requested by admin') {
    if (runId === null || runId === undefined) return false;
    const key = String(runId);
    const handle = activeRunProcesses.get(key);
    if (!handle || typeof handle.cancel !== 'function') {
        return false;
    }
    return handle.cancel(reason);
}

function getActiveAdminScriptRunIds() {
    return Array.from(activeRunProcesses.keys());
}

const SCRIPT_REGISTRY = Object.freeze({
    audit_meet_differentials: Object.freeze({
        relativePath: 'scripts/production/audit-meet-differentials.js',
        summaryMarker: '__MEET_DIFF_SUMMARY_JSON__:',
        booleanFlags: new Set([
            '--all',
            '--counts-only',
            '--only-mismatches',
            '--stage-review',
            '--verbose',
            '-v'
        ]),
        valueFlags: new Set([
            '--meet-ids',
            '--year',
            '--start-date',
            '--end-date',
            '--limit',
            '--offset',
            '--delay'
        ])
    }),
    unified_scraper: Object.freeze({
        relativePath: 'scripts/unified-scraper.js',
        summaryMarker: '__USAW_SCRAPER_SUMMARY_JSON__:',
        booleanFlags: new Set([
            '--dry-run',
            '-d',
            '--force',
            '-f',
            '--analyze-only',
            '--no-metadata',
            '--missing-wso',
            '--missing-club',
            '--missing-age',
            '--missing-gender',
            '--missing-rank',
            '--missing-membership',
            '--missing-internal-id',
            '--exclude-zero-total',
            '--membership-duplicates',
            '--internal-id-duplicates'
        ]),
        valueFlags: new Set([
            '--mode',
            '-m',
            '--meet-ids',
            '--start-date',
            '--end-date',
            '--athlete-name',
            '--gender',
            '--log-level',
            '--batch-size',
            '--delay',
            '--limit',
            '--timeout',
            '--start-id',
            '--end-id',
            '--max-gaps',
            '--max-results'
        ])
    }),
    verify_homonym_splits: Object.freeze({
        relativePath: 'scripts/production/verify-homonym-splits-sport80.js',
        summaryMarker: '__HOMONYM_VERIFY_SUMMARY_JSON__:',
        booleanFlags: new Set([
            '--dry-run',
            '-d',
            '--re-verify',
            '--verbose',
            '-v'
        ]),
        valueFlags: new Set([
            '--limit',
            '--queue-id',
            '--athlete-name',
            '--only-status',
            '--delay'
        ])
    }),
    execute_homonym_splits: Object.freeze({
        relativePath: 'scripts/production/execute-approved-homonym-splits.js',
        summaryMarker: null,
        booleanFlags: new Set([
            '--dry-run',
            '-d',
            '--verbose',
            '-v'
        ]),
        valueFlags: new Set([
            '--queue-id',
            '--limit'
        ])
    }),
    rebuild_athlete_shards: Object.freeze({
        relativePath: 'scripts/production/rebuild-athlete-shards.js',
        summaryMarker: '__SHARD_REBUILD_SUMMARY_JSON__:',
        booleanFlags: new Set([
            '--dry-run',
            '-d',
            '--clusters-only',
            '--refresh-benchmarks'
        ]),
        valueFlags: new Set([
            '--federation',
            '--ids',
            '--limit'
        ])
    }),
    consolidate_duplicate_profiles: Object.freeze({
        relativePath: 'scripts/production/consolidate-duplicate-profiles.js',
        summaryMarker: null,
        booleanFlags: new Set([
            '--dry-run',
            '-d',
            '--live',
            '--include-stale',
            '--repoint-stale',
            '--skip-sport80',
            '--verbose',
            '-v'
        ]),
        valueFlags: new Set([
            '--bucket',
            '--ticket-id',
            '--limit',
            '--delay'
        ])
    }),
    scan_usaw_name_changes: Object.freeze({
        relativePath: 'scripts/production/scan-usaw-name-changes.js',
        summaryMarker: null,
        booleanFlags: new Set([
            '--dry-run',
            '-d',
            '--live',
            '--verbose',
            '-v'
        ]),
        valueFlags: new Set([
            '--limit',
            '--athlete-name'
        ])
    }),
    iwf_results_discovery: Object.freeze({
        relativePath: 'scripts/production/iwf-results-discovery.js',
        summaryMarker: '__IWF_DISCOVERY_SUMMARY_JSON__:',
        booleanFlags: new Set(),
        valueFlags: new Set(['--from-year', '--to-year'])
    }),
    iwf_scraper: Object.freeze({
        relativePath: 'scripts/production/iwf-main.js',
        summaryMarker: null,
        booleanFlags: new Set([
            '--dry-run',
            '-d',
            '--force',
            '-f',
            '--verbose',
            '-v'
        ]),
        valueFlags: new Set([
            '--event-id',
            '--date',
            '--url',
            '--year',
            '--mode',
            '--athlete-name',
            '--limit'
        ])
    })
});

/**
 * Validate a script_key and its args_json array against SCRIPT_REGISTRY.
 * Supports `--flag` (boolean), `--flag=value`, and `--flag value` forms.
 */
function validateScriptArgs(scriptKey, rawArgs = []) {
    const key = typeof scriptKey === 'string' ? scriptKey.trim() : '';
    const spec = Object.prototype.hasOwnProperty.call(SCRIPT_REGISTRY, key)
        ? SCRIPT_REGISTRY[key]
        : null;

    if (!spec) {
        return {
            ok: false,
            error: `Unsupported or unallowlisted script_key: "${key}"`
        };
    }

    if (!Array.isArray(rawArgs)) {
        return {
            ok: false,
            error: 'args_json must be a JSON array of CLI argument strings'
        };
    }

    const validatedArgs = [];
    for (let i = 0; i < rawArgs.length; i++) {
        const token = rawArgs[i];
        if (typeof token !== 'string' || token.length === 0) {
            return { ok: false, error: `Invalid argument at index ${i}: expected non-empty string` };
        }
        if (token.includes('\0')) {
            return { ok: false, error: `Null byte detected in argument at index ${i}` };
        }
        if (token === '--') {
            return { ok: false, error: 'Bare "--" argument separator is not permitted' };
        }

        const eqIdx = token.indexOf('=');
        if (eqIdx !== -1) {
            const flagName = token.slice(0, eqIdx);
            const flagVal = token.slice(eqIdx + 1);
            if (!spec.valueFlags.has(flagName)) {
                return { ok: false, error: `Flag "${flagName}" is not allowlisted for "${key}"` };
            }
            if (flagVal.length === 0) {
                return { ok: false, error: `Flag "${flagName}" requires a non-empty value` };
            }
            validatedArgs.push(`${flagName}=${flagVal}`);
            continue;
        }

        if (spec.booleanFlags.has(token)) {
            validatedArgs.push(token);
            continue;
        }

        if (spec.valueFlags.has(token)) {
            if (i + 1 >= rawArgs.length) {
                return { ok: false, error: `Flag "${token}" requires a following value` };
            }
            const nextVal = rawArgs[i + 1];
            if (typeof nextVal !== 'string' || nextVal.length === 0 || nextVal.includes('\0')) {
                return { ok: false, error: `Invalid value provided for flag "${token}"` };
            }
            if (nextVal.startsWith('-')) {
                return { ok: false, error: `Flag "${token}" cannot consume another flag "${nextVal}" as its value` };
            }
            validatedArgs.push(token, nextVal);
            i++;
            continue;
        }

        return { ok: false, error: `Unallowlisted argument "${token}" for "${key}"` };
    }

    return {
        ok: true,
        spec,
        args: validatedArgs,
        commandPreview: `node ${spec.relativePath}${validatedArgs.length > 0 ? ' ' + validatedArgs.join(' ') : ''}`
    };
}

/**
 * Extract the last JSON payload following a structured summary marker line.
 */
function parseSummaryJsonByMarker(logs, marker) {
    if (!marker || !logs || typeof logs !== 'string') return null;
    const lines = logs.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        const idx = line.indexOf(marker);
        if (idx === -1) continue;
        const rawJson = line.slice(idx + marker.length).trim();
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
 * Mark abandoned RUNNING / CANCEL_REQUESTED admin script runs older than staleMinutes on startup.
 */
async function recoverStaleRunningAdminScriptRuns(pool, staleMinutes = 45, logPrefix = '[DAEMON-SCRIPT]') {
    const safeMinutes = Number.isFinite(Number(staleMinutes)) && Number(staleMinutes) > 0
        ? Math.floor(Number(staleMinutes))
        : 45;

    const { rows } = await pool.query(
        `UPDATE public.admin_script_runs
         SET status = CASE
                 WHEN status = 'CANCEL_REQUESTED' THEN 'CANCELLED'
                 ELSE 'FAILED'
             END,
             completed_at = now(),
             error_message = COALESCE(
                 error_message,
                 CASE
                     WHEN status = 'CANCEL_REQUESTED' THEN 'Marked cancelled on daemon startup after prior cancellation request'
                     ELSE 'Marked failed on daemon startup after exceeding stale-run threshold'
                 END
             )
         WHERE status IN ('RUNNING', 'CANCEL_REQUESTED')
           AND COALESCE(started_at, created_at) < now() - ($1::int * interval '1 minute')
         RETURNING id, status`,
        [safeMinutes]
    );

    const recoveredIds = (rows || []).map(r => r.id);
    if (recoveredIds.length > 0) {
        console.warn(`${logPrefix} ⚠️ Recovered ${recoveredIds.length} stale RUNNING/CANCEL_REQUESTED admin script run(s): [${recoveredIds.join(', ')}]`);
    }
    return recoveredIds;
}

/**
 * Spawn an allowlisted Node.js script with shell: false, stream stdout/stderr
 * into a capped log buffer with periodic flushes, support external cancellation,
 * and enforce a hard timeout.
 */
function runScriptProcess(scriptPath, args, options = {}) {
    const repoRoot = options.repoRoot || path.resolve(__dirname, '..', '..', '..');
    const envTimeout = parseInt(process.env.ADMIN_SCRIPT_TIMEOUT_MS, 10);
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
    const runKey = options.runId !== undefined && options.runId !== null ? String(options.runId) : null;
    const useDetachedProcessGroup = process.platform !== 'win32';

    return new Promise((resolve) => {
        let settled = false;
        let timedOut = false;
        let cancelled = false;
        let spawnError = null;
        let truncated = false;
        let logBuffer = '';
        let logByteLength = 0;
        let dirtySinceLastFlush = false;
        let killEscalationTimer = null;

        const child = spawn(process.execPath, [scriptPath, ...args], {
            cwd: repoRoot,
            env: process.env,
            shell: false,
            detached: useDetachedProcessGroup,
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

        const scheduleForceKill = () => {
            if (killEscalationTimer) return;
            killEscalationTimer = setTimeout(() => {
                terminateChildProcessTree(child, 'SIGKILL', useDetachedProcessGroup);
            }, 5000);
            if (typeof killEscalationTimer.unref === 'function') killEscalationTimer.unref();
        };

        const cancel = (reason = 'Cancellation requested by admin') => {
            if (settled || cancelled) return false;
            cancelled = true;
            appendChunk(`\n[DAEMON-SCRIPT] ${reason}. Sending SIGTERM...\n`);
            terminateChildProcessTree(child, 'SIGTERM', useDetachedProcessGroup);
            scheduleForceKill();
            return true;
        };

        if (runKey) {
            activeRunProcesses.set(runKey, { cancel, child });
        }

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
            if (settled || cancelled) return;
            timedOut = true;
            appendChunk(`\n[DAEMON-SCRIPT] Execution exceeded timeout (${timeoutMs}ms). Sending SIGTERM...\n`);
            terminateChildProcessTree(child, 'SIGTERM', useDetachedProcessGroup);
            scheduleForceKill();
        }, timeoutMs);
        if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

        const finalize = (exitCode) => {
            if (settled) return;
            settled = true;
            if (runKey) {
                activeRunProcesses.delete(runKey);
            }
            clearTimeout(timeoutTimer);
            if (killEscalationTimer) clearTimeout(killEscalationTimer);
            if (flushInterval) clearInterval(flushInterval);
            resolve({
                exitCode: exitCode === undefined ? null : exitCode,
                logs: logBuffer,
                timedOut,
                cancelled,
                spawnError
            });
        };

        child.on('error', (err) => {
            spawnError = err ? err.message : 'Unknown spawn error';
            appendChunk(`\n[DAEMON-SCRIPT] Spawn error: ${spawnError}\n`);
            finalize(null);
        });

        child.on('close', (code) => {
            finalize(code);
        });
    });
}

/**
 * Atomically claim and execute the oldest QUEUED row from public.admin_script_runs.
 */
async function processNextQueuedAdminScriptRun(pool, options = {}) {
    const logPrefix = options.logPrefix || '[DAEMON-SCRIPT]';
    const repoRoot = options.repoRoot || path.resolve(__dirname, '..', '..', '..');
    const runProcess = options.runProcess || runScriptProcess;

    const claimRes = await pool.query(
        `UPDATE public.admin_script_runs
         SET status = 'RUNNING',
             started_at = now(),
             error_message = NULL
         WHERE id = (
             SELECT id
             FROM public.admin_script_runs
             WHERE status = 'QUEUED'
             ORDER BY created_at ASC, id ASC
             FOR UPDATE SKIP LOCKED
             LIMIT 1
         )
         RETURNING id, script_key, args_json, command_preview, triggered_by, created_at, started_at`
    );

    if (!claimRes || !claimRes.rows || claimRes.rows.length === 0) {
        return { claimed: false };
    }

    const run = claimRes.rows[0];
    const startedMs = Date.now();
    const validation = validateScriptArgs(run.script_key, run.args_json || []);

    if (!validation.ok) {
        const durationMs = Math.max(0, Date.now() - startedMs);
        console.error(`${logPrefix} ❌ Rejected admin script run #${run.id} (${run.script_key}): ${validation.error}`);
        await pool.query(
            `UPDATE public.admin_script_runs
             SET status = 'FAILED',
                 completed_at = now(),
                 duration_ms = $2,
                 exit_code = NULL,
                 console_logs = $3,
                 error_message = $3
             WHERE id = $1`,
            [run.id, durationMs, validation.error]
        );
        return {
            claimed: true,
            runId: run.id,
            scriptKey: run.script_key,
            status: 'FAILED',
            exitCode: null,
            summary: null,
            durationMs,
            errorMessage: validation.error
        };
    }

    const { spec, args, commandPreview } = validation;
    const scriptPath = path.join(repoRoot, spec.relativePath);
    const effectivePreview = run.command_preview || commandPreview;

    if (!run.command_preview) {
        await pool.query(
            `UPDATE public.admin_script_runs
             SET command_preview = $2
             WHERE id = $1`,
            [run.id, effectivePreview]
        ).catch(() => {});
    }

    console.log(`${logPrefix} ⚡ Claimed QUEUED run #${run.id}: ${effectivePreview}`);

    const flushLogs = async (partialLogs) => {
        try {
            const flushRes = await pool.query(
                `UPDATE public.admin_script_runs
                 SET console_logs = $2
                 WHERE id = $1 AND status IN ('RUNNING', 'CANCEL_REQUESTED')
                 RETURNING status`,
                [run.id, partialLogs]
            );
            const currentStatus = flushRes && flushRes.rows && flushRes.rows[0]
                ? flushRes.rows[0].status
                : null;
            if (currentStatus === 'CANCEL_REQUESTED') {
                requestCancelActiveAdminScriptRun(run.id, 'Cancellation requested by admin (detected during log flush)');
            }
        } catch (flushErr) {
            console.warn(`${logPrefix} ⚠️ Live log flush failed for run #${run.id}: ${flushErr.message}`);
        }
    };

    let procResult;
    try {
        procResult = await runProcess(scriptPath, args, {
            ...options,
            runId: run.id,
            repoRoot,
            onLogFlush: flushLogs
        });
    } catch (unexpectedErr) {
        procResult = {
            exitCode: null,
            logs: `Unexpected worker error: ${unexpectedErr.message}`,
            timedOut: false,
            cancelled: false,
            spawnError: unexpectedErr.message
        };
    }

    const durationMs = Math.max(0, Date.now() - startedMs);
    const logs = procResult.logs || '';
    const summary = parseSummaryJsonByMarker(logs, spec.summaryMarker);
    const cancelled = Boolean(procResult.cancelled);
    const succeeded = !cancelled && procResult.exitCode === 0 && !procResult.timedOut && !procResult.spawnError;
    const finalStatus = cancelled ? 'CANCELLED' : (succeeded ? 'SUCCESS' : 'FAILED');

    let errorMessage = null;
    if (cancelled) {
        errorMessage = 'Cancelled by admin';
    } else if (!succeeded) {
        if (procResult.timedOut) {
            errorMessage = `Script "${run.script_key}" exceeded execution timeout`;
        } else if (procResult.spawnError) {
            errorMessage = procResult.spawnError;
        } else {
            errorMessage = `Script "${run.script_key}" exited with code ${procResult.exitCode}`;
        }
    }

    await pool.query(
        `UPDATE public.admin_script_runs
         SET status = $2,
             completed_at = now(),
             duration_ms = $3,
             exit_code = $4,
             summary_json = $5::jsonb,
             console_logs = $6,
             error_message = $7
         WHERE id = $1`,
        [
            run.id,
            finalStatus,
            durationMs,
            procResult.exitCode,
            summary ? JSON.stringify(summary) : null,
            logs,
            errorMessage
        ]
    );

    if (cancelled) {
        console.warn(`${logPrefix} 🛑 Admin script run #${run.id} (${run.script_key}) CANCELLED after ${durationMs}ms`);
    } else if (succeeded) {
        console.log(`${logPrefix} ✅ Admin script run #${run.id} (${run.script_key}) finished in ${durationMs}ms`);
    } else {
        console.error(`${logPrefix} ❌ Admin script run #${run.id} (${run.script_key}) FAILED in ${durationMs}ms: ${errorMessage}`);
    }

    return {
        claimed: true,
        runId: run.id,
        scriptKey: run.script_key,
        status: finalStatus,
        exitCode: procResult.exitCode,
        summary,
        durationMs,
        errorMessage
    };
}

/**
 * Drain all currently QUEUED admin script runs sequentially (1 at a time).
 */
async function drainQueuedAdminScriptRuns(pool, options = {}) {
    const results = [];
    while (true) {
        const res = await processNextQueuedAdminScriptRun(pool, options);
        if (!res.claimed) break;
        results.push(res);
    }
    return results;
}

module.exports = {
    SCRIPT_REGISTRY,
    MAX_LOG_BYTES,
    DEFAULT_TIMEOUT_MS,
    validateScriptArgs,
    parseSummaryJsonByMarker,
    recoverStaleRunningAdminScriptRuns,
    requestCancelActiveAdminScriptRun,
    getActiveAdminScriptRunIds,
    runScriptProcess,
    processNextQueuedAdminScriptRun,
    drainQueuedAdminScriptRuns
};
