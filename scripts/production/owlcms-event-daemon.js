#!/usr/bin/env node
/**
 * PRODUCTION: OWLCMS Event-Driven Pipeline & Universal Athlete Shard Daemon
 * 
 * Maintains a persistent, zero-overhead connection to PostgreSQL listening for
 * database change notifications on 'owlcms_pipeline_event' and 'athlete_shard_event'.
 * 
 * 1. owlcms_pipeline_event: Triggers venue geocoding, cross-federation athlete linking,
 *    and static shard generation for newly imported OWLCMS meets.
 * 2. athlete_shard_event: Triggers atomic draining of public.athlete_shard_queue,
 *    recompiling static shards across all federations (USAW, IWF, OWLCMS).
 * 
 * 100% event-driven, zero polling, zero open inbound firewall ports.
 */

require('dotenv').config();
const { Client, Pool } = require('pg');
const { runPipeline } = require('./run-owlcms-pipeline');
const { generateAthlete } = require('./assembler');
const { drainMeetShardQueue, startMeetShardRetryPoll } = require('./lib/meet-shard-refresh');
const {
    drainQueuedCrossFederationRuns,
    recoverStaleRunningDrainRuns
} = require('./lib/cross-federation-drain-worker');
const {
    drainQueuedAdminScriptRuns,
    recoverStaleRunningAdminScriptRuns,
    requestCancelActiveAdminScriptRun
} = require('./lib/admin-script-worker');

const PIPELINE_DEBOUNCE_MS = 1500; // Debounce window for burst OWLCMS meet imports
const SHARD_DEBOUNCE_MS = 2000;    // Debounce window for bulk athlete shard triggers
const CROSS_FED_DRAIN_DEBOUNCE_MS = 500; // Fast wake-up for queued cross-federation drains
const ADMIN_SCRIPT_DEBOUNCE_MS = 500;    // Fast wake-up for queued admin script runs

let pipelineDebounceTimer = null;
let shardDebounceTimer = null;
let meetShardDebounceTimer = null;
let crossFedDrainDebounceTimer = null;
let adminScriptDebounceTimer = null;

let isPipelineActive = false;
let pendingPipelineRunQueued = false;

let isDrainingQueue = false;
let pendingShardDrainQueued = false;

let isDrainingMeetQueue = false;
let pendingMeetDrainQueued = false;

let isDrainingCrossFed = false;
let pendingCrossFedDrainQueued = false;

let isDrainingAdminScripts = false;
let pendingAdminScriptsQueued = false;

let pool = null;
let activeClient = null;
let isShuttingDown = false;
let meetRetryTimer = null;

function getPgConfig() {
    if (process.env.DATABASE_URL) {
        return {
            connectionString: process.env.DATABASE_URL,
            ssl: process.env.DATABASE_URL.includes('sslmode=require') || process.env.DB_SSL === 'true'
                ? { rejectUnauthorized: false }
                : false
        };
    }

    return {
        user: process.env.DB_USER || 'postgres',
        host: process.env.DB_HOST || 'localhost',
        database: process.env.DB_NAME || 'postgres',
        password: process.env.DB_PASSWORD,
        port: parseInt(process.env.DB_PORT || '5432', 10),
        ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false
    };
}

/**
 * Drain the athlete shard outbox queue atomically
 */
async function drainAthleteShardQueue() {
    if (!pool) return;

    if (isDrainingQueue) {
        pendingShardDrainQueued = true;
        return;
    }

    isDrainingQueue = true;
    try {
        while (true) {
            const { rows } = await pool.query(
                `SELECT federation, entity_id, enqueued_at 
                 FROM public.athlete_shard_queue 
                 ORDER BY enqueued_at ASC 
                 LIMIT 100`
            );

            if (rows.length === 0) break;

            console.log(`\n⚡ [DAEMON] Draining batch of ${rows.length} athlete shard update(s)...`);

            const client = await pool.connect();
            try {
                for (const row of rows) {
                    const { federation, entity_id, enqueued_at } = row;
                    const params = {};
                    if (federation === 'usaw') {
                        params.usaw_lifter_id = entity_id;
                    } else if (federation === 'iwf') {
                        params.iwf_id = entity_id;
                    } else if (federation === 'owlcms') {
                        params.owlcms_id = entity_id;
                    }

                    try {
                        const result = await generateAthlete(params, client);
                        if (result && result.deleted) {
                            console.log(`[DAEMON] 🗑️ Removed ${result.shards_deleted || 0} stale shard(s) for deleted ${federation.toUpperCase()} ID: ${entity_id}`);
                        } else if (result && result.success) {
                            console.log(`[DAEMON] Successfully updated static shard for ${federation.toUpperCase()} ID: ${entity_id}`);
                        } else {
                            console.warn(`[DAEMON] Static shard build returned failure for ${federation.toUpperCase()} ID ${entity_id}: ${result?.error || result?.message || 'Unknown error'}`);
                        }
                    } catch (compileErr) {
                        console.error(`[DAEMON] Exception compiling shard for ${federation.toUpperCase()} ID ${entity_id}:`, compileErr.message);
                    }

                    // Delete the processed row from outbox table
                    await client.query(
                        `DELETE FROM public.athlete_shard_queue 
                         WHERE federation = $1 AND entity_id = $2`,
                        [federation, entity_id]
                    );
                }
            } finally {
                client.release();
            }
        }
    } catch (err) {
        console.error('[DAEMON] Error during shard queue drain:', err.message);
    } finally {
        isDrainingQueue = false;
        if (pendingShardDrainQueued) {
            pendingShardDrainQueued = false;
            drainAthleteShardQueue();
        }
    }
}

/**
 * Debounce burst notifications for athlete shard updates
 */
function triggerDebouncedShardDrain() {
    if (shardDebounceTimer) {
        clearTimeout(shardDebounceTimer);
    }

    shardDebounceTimer = setTimeout(() => {
        shardDebounceTimer = null;
        drainAthleteShardQueue();
    }, SHARD_DEBOUNCE_MS);
}

/**
 * Drain the meet shard outbox queue atomically
 */
async function runMeetShardDrain() {
    if (!pool || isShuttingDown) return;

    if (isDrainingMeetQueue) {
        pendingMeetDrainQueued = true;
        return;
    }

    isDrainingMeetQueue = true;
    try {
        await drainMeetShardQueue(pool, '[DAEMON-MEET]');
    } catch (err) {
        console.error('[DAEMON-MEET] Error during meet shard queue drain:', err.message);
    } finally {
        isDrainingMeetQueue = false;
        if (pendingMeetDrainQueued) {
            pendingMeetDrainQueued = false;
            runMeetShardDrain();
        }
    }
}

/**
 * Debounce burst notifications for meet shard updates
 */
function triggerDebouncedMeetShardDrain() {
    if (meetShardDebounceTimer) {
        clearTimeout(meetShardDebounceTimer);
    }

    meetShardDebounceTimer = setTimeout(() => {
        meetShardDebounceTimer = null;
        runMeetShardDrain();
    }, SHARD_DEBOUNCE_MS);
}

/**
 * Debounce burst notifications and trigger pipeline
 */
function triggerDebouncedPipeline(eventPayload) {
    if (pipelineDebounceTimer) {
        clearTimeout(pipelineDebounceTimer);
    }

    pipelineDebounceTimer = setTimeout(async () => {
        pipelineDebounceTimer = null;

        if (isPipelineActive) {
            console.log('[DAEMON] Pipeline currently running. Queuing pass to drain new records upon completion.');
            pendingPipelineRunQueued = true;
            return;
        }

        isPipelineActive = true;
        try {
            console.log('\n⚡ [DAEMON] OWLCMS pipeline change event detected. Triggering post-ingestion pipeline...');
            await runPipeline();
            // Drain any athlete or meet shards enqueued during linking
            drainAthleteShardQueue();
            runMeetShardDrain();
        } catch (err) {
            console.error('[DAEMON] Pipeline execution error:', err.message);
        } finally {
            isPipelineActive = false;
            if (pendingPipelineRunQueued) {
                pendingPipelineRunQueued = false;
                triggerDebouncedPipeline({ queued: true });
            }
        }
    }, PIPELINE_DEBOUNCE_MS);
}

/**
 * Drain queued cross-federation athlete linking runs sequentially
 */
async function runCrossFederationDrain() {
    if (!pool) return;

    if (isDrainingCrossFed) {
        pendingCrossFedDrainQueued = true;
        return;
    }

    isDrainingCrossFed = true;
    try {
        await drainQueuedCrossFederationRuns(pool, { logPrefix: '[DAEMON-DRAIN]' });
    } catch (err) {
        console.error('[DAEMON-DRAIN] Error during cross-federation drain:', err.message);
    } finally {
        isDrainingCrossFed = false;
        if (pendingCrossFedDrainQueued) {
            pendingCrossFedDrainQueued = false;
            runCrossFederationDrain();
        }
    }
}

/**
 * Debounce burst notifications for queued cross-federation drain runs
 */
function triggerDebouncedCrossFederationDrain() {
    if (crossFedDrainDebounceTimer) {
        clearTimeout(crossFedDrainDebounceTimer);
    }

    crossFedDrainDebounceTimer = setTimeout(() => {
        crossFedDrainDebounceTimer = null;
        runCrossFederationDrain();
    }, CROSS_FED_DRAIN_DEBOUNCE_MS);
}

/**
 * Drain queued allowlisted Admin UI script runs sequentially (1 at a time)
 */
async function runAdminScriptQueue() {
    if (!pool) return;

    if (isDrainingAdminScripts) {
        pendingAdminScriptsQueued = true;
        return;
    }

    isDrainingAdminScripts = true;
    try {
        await drainQueuedAdminScriptRuns(pool, { logPrefix: '[DAEMON-SCRIPT]' });
    } catch (err) {
        console.error('[DAEMON-SCRIPT] Error during admin script queue drain:', err.message);
    } finally {
        isDrainingAdminScripts = false;
        if (pendingAdminScriptsQueued) {
            pendingAdminScriptsQueued = false;
            runAdminScriptQueue();
        }
    }
}

/**
 * Debounce burst notifications for queued admin script runs
 */
function triggerDebouncedAdminScriptQueue() {
    if (adminScriptDebounceTimer) {
        clearTimeout(adminScriptDebounceTimer);
    }

    adminScriptDebounceTimer = setTimeout(() => {
        adminScriptDebounceTimer = null;
        runAdminScriptQueue();
    }, ADMIN_SCRIPT_DEBOUNCE_MS);
}

/**
 * Main daemon startup and listener loop
 */
async function startDaemon() {
    if (isShuttingDown) return;
    const config = getPgConfig();

    // Initialize shared connection pool once for queries and shard compilation
    if (!pool) {
        pool = new Pool({
            ...config,
            max: 10,
            idleTimeoutMillis: 30000
        });

        pool.on('error', err => {
            console.error('[DAEMON] Unexpected Pool error:', err.message);
        });
    }

    meetRetryTimer ??= startMeetShardRetryPoll(runMeetShardDrain);
    const client = new Client(config);
    activeClient = client;

    client.on('notification', msg => {
        if (msg.channel === 'owlcms_pipeline_event') {
            let parsed = {};
            try { parsed = JSON.parse(msg.payload); } catch {}
            console.log(`[DAEMON] Received Postgres notification on "owlcms_pipeline_event": ${parsed.event || msg.payload}`);
            triggerDebouncedPipeline(parsed);
        } else if (msg.channel === 'athlete_shard_event') {
            console.log(`[DAEMON] Received Postgres notification on "athlete_shard_event"`);
            triggerDebouncedShardDrain();
        } else if (msg.channel === 'meet_shard_event') {
            console.log(`[DAEMON] Received Postgres notification on "meet_shard_event"`);
            triggerDebouncedMeetShardDrain();
        } else if (msg.channel === 'cross_federation_drain_event') {
            console.log(`[DAEMON] Received Postgres notification on "cross_federation_drain_event": ${msg.payload || ''}`);
            triggerDebouncedCrossFederationDrain();
        } else if (msg.channel === 'admin_script_run_event') {
            let parsed = {};
            try { parsed = msg.payload ? JSON.parse(msg.payload) : {}; } catch {}
            console.log(`[DAEMON] Received Postgres notification on "admin_script_run_event": ${msg.payload || ''}`);
            if (parsed.status === 'CANCEL_REQUESTED' && parsed.run_id !== undefined && parsed.run_id !== null) {
                const signalled = requestCancelActiveAdminScriptRun(parsed.run_id);
                console.log(`[DAEMON-SCRIPT] Cancel request for run #${parsed.run_id}: ${signalled ? 'signalled active process' : 'no matching active process in this worker'}`);
            } else {
                triggerDebouncedAdminScriptQueue();
            }
        }
    });

    client.on('error', err => {
        console.error('[DAEMON] Postgres listener connection error:', err.message);
        reconnect();
    });

    try {
        console.log(`[DAEMON] Connecting to PostgreSQL at ${config.host || 'DATABASE_URL'}...`);
        await client.connect();
        await client.query('LISTEN owlcms_pipeline_event');
        await client.query('LISTEN athlete_shard_event');
        await client.query('LISTEN meet_shard_event');
        await client.query('LISTEN cross_federation_drain_event');
        await client.query('LISTEN admin_script_run_event');
        console.log('📡 [DAEMON] Actively listening on channels: "owlcms_pipeline_event", "athlete_shard_event", "meet_shard_event", "cross_federation_drain_event", "admin_script_run_event"');
        console.log('💤 [DAEMON] Daemon is idle (0% CPU). Awaiting database change events from Supabase/Next.js...\n');

        // Startup catch-up: recover stale RUNNING jobs and drain any queued items
        drainAthleteShardQueue();
        runMeetShardDrain();
        recoverStaleRunningDrainRuns(pool)
            .catch(err => console.error('[DAEMON-DRAIN] Stale run recovery failed:', err.message))
            .finally(() => runCrossFederationDrain());
        recoverStaleRunningAdminScriptRuns(pool)
            .catch(err => console.error('[DAEMON-SCRIPT] Stale run recovery failed:', err.message))
            .finally(() => runAdminScriptQueue());
    } catch (err) {
        console.error('[DAEMON] Initial connection failed:', err.message);
        reconnect();
    }

    function reconnect() {
        try { client.end(); } catch {}
        activeClient = null;
        console.log('[DAEMON] Scheduling reconnect in 5 seconds...');
        setTimeout(startDaemon, 5000);
    }
}

// Graceful shutdown handling (registered once)
const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log('\n[DAEMON] Shutting down gracefully...');
    if (pipelineDebounceTimer) clearTimeout(pipelineDebounceTimer);
    if (shardDebounceTimer) clearTimeout(shardDebounceTimer);
    if (meetShardDebounceTimer) clearTimeout(meetShardDebounceTimer);
    clearInterval(meetRetryTimer);
    if (crossFedDrainDebounceTimer) clearTimeout(crossFedDrainDebounceTimer);
    if (adminScriptDebounceTimer) clearTimeout(adminScriptDebounceTimer);
    if (activeClient) {
        try {
            await activeClient.query('UNLISTEN owlcms_pipeline_event');
            await activeClient.query('UNLISTEN athlete_shard_event');
            await activeClient.query('UNLISTEN meet_shard_event');
            await activeClient.query('UNLISTEN cross_federation_drain_event');
            await activeClient.query('UNLISTEN admin_script_run_event');
            await activeClient.end();
        } catch {}
    }
    if (pool) {
        try {
            await pool.end();
        } catch {}
    }
    process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (require.main === module) {
    startDaemon();
}

module.exports = { startDaemon };
