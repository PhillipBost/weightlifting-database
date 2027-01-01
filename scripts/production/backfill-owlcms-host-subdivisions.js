'use strict';

// Preview by default. Only --apply enables database updates.
const { publishedMeets, resolveSubdivision, saveIfUnchanged } = require('./lib/owlcms-host-subdivision');

function count(table, row) {
    const country = row.host_country_code || row.country || 'unknown';
    const totals = table[country] ??= { both: 0, name_only: 0, code_only: 0, neither: 0 };
    const name = row.host_subdivision_name?.trim();
    const code = row.host_subdivision_code?.trim();
    totals[name ? (code ? 'both' : 'name_only') : (code ? 'code_only' : 'neither')]++;
}

async function backfill(db, apply = false, reverse) {
    const before = Object.create(null);
    const after = Object.create(null);
    let changed = 0;
    let failed = 0;
    const { revalidateArchive } = require('./lib/revalidate-archive');
    try {
        for await (const row of publishedMeets(db)) {
            count(before, row);
            const { reason, patch, duration_ms } = await resolveSubdivision(row, reverse);
            if (reason !== 'complete') {
                console.log(row.meet_id, reason, patch.host_subdivision_name, patch.host_subdivision_code, duration_ms, 'ms');
            }
            if (reason === 'resolved') {
                try {
                    if (!apply || await saveIfUnchanged(db, row, patch)) {
                        changed++;
                    } else {
                        failed++;
                        console.warn('Concurrent change, skipped', row.meet_id);
                    }
                } catch (error) {
                    failed++;
                    console.error('Write failed', row.meet_id, error.message);
                }
            }
            if (!apply) count(after, { ...row, ...patch });
        }
    } finally {
        if (apply && changed) await revalidateArchive();
    }
    if (apply) {
        for await (const row of publishedMeets(db)) count(after, row);
    }
    return { before, [apply ? 'after' : 'projected']: after, [apply ? 'updated' : 'proposed']: changed, failed };
}

async function main(args) {
    if (args.length > 1 || (args.length && !['--apply', '--dry-run'].includes(args[0]))) {
        throw new Error('Expected --dry-run (default) or --apply');
    }
    require('dotenv').config();
    const db = require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL,
        process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY);
    const report = await backfill(db, args[0] === '--apply');
    console.log(JSON.stringify(report, null, 2));
    if (report.failed) process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});

module.exports = { backfill };
