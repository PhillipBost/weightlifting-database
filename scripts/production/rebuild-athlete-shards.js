#!/usr/bin/env node
/**
 * PRODUCTION: Universal Federation-Agnostic Athlete Shard Rebuilder
 *
 * Recompiles static athlete shards (USAW, IWF, OWLCMS, or all) using a single
 * PostgreSQL connection with connected-component alias deduplication so each
 * multi-federation or intra-federation cluster is compiled once.
 *
 * Designed for both direct CLI execution and allowlisted execution via
 * public.admin_script_runs (script_key: 'rebuild_athlete_shards').
 *
 * Usage:
 *   node scripts/production/rebuild-athlete-shards.js [options]
 *
 * Options:
 *   --federation=<all|usaw|iwf|owlcms>  Comma-separated federation scope (default: all)
 *   --ids=<id1,id2,...>                 Optional comma-separated internal lifter IDs
 *                                       (requires a single --federation value)
 *   --clusters-only                     Only rebuild athletes participating in athlete_aliases
 *   --refresh-benchmarks                Regenerate population_stats.json and
 *                                       historical_benchmarks.json before compiling shards
 *   --dry-run, -d                       Count targets without writing shard files
 *   --limit=<n>                         Optional cap on number of targets to compile
 */

require('dotenv').config();
const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const minimist = require('minimist');

const VALID_FEDERATIONS = new Set(['usaw', 'iwf', 'owlcms']);

const clientConfig = {
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
};

function parseFederationScope(raw) {
    if (!raw || String(raw).trim().toLowerCase() === 'all') {
        return ['usaw', 'iwf', 'owlcms'];
    }
    const parts = String(raw)
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
    if (parts.includes('all')) return ['usaw', 'iwf', 'owlcms'];
    const valid = Array.from(new Set(parts.filter(p => VALID_FEDERATIONS.has(p))));
    if (valid.length === 0) {
        throw new Error(`Invalid --federation value "${raw}". Expected one or more of: all, usaw, iwf, owlcms.`);
    }
    return valid;
}

function parseExplicitIds(raw) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return [];
    const ids = String(raw)
        .split(',')
        .map(s => parseInt(s.trim(), 10))
        .filter(n => Number.isInteger(n) && n > 0);
    return Array.from(new Set(ids));
}

function runBenchmarkRefresh() {
    const scripts = [
        path.join(__dirname, 'generate-population-stats.js'),
        path.join(__dirname, 'generate-historical-benchmarks.js')
    ];
    for (const scriptPath of scripts) {
        console.log(`[SHARD REBUILDER] Refreshing benchmark via ${path.basename(scriptPath)}...`);
        const res = spawnSync(process.execPath, [scriptPath], { stdio: 'inherit' });
        if (res.status !== 0) {
            throw new Error(`Benchmark script ${path.basename(scriptPath)} exited with status ${res.status}`);
        }
    }
}

function buildConnectedOwlcmsReps(lifterIds, aliasRows) {
    const adj = new Map();
    const add = (a, b) => {
        if (!adj.has(a)) adj.set(a, []);
        adj.get(a).push(b);
    };
    for (const r of aliasRows) {
        if (r.owlcms_lifter_id && r.owlcms_lifter_id_2) {
            const a = Number(r.owlcms_lifter_id);
            const b = Number(r.owlcms_lifter_id_2);
            add(a, b);
            add(b, a);
        }
    }
    const seen = new Set();
    const reps = [];
    for (const id of lifterIds) {
        if (seen.has(id)) continue;
        const q = [id];
        seen.add(id);
        let minId = id;
        while (q.length) {
            const cur = q.shift();
            if (cur < minId) minId = cur;
            for (const nxt of (adj.get(cur) || [])) {
                if (!seen.has(nxt)) {
                    seen.add(nxt);
                    q.push(nxt);
                }
            }
        }
        reps.push(minId);
    }
    return reps;
}

function buildConnectedIwfReps(dbLifterIds, aliasRows) {
    const adj = new Map();
    const add = (a, b) => {
        if (!adj.has(a)) adj.set(a, []);
        adj.get(a).push(b);
    };
    for (const r of aliasRows) {
        if (r.iwf_db_lifter_id && r.iwf_db_lifter_id_2) {
            const a = Number(r.iwf_db_lifter_id);
            const b = Number(r.iwf_db_lifter_id_2);
            add(a, b);
            add(b, a);
        }
    }
    const seen = new Set();
    const reps = [];
    for (const id of dbLifterIds) {
        if (seen.has(id)) continue;
        const q = [id];
        seen.add(id);
        let minId = id;
        while (q.length) {
            const cur = q.shift();
            if (cur < minId) minId = cur;
            for (const nxt of (adj.get(cur) || [])) {
                if (!seen.has(nxt)) {
                    seen.add(nxt);
                    q.push(nxt);
                }
            }
        }
        reps.push(minId);
    }
    return reps;
}

async function main() {
    const startTime = Date.now();
    const args = minimist(process.argv.slice(2), {
        boolean: ['dry-run', 'clusters-only', 'refresh-benchmarks'],
        alias: { d: 'dry-run' },
        default: { federation: 'all' }
    });

    const federations = parseFederationScope(args.federation);
    const explicitIds = parseExplicitIds(args.ids);
    const isDryRun = Boolean(args['dry-run']);
    const clustersOnly = Boolean(args['clusters-only']);
    const refreshBenchmarks = Boolean(args['refresh-benchmarks']);
    const limit = args.limit ? parseInt(String(args.limit), 10) : null;

    if (explicitIds.length > 0 && federations.length > 1) {
        throw new Error('--ids requires a single --federation (usaw, iwf, or owlcms).');
    }

    console.log('============================================================');
    console.log('[SHARD REBUILDER] Universal Athlete Shard Rebuilder');
    console.log(`Federations:         ${federations.join(', ')}`);
    console.log(`Mode:                ${isDryRun ? 'DRY-RUN' : 'LIVE'}`);
    console.log(`Clusters Only:       ${clustersOnly}`);
    console.log(`Refresh Benchmarks:  ${refreshBenchmarks}`);
    if (explicitIds.length > 0) console.log(`Explicit IDs:        ${explicitIds.length} ID(s)`);
    if (limit) console.log(`Limit:               ${limit}`);
    console.log('============================================================');

    if (refreshBenchmarks && !isDryRun) {
        runBenchmarkRefresh();
    }

    // Require assembler AFTER optional benchmark refresh so it loads fresh JSON files
    const { generateAthlete } = require('./assembler.js');

    const client = new Client(clientConfig);
    await client.connect();

    const summary = {
        federations,
        isDryRun,
        clustersOnly,
        refreshBenchmarks,
        targetsPlanned: 0,
        targetsProcessed: 0,
        totalShardsWritten: 0,
        failures: 0,
        byFederation: {},
        executionTimeMs: 0
    };

    try {
        const { rows: aliasRows } = await client.query(
            'SELECT usaw_lifter_id, iwf_db_lifter_id, iwf_db_lifter_id_2, owlcms_lifter_id, owlcms_lifter_id_2 FROM public.athlete_aliases'
        );

        const aliasedUsaw = new Set();
        const aliasedIwf = new Set();
        const aliasedOwlcms = new Set();
        for (const r of aliasRows) {
            if (r.usaw_lifter_id) aliasedUsaw.add(Number(r.usaw_lifter_id));
            if (r.iwf_db_lifter_id) aliasedIwf.add(Number(r.iwf_db_lifter_id));
            if (r.iwf_db_lifter_id_2) aliasedIwf.add(Number(r.iwf_db_lifter_id_2));
            if (r.owlcms_lifter_id) aliasedOwlcms.add(Number(r.owlcms_lifter_id));
            if (r.owlcms_lifter_id_2) aliasedOwlcms.add(Number(r.owlcms_lifter_id_2));
        }

        // Cross-federation deduplication: if USAW is in scope, skip IWF/OWLCMS rows already
        // linked to a USAW lifter (they will be written during the USAW pass).
        const includeUsaw = federations.includes('usaw');
        const includeIwf = federations.includes('iwf');
        const iwfLinkedToUsaw = new Set();
        const owlcmsLinkedToUsawOrIwf = new Set();
        for (const r of aliasRows) {
            if (r.usaw_lifter_id && r.iwf_db_lifter_id) iwfLinkedToUsaw.add(Number(r.iwf_db_lifter_id));
            if (r.usaw_lifter_id && r.owlcms_lifter_id) owlcmsLinkedToUsawOrIwf.add(Number(r.owlcms_lifter_id));
            if (r.iwf_db_lifter_id && r.owlcms_lifter_id) owlcmsLinkedToUsawOrIwf.add(Number(r.owlcms_lifter_id));
        }

        for (const fed of federations) {
            let targetIds = [];
            if (explicitIds.length > 0) {
                targetIds = explicitIds;
            } else if (fed === 'usaw') {
                const { rows } = await client.query('SELECT lifter_id FROM public.usaw_lifters ORDER BY lifter_id ASC');
                targetIds = rows.map(r => Number(r.lifter_id));
                if (clustersOnly) targetIds = targetIds.filter(id => aliasedUsaw.has(id));
            } else if (fed === 'iwf') {
                const { rows } = await client.query('SELECT db_lifter_id FROM public.iwf_lifters ORDER BY db_lifter_id ASC');
                let ids = rows.map(r => Number(r.db_lifter_id));
                if (clustersOnly) ids = ids.filter(id => aliasedIwf.has(id));
                if (includeUsaw) ids = ids.filter(id => !iwfLinkedToUsaw.has(id));
                targetIds = buildConnectedIwfReps(ids, aliasRows);
            } else if (fed === 'owlcms') {
                const { rows } = await client.query('SELECT lifter_id FROM public.owlcms_lifters ORDER BY lifter_id ASC');
                let ids = rows.map(r => Number(r.lifter_id));
                if (clustersOnly) ids = ids.filter(id => aliasedOwlcms.has(id));
                if (includeUsaw || includeIwf) ids = ids.filter(id => !owlcmsLinkedToUsawOrIwf.has(id));
                targetIds = buildConnectedOwlcmsReps(ids, aliasRows);
            }

            if (limit && targetIds.length > limit) {
                targetIds = targetIds.slice(0, limit);
            }

            summary.targetsPlanned += targetIds.length;
            const fedStats = { targets: targetIds.length, processed: 0, shardsWritten: 0, failures: 0 };
            summary.byFederation[fed] = fedStats;

            console.log(`[SHARD REBUILDER] [${fed.toUpperCase()}] Planned ${targetIds.length} target(s).`);
            if (isDryRun) continue;

            for (let i = 0; i < targetIds.length; i++) {
                const id = targetIds[i];
                const payload =
                    fed === 'usaw' ? { usaw_lifter_id: id } :
                    fed === 'iwf' ? { iwf_db_lifter_id: id } :
                    { owlcms_id: id };

                const res = await generateAthlete(payload, client);
                fedStats.processed++;
                summary.targetsProcessed++;
                if (res && res.success) {
                    const written = res.shards_written || 0;
                    fedStats.shardsWritten += written;
                    summary.totalShardsWritten += written;
                } else {
                    fedStats.failures++;
                    summary.failures++;
                    console.warn(`[SHARD REBUILDER] [${fed.toUpperCase()}] Failed ID ${id}:`, res?.message || res);
                }

                if ((i + 1) % 200 === 0 || i + 1 === targetIds.length) {
                    console.log(
                        `[SHARD REBUILDER] [${fed.toUpperCase()}] Progress: ${i + 1} / ${targetIds.length} | shards written: ${fedStats.shardsWritten}`
                    );
                }
            }
        }
    } finally {
        await client.end();
    }

    summary.executionTimeMs = Date.now() - startTime;
    console.log('[SHARD REBUILDER] Complete:', JSON.stringify(summary));
    console.log('__SHARD_REBUILD_SUMMARY_JSON__:' + JSON.stringify(summary));
}

if (require.main === module) {
    main()
        .then(() => process.exit(0))
        .catch(err => {
            console.error('[SHARD REBUILDER] FATAL:', err);
            process.exit(1);
        });
}

module.exports = {
    parseFederationScope,
    parseExplicitIds,
    buildConnectedOwlcmsReps,
    buildConnectedIwfReps
};
