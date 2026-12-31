#!/usr/bin/env node
/**
 * OWLCMS Meet Geocode & Country Sweep Worker
 * 
 * Identifies any Open Weightlifting Competition Management System (OWLCMS) meet records
 * missing latitude/longitude coordinates and resolves them using the cascading
 * geocoder (Photon primary, OpenStreetMap Nominatim fallback).
 * Checks missing host subdivisions even when coordinates are present.
 * Also synchronizes missing country codes on results from lifters.
 * 
 * Safe to run anytime, idempotent.
 * Supports targeted execution: node sweep-owlcms-geocodes.js --meet_id <id>
 */

require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { geocodeOwlcmsMeet } = require('./owlcms-geocoder');

const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
);

/**
 * Parse command line arguments for --meet_id <id>
 */
function parseArgs() {
    const args = process.argv.slice(2);
    let targetMeetId = null;

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--meet_id' || args[i] === '--meet' || args[i] === '-m') {
            if (args[i + 1]) {
                targetMeetId = parseInt(args[i + 1], 10);
                i++;
            }
        } else if (/^\d+$/.test(args[i])) {
            targetMeetId = parseInt(args[i], 10);
        }
    }

    return { targetMeetId: isNaN(targetMeetId) ? null : targetMeetId };
}

/**
 * Main geocode sweep task
 * 
 * @param {Object} [options] - Optional execution options
 * @param {number} [options.meetId] - Specific meet_id to target
 */
async function sweep(options = {}) {
    const meetId = options.meetId || parseArgs().targetMeetId;

    const { publishedMeets, coordinates, resolveSubdivision, saveIfUnchanged } = require('./lib/owlcms-host-subdivision');
    for await (const meet of publishedMeets(supabase, meetId, true)) {
        const patch = {};
        try {
            if (!coordinates(meet)) {
                const rawComp = { competitionCity: meet.rawCity, competitionSite: meet.rawVenue };
                const geo = await geocodeOwlcmsMeet({
                    venue: meet.venue || rawComp.competitionSite,
                    city: meet.city || rawComp.competitionCity,
                    country: meet.host_country_code || meet.country,
                    rawComp
                });
                if (geo && coordinates(geo) &&
                    (meet.latitude == null || Number(meet.latitude) === Number(geo.latitude)) &&
                    (meet.longitude == null || Number(meet.longitude) === Number(geo.longitude))) {
                    if (meet.latitude == null) patch.latitude = geo.latitude;
                    if (meet.longitude == null) patch.longitude = geo.longitude;
                    if (!meet.country && geo.country_name) patch.country = geo.country_name;
                    if (!meet.host_country_code && geo.ioc_country_code) patch.host_country_code = geo.ioc_country_code;
                }
            }
            // Country inferred by this search is not independent host evidence.
            const outcome = await resolveSubdivision({
                ...meet, latitude: patch.latitude ?? meet.latitude, longitude: patch.longitude ?? meet.longitude
            });
            Object.assign(patch, outcome.patch);
            if (Object.keys(patch).length && !await saveIfUnchanged(supabase, meet, patch)) {
                console.warn('[SWEEP] Concurrent change, skipped meet', meet.meet_id);
            } else if (outcome.reason !== 'complete') {
                console.log('[SWEEP] Subdivision', meet.meet_id, outcome.reason, outcome.duration_ms, 'ms');
            }
        } catch (err) {
            console.error('[SWEEP] Geography error for meet', meet.meet_id, err.message);
        }
    }

    // Sync missing country_code on owlcms_meet_results from owlcms_lifters
    let resultsQuery = supabase
        .from('owlcms_meet_results')
        .select('result_id, lifter_id')
        .is('country_code', null);

    if (meetId) {
        resultsQuery = resultsQuery.eq('meet_id', meetId);
    } else {
        resultsQuery = resultsQuery.limit(500);
    }

    const { data: missingResults, error: resErr } = await resultsQuery;

    if (!resErr && missingResults && missingResults.length > 0) {
        console.log(`[SWEEP] Found ${missingResults.length} result(s) with missing country_code. Synchronizing from lifters...`);
        const lifterIds = [...new Set(missingResults.map(r => r.lifter_id))];

        const { data: lifters } = await supabase
            .from('owlcms_lifters')
            .select('lifter_id, country_code')
            .in('lifter_id', lifterIds)
            .not('country_code', 'is', null);

        if (lifters && lifters.length > 0) {
            const countryByLifter = new Map(lifters.map(l => [l.lifter_id, l.country_code]));
            let updatedCount = 0;

            for (const res of missingResults) {
                const code = countryByLifter.get(res.lifter_id);
                if (code) {
                    await supabase
                        .from('owlcms_meet_results')
                        .update({ country_code: code })
                        .eq('result_id', res.result_id);
                    updatedCount++;
                }
            }
            console.log(`[SWEEP] ✓ Synchronized country_code for ${updatedCount} meet results.`);
        }
    }

    console.log('[SWEEP] Sweep completed.');
}

if (require.main === module) {
    sweep()
        .then(() => process.exit(0))
        .catch(err => {
            console.error('[SWEEP] Fatal error:', err);
            process.exit(1);
        });
}

module.exports = { sweep };
