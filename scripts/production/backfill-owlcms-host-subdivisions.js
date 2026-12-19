/**
 * Conservative Historical Backfill: OWLCMS Host Subdivisions
 *
 * Reverse-geocodes published owlcms_meets rows that have verified latitude and
 * longitude coordinates via OpenStreetMap (OSM) Nominatim (zoom=10, addressdetails=1)
 * to populate host_subdivision_code (ISO 3166-2) and host_subdivision_name.
 *
 * Policy:
 *   - Only processes meets with non-null latitude & longitude and NULL
 *     host_subdivision_code.
 *   - Verifies resolved country matches host_country_code before writing.
 *   - Records provenance in geography_inference.subdivision_backfill.
 *   - Leaves meets without verified coordinates or without a verified match NULL.
 *
 * Usage:
 *   node scripts/production/backfill-owlcms-host-subdivisions.js [--dry-run]
 */

require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const {
    reverseGeocodeSubdivision,
    IOC_TO_ISO2_MAP
} = require('./owlcms-geocoder.js');

const dryRun = process.argv.includes('--dry-run');

function getSupabaseClient() {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
        throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment');
    }
    return createClient(url, key);
}

async function main() {
    const sb = getSupabaseClient();
    const { data: meets, error } = await sb
        .from('owlcms_meets')
        .select('meet_id, meet_name, host_country_code, city, latitude, longitude, host_subdivision_code, host_subdivision_name, geography_inference')
        .eq('status', 'published')
        .not('latitude', 'is', null)
        .not('longitude', 'is', null)
        .is('host_subdivision_code', null)
        .order('meet_id', { ascending: true });

    if (error) {
        console.error('[BACKFILL_SUBDIVISIONS] Query failed:', error.message);
        process.exit(1);
    }

    console.log(`[BACKFILL_SUBDIVISIONS] Eligible published meets: ${meets.length} (dryRun=${dryRun})`);

    let updated = 0;
    let skipped = 0;

    for (const meet of meets) {
        const expectedIso2 = meet.host_country_code ? IOC_TO_ISO2_MAP[meet.host_country_code] : null;
        const result = await reverseGeocodeSubdivision(meet.latitude, meet.longitude, expectedIso2);

        if (!result || (!result.subdivision_code && !result.subdivision_name)) {
            console.log(`[BACKFILL_SUBDIVISIONS] Meet ${meet.meet_id} (${meet.meet_name}): no verified subdivision match`);
            skipped++;
            continue;
        }

        console.log(
            `[BACKFILL_SUBDIVISIONS] Meet ${meet.meet_id} (${meet.city || 'unknown city'}): ` +
            `${result.subdivision_code || 'null'} | ${result.subdivision_name || 'null'}`
        );

        if (!dryRun) {
            const nextInference = Object.assign({}, meet.geography_inference || {}, {
                subdivision_backfill: {
                    backfilled_at: new Date().toISOString(),
                    provider: result.provider,
                    country_code: result.country_code,
                    subdivision_code: result.subdivision_code,
                    subdivision_name: result.subdivision_name,
                    display_name: result.display_name
                }
            });

            const { error: updErr } = await sb
                .from('owlcms_meets')
                .update({
                    host_subdivision_code: result.subdivision_code,
                    host_subdivision_name: result.subdivision_name,
                    geography_inference: nextInference
                })
                .eq('meet_id', meet.meet_id);

            if (updErr) {
                console.error(`[BACKFILL_SUBDIVISIONS] Failed to update meet ${meet.meet_id}: ${updErr.message}`);
                skipped++;
                continue;
            }
        }
        updated++;
    }

    console.log(`[BACKFILL_SUBDIVISIONS] Done. updated=${updated}, skipped=${skipped}, dryRun=${dryRun}`);
}

main().catch((err) => {
    console.error('[BACKFILL_SUBDIVISIONS] Fatal:', err);
    process.exit(1);
});
