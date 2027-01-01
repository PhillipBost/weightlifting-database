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

    const { publishedMeets, coordinates, resolveSubdivision, saveIfUnchanged,
        protectedHost, hostMunicipality } = require('./lib/owlcms-host-subdivision');
    const { revalidateArchive } = require('./lib/revalidate-archive');
    let changed = false;
    try {
        for await (const meet of publishedMeets(supabase, meetId, true)) {
            const patch = {};
            try {
                if (protectedHost(meet)) continue;
                const prior = meet.geography_inference;
                const original = meet.rawCity?.trim() ? meet.rawCity : meet.rootCity;
                let source = meet;
                let parsed = hostMunicipality(meet);
                if (['region_conflict', 'country_conflict'].includes(parsed.reason)) continue;
                // Frontend publications can already have a clean city but no snapshot.
                // Recheck the address against today's host selections and venue.
                const snapshot = prior?.competition_city_raw && prior.municipality?.city === meet.city
                    ? prior.competition_city_raw : null;
                // A missing city can still have independent venue evidence for
                // subdivision resolution. Never recover its city from the file.
                for (const city of parsed.city ? new Set([snapshot, original]) : []) {
                    if (!city || city === meet.city) continue;
                    const candidate = { ...meet, city, venue: meet.venue || meet.rawVenue };
                    const address = hostMunicipality(candidate);
                    if (['region_conflict', 'country_conflict'].includes(address.reason)) {
                        parsed = null;
                        break;
                    }
                    if (address.city !== meet.city) continue;
                    source = candidate;
                    parsed = address;
                    break;
                }
                if (!parsed) continue;
                // Only normalize a copy of the submitted value. A different live
                // city can be a reviewed correction, even without a manual flag.
                // The publication hook targets one meet. During a catch-up sweep
                // only extract embedded addresses, leaving historical labels alone.
                const normalizeCity = meetId != null || parsed.street || parsed.postalCode;
                if (normalizeCity && source === meet && original && original === meet.city &&
                    parsed.city && parsed.city !== meet.city) {
                    patch.city = parsed.city;
                    patch.geography_inference = { ...meet.geography_inference,
                        competition_city_raw: original, municipality: parsed };
                }
                if (parsed.city && !coordinates(meet)) {
                    const geo = await geocodeOwlcmsMeet({
                        venue: parsed.street || meet.venue || (!original || source !== meet || original === meet.city ? meet.rawVenue : null),
                        city: parsed.city,
                        country: meet.host_country_code || meet.selectedCountry || meet.country,
                        subdivision: meet.host_subdivision_name || parsed.regionName,
                        postalCode: parsed.postalCode
                    });
                    if (geo && coordinates(geo) &&
                        (meet.latitude == null || Number(meet.latitude) === Number(geo.latitude)) &&
                        (meet.longitude == null || Number(meet.longitude) === Number(geo.longitude))) {
                        if (meet.latitude == null) patch.latitude = geo.latitude;
                        if (meet.longitude == null) patch.longitude = geo.longitude;
                        patch.geography_inference = { ...(patch.geography_inference || meet.geography_inference),
                            geocoding: geo };
                    }
                }
                // Country inferred by this search is not independent host evidence.
                const outcome = await resolveSubdivision({
                    ...meet, ...patch, city: parsed.regionCode ? source.city : parsed.city
                });
                Object.assign(patch, outcome.patch);
                if (Object.keys(patch).length) {
                    if (source !== meet) {
                        patch.geography_inference = { ...(patch.geography_inference || prior),
                            competition_city_raw: source.city, municipality: parsed };
                    }
                    if (!await saveIfUnchanged(supabase, meet, patch)) {
                        console.warn('[SWEEP] Concurrent change, skipped meet', meet.meet_id);
                        continue;
                    }
                    changed = true;
                }
                if (outcome.reason !== 'complete') {
                    console.log('[SWEEP] Subdivision', meet.meet_id, outcome.reason, outcome.duration_ms, 'ms');
                }
            } catch (err) {
                console.error('[SWEEP] Geography error for meet', meet.meet_id, err.message);
            }
        }
    } finally {
        if (changed) await revalidateArchive();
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
