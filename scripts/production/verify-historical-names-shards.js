#!/usr/bin/env node
/**
 * Read-only post-rebuild verification for static athlete shards.
 *
 * Verifies:
 *   1. Targeted verification shards (Kristen Pearn, Jacque Payne, Angelica Truett)
 *   2. Global invariants across all usaw, iwf, internal, and owlcms shards:
 *      - Zero entries where start_year > end_year
 *      - Zero entries where first_seen > last_seen
 *      - Zero non-ISO first_seen / last_seen dates
 *      - Zero entries missing valid source ('usaw' | 'iwf' | 'owlcms') or kind ('former' | 'federation_name')
 *      - Zero entries emitting the shard's own primary display name
 *
 * Usage:
 *   node scripts/production/verify-historical-names-shards.js [--output-dir=/var/www/athlete-data] [--targets-only] [--repair]
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const minimist = require('minimist');
const { Client } = require('pg');
const { generateAthlete } = require('./assembler');
require('dotenv').config();

const args = minimist(process.argv.slice(2));
const OUTPUT_DIR = args['output-dir'] || process.env.OUTPUT_DIR || '/var/www/athlete-data';
const TARGETS_ONLY = Boolean(args['targets-only']);
const REPAIR = Boolean(args['repair']);

const VALID_SOURCES = new Set(['usaw', 'iwf', 'owlcms']);
const VALID_KINDS = new Set(['former', 'federation_name']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizeName(s) {
    return (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function readShard(relPath) {
    const fullPath = path.join(OUTPUT_DIR, relPath);
    if (!fs.existsSync(fullPath)) {
        return { missing: true, fullPath, data: null };
    }
    const raw = zlib.gunzipSync(fs.readFileSync(fullPath)).toString('utf8');
    return { missing: false, fullPath, data: JSON.parse(raw) };
}

function getShardPrimaryName(shardType, data) {
    if (shardType === 'iwf') {
        return data.iwf_athlete_name || data.athlete_name || null;
    }
    if (shardType === 'owlcms') {
        return data.owlcms_athlete_name || data.athlete_name || null;
    }
    return data.usaw_athlete_name || data.athlete_name || null;
}

function verifyTargetShards() {
    const targets = [
        {
            relPath: 'usaw/57/1088857.json.gz',
            label: 'Kristen Pearn (USAW)',
            check: (d) => {
                const hit = (d.historical_names || []).find(
                    e => e.name === 'PEARN KRISTEN LEANNE' &&
                         e.source === 'iwf' &&
                         e.kind === 'federation_name' &&
                         e.start_year === 2025 &&
                         e.end_year === 2025 &&
                         e.first_seen === '2025-07-12' &&
                         e.last_seen === '2025-07-12'
                );
                return hit ? null : `Expected PEARN KRISTEN LEANNE (iwf/federation_name, 2025-07-12..2025-07-12); got ${JSON.stringify(d.historical_names)}`;
            }
        },
        {
            relPath: 'usaw/76/156776.json.gz',
            label: 'Jacque Payne (USAW)',
            check: (d) => {
                const hit = (d.historical_names || []).find(
                    e => e.name === 'Jaque Tiara PAYNE' &&
                         e.source === 'iwf' &&
                         e.kind === 'federation_name' &&
                         e.start_year === 2012 &&
                         e.end_year === 2013 &&
                         e.first_seen === '2012-05-10' &&
                         e.last_seen === '2013-12-06'
                );
                return hit ? null : `Expected Jaque Tiara PAYNE (iwf/federation_name, 2012-05-10..2013-12-06); got ${JSON.stringify(d.historical_names)}`;
            }
        },
        {
            relPath: 'iwf/66/22166.json.gz',
            label: 'Kristen Pearn (IWF)',
            check: (d) => {
                const names = d.historical_names || [];
                const selfHit = names.some(e => normalizeName(e.name) === normalizeName(d.iwf_athlete_name || 'PEARN KRISTEN LEANNE'));
                const usawHit = names.some(e => e.source === 'usaw' && e.kind === 'federation_name');
                if (selfHit) return `IWF shard includes its own IWF name: ${JSON.stringify(names)}`;
                if (!usawHit) return `IWF shard missing linked USAW federation_name: ${JSON.stringify(names)}`;
                return null;
            }
        },
        {
            relPath: 'iwf/45/8245.json.gz',
            label: 'Jacque Payne (IWF)',
            check: (d) => {
                const names = d.historical_names || [];
                const selfHit = names.some(e => normalizeName(e.name) === normalizeName(d.iwf_athlete_name || 'Jaque Tiara PAYNE'));
                const usawHit = names.some(e => e.source === 'usaw' && e.kind === 'federation_name');
                if (selfHit) return `IWF shard includes its own IWF name: ${JSON.stringify(names)}`;
                if (!usawHit) return `IWF shard missing linked USAW federation_name: ${JSON.stringify(names)}`;
                return null;
            }
        },
        {
            relPath: 'usaw/46/1030146.json.gz',
            label: 'Angelica Truett / Romero (USAW)',
            check: (d) => {
                const hit = (d.historical_names || []).find(
                    e => e.name === 'Angelica Romero' &&
                         e.source === 'usaw' &&
                         e.kind === 'former' &&
                         e.start_year === 2018 &&
                         e.end_year === 2026
                );
                return hit ? null : `Expected Angelica Romero (usaw/former, 2018..2026); got ${JSON.stringify(d.historical_names)}`;
            }
        }
    ];

    let failures = 0;
    console.log(`\n=== Target Shard Verification (${OUTPUT_DIR}) ===`);
    for (const t of targets) {
        const res = readShard(t.relPath);
        if (res.missing) {
            failures++;
            console.error(`[FAIL] ${t.label} (${t.relPath}): file not found`);
            continue;
        }
        const err = t.check(res.data);
        if (err) {
            failures++;
            console.error(`[FAIL] ${t.label} (${t.relPath}): ${err}`);
        } else {
            console.log(`[PASS] ${t.label} (${t.relPath}): ${JSON.stringify(res.data.historical_names)}`);
        }
    }
    return failures;
}

function scanAllShards() {
    const shardTypes = ['usaw', 'iwf', 'internal', 'owlcms'];
    const stats = {
        shards_scanned: 0,
        entries_inspected: 0,
        parse_errors: 0,
        inverted_year_spans: 0,
        inverted_date_spans: 0,
        non_iso_dates: 0,
        missing_source: 0,
        missing_kind: 0,
        self_referential_primary: 0
    };
    const samples = [];
    const failingShards = new Map();
    const recordSample = (msg) => {
        if (samples.length < 20) samples.push(msg);
    };
    const recordFailing = (shardType, file) => {
        const id = file.replace(/\.json\.gz$/, '');
        failingShards.set(`${shardType}:${id}`, { shardType, id });
    };

    for (const shardType of shardTypes) {
        const typeDir = path.join(OUTPUT_DIR, shardType);
        if (!fs.existsSync(typeDir)) continue;

        const buckets = fs.readdirSync(typeDir, { withFileTypes: true });
        for (const bucket of buckets) {
            if (!bucket.isDirectory()) continue;
            const bucketDir = path.join(typeDir, bucket.name);
            const files = fs.readdirSync(bucketDir);
            for (const file of files) {
                if (!file.endsWith('.json.gz')) continue;
                const fullPath = path.join(bucketDir, file);
                stats.shards_scanned++;
                try {
                    const data = JSON.parse(zlib.gunzipSync(fs.readFileSync(fullPath)).toString('utf8'));
                    const primaryNorm = normalizeName(getShardPrimaryName(shardType, data));
                    const entries = Array.isArray(data.historical_names) ? data.historical_names : [];

                    let shardFailed = false;
                    for (const entry of entries) {
                        stats.entries_inspected++;
                        const rel = `${shardType}/${bucket.name}/${file}`;

                        if (!VALID_SOURCES.has(entry.source)) {
                            stats.missing_source++;
                            shardFailed = true;
                            recordSample(`${rel}: invalid source=${JSON.stringify(entry.source)} (${entry.name})`);
                        }
                        if (!VALID_KINDS.has(entry.kind)) {
                            stats.missing_kind++;
                            shardFailed = true;
                            recordSample(`${rel}: invalid kind=${JSON.stringify(entry.kind)} (${entry.name})`);
                        }
                        if (entry.start_year !== null && entry.start_year !== undefined &&
                            entry.end_year !== null && entry.end_year !== undefined &&
                            entry.start_year > entry.end_year) {
                            stats.inverted_year_spans++;
                            shardFailed = true;
                            recordSample(`${rel}: start_year(${entry.start_year}) > end_year(${entry.end_year}) (${entry.name})`);
                        }
                        if (entry.first_seen && !ISO_DATE_RE.test(entry.first_seen)) {
                            stats.non_iso_dates++;
                            shardFailed = true;
                            recordSample(`${rel}: non-ISO first_seen=${entry.first_seen} (${entry.name})`);
                        }
                        if (entry.last_seen && !ISO_DATE_RE.test(entry.last_seen)) {
                            stats.non_iso_dates++;
                            shardFailed = true;
                            recordSample(`${rel}: non-ISO last_seen=${entry.last_seen} (${entry.name})`);
                        }
                        if (entry.first_seen && entry.last_seen && entry.first_seen > entry.last_seen) {
                            stats.inverted_date_spans++;
                            shardFailed = true;
                            recordSample(`${rel}: first_seen(${entry.first_seen}) > last_seen(${entry.last_seen}) (${entry.name})`);
                        }
                        if (primaryNorm && normalizeName(entry.name) === primaryNorm) {
                            stats.self_referential_primary++;
                            shardFailed = true;
                            recordSample(`${rel}: self-referential primary name (${entry.name})`);
                        }
                    }
                    if (shardFailed) recordFailing(shardType, file);
                } catch (err) {
                    stats.parse_errors++;
                    recordFailing(shardType, file);
                    recordSample(`${shardType}/${bucket.name}/${file}: parse error: ${err.message}`);
                }
            }
        }
    }

    console.log('\n=== Global Shard Sanity Check ===');
    console.log(JSON.stringify(stats, null, 2));
    if (samples.length > 0) {
        console.error('\nSample violations (up to 20):');
        samples.forEach(s => console.error(`  - ${s}`));
    }

    const failureCount = (
        stats.parse_errors +
        stats.inverted_year_spans +
        stats.inverted_date_spans +
        stats.non_iso_dates +
        stats.missing_source +
        stats.missing_kind +
        stats.self_referential_primary
    );

    return { failureCount, failingShards: Array.from(failingShards.values()) };
}

async function repairShards(failingShards) {
    if (!failingShards || failingShards.length === 0) return;
    console.log(`\n=== Repairing ${failingShards.length} Failing Shard(s) ===`);
    const client = new Client({
        user: process.env.DB_USER,
        host: process.env.DB_HOST,
        database: process.env.DB_NAME,
        password: process.env.DB_PASSWORD,
        port: process.env.DB_PORT
    });
    await client.connect();
    let repaired = 0;
    let errors = 0;
    try {
        for (const item of failingShards) {
            let params;
            if (item.shardType === 'internal') params = { usaw_lifter_id: item.id };
            else if (item.shardType === 'usaw') params = { usaw_id: item.id };
            else if (item.shardType === 'iwf') params = { iwf_id: item.id };
            else if (item.shardType === 'owlcms') params = { owlcms_id: item.id };
            else continue;

            const res = await generateAthlete(params, client);
            if (res && res.success) {
                repaired++;
            } else {
                errors++;
                console.error(`  [REPAIR FAIL] ${item.shardType}:${item.id} -> ${res?.error || res?.message || 'unknown error'}`);
            }
        }
    } finally {
        await client.end();
    }
    console.log(`Repair complete: ${repaired} rebuilt, ${errors} errors.`);
}

async function main() {
    let targetFailures = verifyTargetShards();
    let globalResult = TARGETS_ONLY ? { failureCount: 0, failingShards: [] } : scanAllShards();

    if (REPAIR && globalResult.failingShards.length > 0) {
        await repairShards(globalResult.failingShards);
        console.log('\n=== Re-Verifying After Repair ===');
        targetFailures = verifyTargetShards();
        globalResult = scanAllShards();
    }

    const totalFailures = targetFailures + globalResult.failureCount;
    if (totalFailures > 0) {
        console.error(`\n[VERIFY FAILED] Total failures: ${totalFailures}`);
        process.exit(1);
    }
    console.log('\n[VERIFY PASSED] All target shards and global invariants passed.');
}

if (require.main === module) {
    main().catch(err => {
        console.error('[VERIFY FATAL]', err);
        process.exit(1);
    });
}
