/**
 * Shared Meet Shard Refresh & Outbox Queue Helpers
 *
 * Centralizes:
 *   1. Draining public.meet_shard_queue for background daemons (listener.js / owlcms-event-daemon.js)
 *   2. Direct or HTTP-webhook meet shard regeneration after ingestion or admin actions
 *   3. Safe outbox enqueueing via Supabase client
 */

const { generateMeet } = require('../assembler');

const retrySeconds = [60, 300, 900, 3600, 21600];
const due = 'failed_at IS NULL AND next_attempt_at <= statement_timestamp()';
const versionMatch = 'federation = $1 AND meet_id = $2 AND xmin::text = $3 AND ctid::text = $4';

function startMeetShardRetryPoll(runDrain) {
    // Use the same per-process guard as startup and notification drains.
    const timer = setInterval(runDrain, 30000);
    timer.unref();
    return timer;
}

async function processMeet(client, row, build) {
    const { federation, meet_id } = row;
    const key = [federation, meet_id];
    // Serialize queue workers without holding a queue row lock over file I/O.
    // Read the current tuple only after taking the transaction-scoped lock.
    const lock = await client.query(
        `SELECT pg_try_advisory_xact_lock(hashtext('meet_shard_queue'),
                 hashtext($1::text || ':' || $2::text)) AS acquired`, key);
    if (!lock.rows[0].acquired) return { status: 'busy' };
    const current = await client.query(
        `SELECT attempt_count, xmin::text AS revision, ctid::text AS tuple
         FROM public.meet_shard_queue
         WHERE federation = $1 AND meet_id = $2 AND ${due}`, key);
    if (!current.rows.length) return { status: 'skipped' };
    const { attempt_count, revision, tuple } = current.rows[0];
    const version = [...key, revision, tuple];

    // The assembler can catch a database error and return success:false while
    // PostgreSQL still requires a rollback before we can record the failure.
    await client.query('SAVEPOINT meet_build');
    let result;
    try {
        result = await build({ federation, meet_id }, client);
    } catch (err) {
        result = { success: false, error: err?.message || String(err) };
    }
    if (result?.success === true) {
        const deleted = await client.query(
            `DELETE FROM public.meet_shard_queue WHERE ${versionMatch}`, version);
        return deleted.rowCount === 1 ? { status: 'drained', result } : { status: 'superseded' };
    }

    await client.query('ROLLBACK TO SAVEPOINT meet_build');
    const delay = retrySeconds[attempt_count] ?? null;
    const error = String(result?.error || 'Unknown build failure').replace(/\x00/g, '').slice(0, 2000);
    const saved = await client.query(
        `UPDATE public.meet_shard_queue
         SET attempt_count = attempt_count + 1, last_error = $5,
             last_attempt_at = statement_timestamp(),
             next_attempt_at = statement_timestamp() + $6::integer * interval '1 second',
             failed_at = CASE WHEN $6::integer IS NULL THEN statement_timestamp() ELSE NULL END
         WHERE ${versionMatch}`, [...version, error, delay]);
    if (saved.rowCount !== 1) return { status: 'superseded' };
    return { status: delay === null ? 'exhausted' : 'scheduled', delay, error };
}

async function drainMeetShardQueue(pool, logPrefix = '[MEET-SHARD]', build = generateMeet) {
    const counts = { drained: 0, scheduled: 0, exhausted: 0, superseded: 0, busy: 0, skipped: 0 };
    if (!pool) return counts;
    while (true) {
        let rows;
        try {
            ({ rows } = await pool.query(
                `SELECT federation, meet_id FROM public.meet_shard_queue
                 WHERE ${due}
                 ORDER BY next_attempt_at, enqueued_at, federation, meet_id LIMIT 100`));
        } catch (err) {
            if (err.code === '42P01') return { ...counts, missingTable: true };
            throw err;
        }
        if (!rows.length) return counts;
        const client = await pool.connect();
        let discard = false;
        let progressed = false;
        try {
            for (const row of rows) {
                let outcome;
                try {
                    await client.query('BEGIN');
                    outcome = await processMeet(client, row, build);
                    const committed = await client.query('COMMIT');
                    if (committed.command !== 'COMMIT') throw new Error('Queue transaction did not commit');
                } catch (err) {
                    try { await client.query('ROLLBACK'); } catch { discard = true; }
                    throw err;
                }
                counts[outcome.status]++;
                if (['busy', 'skipped', 'superseded'].includes(outcome.status)) continue;
                progressed = true;
                const label = row.federation.toUpperCase() + ' Meet ' + row.meet_id;
                if (outcome.status === 'drained') {
                    console.log(`${logPrefix} Compiled meet shard for ${label} (${outcome.result.result_count} results)`);
                } else {
                    const action = outcome.delay === null ? 'manual review required' : 'retry in ' + outcome.delay + ' seconds';
                    console.warn(`${logPrefix} Build failed for ${label}, ${action}: ${outcome.error}`);
                }
            }
        } finally {
            client.release(discard);
        }
        if (rows.length < 100 || !progressed) return counts;
    }
}

/**
 * Resolve the HTTP meet-refresh URL from HETZNER_MEET_SHARD_REFRESH_URL or HETZNER_SHARD_REFRESH_URL.
 */
function resolveMeetRefreshWebhookUrl() {
    if (process.env.HETZNER_MEET_SHARD_REFRESH_URL) {
        return process.env.HETZNER_MEET_SHARD_REFRESH_URL;
    }
    const base = process.env.HETZNER_SHARD_REFRESH_URL;
    if (!base) return null;
    // Both /refresh-athlete (extended) and /refresh-meet are supported; prefer /refresh-meet when URL ends with /refresh-athlete
    return base.replace(/\/refresh-athlete\/?$/i, '/refresh-meet');
}

/**
 * Refresh one or more meet shards directly (if PG creds exist) or via HTTP webhook (if configured).
 * Non-fatal: logs warnings on failure so ingestion pipelines are never blocked.
 */
async function triggerMeetShardRefresh(federation, meetIds, options = {}) {
    const list = (Array.isArray(meetIds) ? meetIds : [meetIds])
        .map(id => (id !== null && id !== undefined ? String(id).trim() : ''))
        .filter(Boolean);

    const uniqueIds = Array.from(new Set(list));
    if (uniqueIds.length === 0) return { success: true, refreshed: 0 };

    // 1. Direct compilation when local PG credentials are available (e.g. Hetzner host)
    if (process.env.DB_HOST || process.env.DATABASE_URL) {
        let refreshed = 0;
        for (const meetId of uniqueIds) {
            try {
                const res = await generateMeet({
                    federation,
                    meet_id: meetId,
                    is_db_meet_id: Boolean(options.is_db_meet_id)
                }, options.client || null);

                if (res && res.success) {
                    console.log(`  ✅ Meet shard compiled: /meets/${federation}/${res.shard_id}/${res.meet_id}.json.gz (${res.result_count} results)`);
                    refreshed++;
                } else {
                    console.warn(`  ⚠️ Meet shard compile warning (${federation}:${meetId}): ${res?.error || 'Unknown error'}`);
                }
            } catch (err) {
                console.warn(`  ⚠️ Meet shard compile error (${federation}:${meetId}): ${err.message}`);
            }
        }
        return { success: true, mode: 'direct', refreshed };
    }

    // 2. HTTP Webhook fallback (e.g. GitHub Actions -> Hetzner listener on port 8889)
    const webhookUrl = resolveMeetRefreshWebhookUrl();
    if (webhookUrl) {
        try {
            const response = await fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    federation,
                    meet_ids: uniqueIds,
                    is_db_meet_id: Boolean(options.is_db_meet_id),
                    secret: process.env.WEBHOOK_SECRET || 'changeme_12345'
                })
            });

            if (response.ok) {
                const data = await response.json().catch(() => ({}));
                console.log(`  ✅ Meet shard webhook refresh triggered for ${uniqueIds.length} ${federation.toUpperCase()} meet(s).`);
                return { success: true, mode: 'webhook', refreshed: data.meet_shards_written || uniqueIds.length };
            } else {
                console.warn(`  ⚠️ Meet shard webhook returned HTTP ${response.status}`);
            }
        } catch (err) {
            console.warn(`  ⚠️ Meet shard webhook failed: ${err.message}`);
        }
    }

    // 3. Optional Supabase outbox fallback if client provided
    if (options.supabase && !options.is_db_meet_id) {
        await enqueueMeetShards(options.supabase, federation, uniqueIds);
    }

    return { success: true, mode: 'deferred', refreshed: 0 };
}

/**
 * Enqueue meet IDs into public.meet_shard_queue via Supabase client.
 */
async function enqueueMeetShards(supabase, federation, meetIds) {
    if (!supabase) return { enqueued: 0 };
    const uniqueIds = Array.from(new Set(
        (Array.isArray(meetIds) ? meetIds : [meetIds])
            .map(id => (id !== null && id !== undefined ? String(id).trim() : ''))
            .filter(Boolean)
    ));
    if (uniqueIds.length === 0) return { enqueued: 0 };

    const nowIso = new Date().toISOString();
    const rows = uniqueIds.map(meet_id => ({
        federation,
        meet_id,
        enqueued_at: nowIso
    }));

    const { error } = await supabase
        .from('meet_shard_queue')
        .upsert(rows, { onConflict: 'federation,meet_id' });

    if (error) {
        console.warn(`  ⚠️ Failed to enqueue to meet_shard_queue: ${error.message}`);
        return { enqueued: 0, error: error.message };
    }

    return { enqueued: uniqueIds.length };
}

module.exports = {
    startMeetShardRetryPoll,
    drainMeetShardQueue,
    triggerMeetShardRefresh,
    enqueueMeetShards,
    resolveMeetRefreshWebhookUrl
};
