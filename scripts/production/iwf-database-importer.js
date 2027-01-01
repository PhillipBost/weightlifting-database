#!/usr/bin/env node
/**
 * IWF Database Importer - Complete Import Pipeline Orchestrator
 *
 * @module iwf-database-importer
 *
 * Coordinates complete IWF results import workflow from scraping through database storage.
 *
 * Pipeline Stages:
 * 1. **Event Results Scraping**: Calls iwf-results-scraper to extract competition data
 * 2. **Analytics Enrichment**: Calculates successful attempts, bounce-back, Q-scores
 * 3. **Lifter Management**: Finds or creates lifter records with name normalization
 * 4. **Meet Management**: Creates meet records with geocoded location data
 * 5. **Location Management**: Geocodes meet cities using Nominatim API
 * 6. **Results Import**: Batch imports results with conflict resolution (upsert)
 * 7. **YTD Calculation**: Calculates year-to-date bests for each lifter chronologically
 * 8. **Summary Generation**: Creates comprehensive import report
 *
 * Key Features:
 * - Intelligent deduplication (finds existing lifters by name/birth year/country)
 * - Batch processing with configurable batch sizes
 * - Comprehensive error handling with retry logic
 * - YTD backfill tracking (returns affected lifters for targeted backfill)
 * - Dry run mode for testing
 * - Force mode to re-import existing events
 *
 * Main Export:
 * - `importEventToDatabase(eventId, year, date, options)` - Complete import pipeline
 *
 * Usage:
 *   # Single event import
 *   node iwf-database-importer.js --event-id 661 --year 2025 --date "2025-06-01"
 *
 *   # Force re-import (overwrite existing)
 *   node iwf-database-importer.js --event-id 661 --year 2025 --force
 *
 *   # Batch import from events file
 *   node iwf-database-importer.js --events-file output/iwf_events_2024.json
 *
 *   # Dry run (scrape but don't import)
 *   node iwf-database-importer.js --event-id 661 --year 2025 --dry-run
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const meetManager = require('./iwf-meet-manager');
const resultsImporter = require('./iwf-results-importer');
const lifterManager = require('./iwf-lifter-manager');
const LockManager = require('./iwf-lock-manager');
const config = require('./iwf-config');
const { triggerMeetShardRefresh } = require('./lib/meet-shard-refresh');

// ============================================================================
// SCRAPER INTEGRATION
// ============================================================================

/**
 * Run IWF results scraper as child process
 * Returns scraped data from scraper module
 *
 * @param {string} eventId - IWF event ID
 * @param {number} year - Event year
 * @param {string} eventDate - Event date (YYYY-MM-DD)
 * @returns {Promise<Object>} - Scraper result data
 */
async function runScraper(eventId, year, eventDate, endpoint, targetUrl = null, reuseBrowser = false) {
    console.log(`\n${'='.repeat(80)}`);
    console.log(`SCRAPING EVENT ${eventId}`);
    console.log('='.repeat(80));

    // Import scraper module and run it
    const scraper = require('./iwf-results-scraper');

    try {
        // Initialize browser (no-op if already open in a shared/batch session)
        await scraper.initBrowser();

        // Scrape event results
        const result = await scraper.scrapeEventResults(eventId, year, eventDate, endpoint, targetUrl);

        // Close browser unless reusing an active batch session
        if (!reuseBrowser) {
            await scraper.closeBrowser();
        }

        if (!result.success) {
            throw new Error('Scraper failed to complete successfully');
        }

        return result;

    } catch (error) {
        console.error(`❌ Scraper error: ${error.message}`);
        throw error;
    }
}

// ============================================================================
// IMPORT WORKFLOW
// ============================================================================

function tokenizeName(str) {
    return (str || '')
        .toLowerCase()
        .replace(/[.\-_/]/g, ' ')
        .replace(/[^a-z0-9\s]/g, '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
}

function levenshteinDistance(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let curr = [i];
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
        }
        for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
    }
    return prev[b.length];
}

function isFuzzyTokenMatch(tokA, tokB) {
    if (tokA === tokB) return true;
    const maxLen = Math.max(tokA.length, tokB.length);
    const minLen = Math.min(tokA.length, tokB.length);
    if (minLen < 4) return false;
    const maxDist = maxLen >= 8 ? 2 : 1;
    if (Math.abs(tokA.length - tokB.length) > maxDist) return false;
    return levenshteinDistance(tokA, tokB) <= maxDist;
}

function findMatchingDbScorecard(sc, existingDbScorecards) {
    if (!existingDbScorecards || existingDbScorecards.length === 0) return null;

    const normWc = (sc.weight_class || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const scTokens = tokenizeName(sc.name || sc.athlete_name);
    const sameWcRows = existingDbScorecards.filter(r => {
        const rNormWc = (r.weight_class || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return !(normWc && rNormWc && normWc !== rNormWc);
    });

    // Priority 1: Match by IWF Lifter ID if available on both sides
    let match = sc.iwf_lifter_id
        ? sameWcRows.find(r => r.iwf_lifters?.iwf_lifter_id != null && String(r.iwf_lifters.iwf_lifter_id) === String(sc.iwf_lifter_id))
        : null;

    // Priority 2: All scraped tokens appear in stored name
    if (!match && scTokens.length > 0) {
        match = sameWcRows.find(r => {
            const rName = (r.lifter_name || '').toLowerCase();
            return scTokens.every(tok => rName.includes(tok));
        });
    }

    // Priority 3: Stored name tokens are a subset of scraped name tokens (handles added middle names)
    if (!match && scTokens.length >= 2) {
        const scNation = (sc.nation || '').trim().toUpperCase();
        const candidates = sameWcRows.filter(r => {
            if (scNation && r.country_code && r.country_code.trim().toUpperCase() !== scNation) return false;
            if (sc.birth_year && r.birth_year && Number(r.birth_year) !== Number(sc.birth_year)) return false;
            const rTokens = tokenizeName(r.lifter_name);
            return rTokens.length >= 2 && rTokens.every(tok => scTokens.includes(tok));
        });
        if (candidates.length === 1) {
            match = candidates[0];
        }
    }

    // Priority 4: Unique >= 2 matching tokens (allowing 1-2 char typos) with matching country_code + birth_year
    if (!match && scTokens.length >= 2 && sc.birth_year) {
        const scNation = (sc.nation || '').trim().toUpperCase();
        const uniqueScTokens = [...new Set(scTokens)];
        const candidates = sameWcRows.filter(r => {
            if (scNation && r.country_code && r.country_code.trim().toUpperCase() !== scNation) return false;
            if (!r.birth_year || Number(r.birth_year) !== Number(sc.birth_year)) return false;
            const rTokens = [...new Set(tokenizeName(r.lifter_name))];
            const overlap = uniqueScTokens.filter(t => rTokens.some(rt => isFuzzyTokenMatch(t, rt))).length;
            return overlap >= 2;
        });
        if (candidates.length === 1) {
            match = candidates[0];
        }
    }

    // Priority 5: Unique stored-token-subset match in same weight_class + country_code (ignoring birth_year)
    if (!match && scTokens.length >= 2) {
        const scNation = (sc.nation || '').trim().toUpperCase();
        const candidates = sameWcRows.filter(r => {
            if (scNation && r.country_code && r.country_code.trim().toUpperCase() !== scNation) return false;
            const rTokens = tokenizeName(r.lifter_name);
            return rTokens.length >= 2 && rTokens.every(tok => scTokens.includes(tok));
        });
        if (candidates.length === 1) {
            match = candidates[0];
        }
    }

    return match || null;
}

/**
 * Resolve an IWF-to-IWF ID conflict (same athlete assigned two different iwf_lifter_id profiles
 * across meets) by visiting both IWF bio pages and checking exact birth_date, gender, and nation.
 * Creates/links the second iwf_lifters row via athlete_aliases (check_alias_type = 2), assigns the
 * most recent meet's name to the primary iwf_lifters row, and preserves historical meet result names.
 */
async function resolveIwfIdConflictViaBioPages(ath, match, scNormName, existingMeet, options = {}, existingIwfQueueMap = null) {
    const scraper = require('./iwf-results-scraper');
    const dbLifterId = match.db_lifter_id;
    const dbIwfId = match.iwf_lifters?.iwf_lifter_id;

    // Skip immediately (no warning noise, no bio scrape) if already in admin_review_queue
    if (existingIwfQueueMap && dbLifterId && ath.iwf_lifter_id) {
        const queued = existingIwfQueueMap.get(`ent:${dbLifterId}->${ath.iwf_lifter_id}`);
        if (queued) {
            const st = (queued.status || '').toUpperCase();
            if (st === 'PENDING') {
                return { resolved: false, action: 'ALREADY_IN_QUEUE', existingStatus: st, existingQueueId: queued.id, reason: 'Already in admin_review_queue (PENDING)' };
            }
            return { resolved: false, action: 'PREVIOUSLY_RESOLVED', existingStatus: st, existingQueueId: queued.id, reason: `Previously resolved (${st})` };
        }
    }

    const normalizeBioUrl = (u) => {
        if (!u || typeof u !== 'string') return null;
        try {
            return new URL(u, 'https://iwf.sport').toString();
        } catch (_) {
            return null;
        }
    };
    const dbBioUrl = normalizeBioUrl(match.iwf_lifters?.iwf_athlete_url);
    const scrapedBioUrl = normalizeBioUrl(ath.iwf_athlete_url);

    console.log(`\n  ⚠️ IWF ID Conflict (${ath.weight_class || 'N/A'}): Scraped IWF ID ${ath.iwf_lifter_id} ("${ath.name}") vs DB IWF ID ${dbIwfId} (iwf_lifters #${dbLifterId}, "${match.iwf_lifters?.athlete_name}")`);
    console.log(`     Verifying via IWF bio pages...`);

    const scrapedBio = scrapedBioUrl ? await scraper.scrapeAthleteBio(scrapedBioUrl) : { success: false };
    const dbBio = dbBioUrl ? await scraper.scrapeAthleteBio(dbBioUrl) : { success: false };

    const sDob = scrapedBio.birth_date || null;
    const dDob = dbBio.birth_date || null;
    const sYear = (sDob ? parseInt(sDob.slice(0, 4), 10) : null) || ath.birth_year || null;
    const dYear = (dDob ? parseInt(dDob.slice(0, 4), 10) : null) || match.birth_year || null;
    const sGender = scrapedBio.gender || ath.gender || null;
    const dGender = dbBio.gender || null;
    const sCountry = scrapedBio.country_code || ath.nation || null;
    const dCountry = dbBio.country_code || match.country_code || null;

    console.log(`     Scraped Bio (ID ${ath.iwf_lifter_id}): DOB=${sDob || 'unknown'}, Gender=${sGender || '?'}, Country=${sCountry || '?'}`);
    console.log(`     DB Bio      (ID ${dbIwfId}): DOB=${dDob || 'unknown'}, Gender=${dGender || '?'}, Country=${dCountry || '?'}`);

    const exactNameMatch = Boolean(
        scNormName &&
        match.iwf_lifters?.athlete_name &&
        scNormName.toLowerCase() === match.iwf_lifters.athlete_name.trim().toLowerCase()
    );
    const sTokens = tokenizeName(scNormName);
    const dTokens = tokenizeName(match.iwf_lifters?.athlete_name);
    const [shorterToks, longerToks] = sTokens.length <= dTokens.length ? [sTokens, dTokens] : [dTokens, sTokens];
    const isTokenSubset = shorterToks.length >= 2 && shorterToks.every(t => longerToks.some(lt => isFuzzyTokenMatch(t, lt)));
    const hasPlaceholderDob = Boolean((sDob && sDob.endsWith('-01-01')) || (dDob && dDob.endsWith('-01-01')));
    const allowYearMismatchReview = exactNameMatch || (isTokenSubset && ((sYear && dYear && Math.abs(sYear - dYear) <= 2) || hasPlaceholderDob));

    // Hard mismatch if gender or country disagrees, or if birth year disagrees without exact/subset review match
    if ((sGender && dGender && sGender !== dGender) ||
        (sCountry && dCountry && sCountry !== dCountry) ||
        (sYear && dYear && sYear !== dYear && !allowYearMismatchReview)) {
        console.log(`     ❌ Bio verification MISMATCH — treating as distinct athletes (no merge, no overwrite).`);
        return { resolved: false, action: 'MISMATCH' };
    }

    // Confirmed same person if both exact YYYY-MM-DD DOBs match
    const dobConfirmed = Boolean(sDob && dDob && sDob === dDob);

    if (!dobConfirmed) {
        const overlapCount = sTokens.filter(t => dTokens.some(dt => isFuzzyTokenMatch(t, dt))).length;
        const nameSimilar = exactNameMatch || isTokenSubset || overlapCount >= 2;
        const yearMatches = Boolean(sYear && dYear && sYear === dYear);

        if (!nameSimilar || (!yearMatches && !allowYearMismatchReview)) {
            console.log(`     ❌ Bio verification inconclusive and insufficient name/birth-year match — skipping.`);
            return { resolved: false, action: 'MISMATCH' };
        }

        const reviewReason = !yearMatches
            ? `Fractured IWF profile candidate: exact same name & country (${sCountry || dCountry || '?'}), DOB differs (${sDob || sYear || 'unknown'} vs ${dDob || dYear || 'unknown'})`
            : (sDob && dDob)
                ? `Same name & birth year (${sYear}), DOB differs (${sDob} vs ${dDob}; potential placeholder, swapped month/day, or typo)`
                : `Same name & birth year (${sYear}), bio DOB incomplete (${sDob || 'unknown'} vs ${dDob || 'unknown'})`;

        console.log(`     ⚠️ Flagged for review (IWF ↔ IWF): ${reviewReason}`);
        if (!options.dryRun) {
            const { data: existingQ } = await config.supabaseIWF
                .from('admin_review_queue')
                .select('id, status')
                .eq('category', 'iwf_duplicate')
                .eq('primary_entity_id', dbLifterId)
                .eq('candidate_entity_id', ath.iwf_lifter_id)
                .limit(1);

            if (!existingQ || existingQ.length === 0) {
                const { data: insertedQ, error: qErr } = await config.supabaseIWF.from('admin_review_queue').insert({
                    category: 'iwf_duplicate',
                    status: 'PENDING',
                    title: `Potential IWF ↔ IWF Match: #${dbLifterId} (IWF ${dbIwfId}) vs IWF ${ath.iwf_lifter_id} ("${scNormName}")`,
                    primary_entity_type: 'iwf_lifters',
                    primary_entity_id: dbLifterId,
                    candidate_entity_type: 'iwf_lifters',
                    candidate_entity_id: ath.iwf_lifter_id,
                    confidence_score: 75,
                    evidence: {
                        federations: ['IWF', 'IWF'],
                        reason: reviewReason,
                        scraped_iwf_id: ath.iwf_lifter_id,
                        scraped_name: scNormName,
                        scraped_athlete_url: scrapedBioUrl,
                        scraped_bio: scrapedBio,
                        db_iwf_id: dbIwfId,
                        db_name: match.iwf_lifters?.athlete_name,
                        db_athlete_url: dbBioUrl,
                        db_bio: dbBio
                    }
                }).select('id').single();
                if (qErr) {
                    console.warn(`     ⚠️ Failed staging to admin_review_queue: ${qErr.message}`);
                } else {
                    console.log(`     ✓ Staged to admin_review_queue (category: iwf_duplicate, ID: ${insertedQ?.id || 'N/A'}).`);
                }
            } else {
                const st = (existingQ[0].status || '').toUpperCase();
                if (st === 'PENDING') {
                    console.log(`     ✓ Already in admin_review_queue (ID: ${existingQ[0].id}, status: ${st}).`);
                    return { resolved: false, action: 'ALREADY_IN_QUEUE', existingStatus: st, existingQueueId: existingQ[0].id, reason: reviewReason };
                }
                return { resolved: false, action: 'PREVIOUSLY_RESOLVED', existingStatus: st, existingQueueId: existingQ[0].id, reason: reviewReason };
            }
        }
        return { resolved: false, action: 'REVIEW_STAGED', reason: reviewReason };
    }

    // Determine whether this meet is the most recent meet for this athlete
    let isMostRecentMeet = true;
    const thisMeetTs = existingMeet?.date ? Date.parse(existingMeet.date) : NaN;
    if (!isNaN(thisMeetTs)) {
        const { data: priorMeets } = await config.supabaseIWF
            .from('iwf_meet_results')
            .select('date')
            .eq('db_lifter_id', dbLifterId);
        for (const pm of (priorMeets || [])) {
            const pmTs = pm.date ? Date.parse(pm.date) : NaN;
            if (!isNaN(pmTs) && pmTs > thisMeetTs) {
                isMostRecentMeet = false;
                break;
            }
        }
    }

    const actionTag = options.dryRun ? '(would apply)' : '(applying)';
    console.log(`     ✅ Confirmed SAME athlete (DOB ${sDob}). Creating IWF ↔ IWF alias & preserving historical meet result names ${actionTag}`);
    if (isMostRecentMeet) {
        console.log(`        Primary iwf_lifters #${dbLifterId} name -> "${scNormName}" (most recent meet)`);
    }

    if (options.dryRun) {
        return { resolved: true, action: 'DRY_RUN_LINKED', newName: scNormName };
    }

    // 1. Find or create the second iwf_lifters row strictly by ath.iwf_lifter_id
    // (Do NOT call findOrCreateLifter here, as its Step 2 name/birth_year fallback would return dbLifterId)
    let { data: secondLifter, error: secondLookupErr } = await config.supabaseIWF
        .from('iwf_lifters')
        .select('*')
        .eq('iwf_lifter_id', ath.iwf_lifter_id)
        .maybeSingle();

    if (secondLookupErr) {
        throw new Error(`Failed querying second iwf_lifters record for IWF ID ${ath.iwf_lifter_id}: ${secondLookupErr.message}`);
    }

    if (!secondLifter) {
        const secCountry = ath.nation || sCountry || null;
        const { data: insertedLifter, error: insertSecErr } = await config.supabaseIWF
            .from('iwf_lifters')
            .insert([{
                athlete_name: scNormName,
                gender: sGender || null,
                birth_year: ath.birth_year || scrapedBio.birth_year || null,
                country_code: secCountry,
                country_name: secCountry ? lifterManager.mapCountryCodeToName(secCountry) : null,
                iwf_lifter_id: ath.iwf_lifter_id,
                iwf_athlete_url: scrapedBioUrl || null
            }])
            .select('*')
            .single();

        if (insertSecErr) {
            throw new Error(`Failed creating second iwf_lifters record for IWF ID ${ath.iwf_lifter_id}: ${insertSecErr.message}`);
        }
        secondLifter = insertedLifter;
        console.log(`        ✓ Created second iwf_lifters #${secondLifter.db_lifter_id} for IWF ID ${ath.iwf_lifter_id}`);
    }

    if (!secondLifter || !secondLifter.db_lifter_id) {
        throw new Error(`Failed to resolve second iwf_lifters record for IWF ID ${ath.iwf_lifter_id}`);
    }

    // 2. Insert IWF <-> IWF pairwise edge in athlete_aliases (check_alias_type = 2)
    if (secondLifter.db_lifter_id !== dbLifterId) {
        const { data: existingAlias } = await config.supabaseIWF
            .from('athlete_aliases')
            .select('alias_id')
            .or(`and(iwf_db_lifter_id.eq.${dbLifterId},iwf_db_lifter_id_2.eq.${secondLifter.db_lifter_id}),and(iwf_db_lifter_id.eq.${secondLifter.db_lifter_id},iwf_db_lifter_id_2.eq.${dbLifterId})`)
            .limit(1);

        if (!existingAlias || existingAlias.length === 0) {
            const { error: aliasErr } = await config.supabaseIWF
                .from('athlete_aliases')
                .insert({
                    iwf_db_lifter_id: dbLifterId,
                    iwf_db_lifter_id_2: secondLifter.db_lifter_id,
                    match_confidence: 100,
                    manual_override: false
                });
            if (aliasErr) {
                throw new Error(`Failed inserting IWF <-> IWF athlete_aliases edge: ${aliasErr.message}`);
            }
            console.log(`        ✓ Inserted IWF ↔ IWF edge in athlete_aliases: #${dbLifterId} ↔ #${secondLifter.db_lifter_id}`);
        }
    }

    // 3. Re-point ONLY this meet's result to secondLifter & preserve its meet result name
    if (match.db_result_id) {
        const { error: resErr } = await config.supabaseIWF
            .from('iwf_meet_results')
            .update({ db_lifter_id: secondLifter.db_lifter_id, lifter_name: scNormName })
            .eq('db_result_id', match.db_result_id);
        if (resErr) {
            throw new Error(`Failed updating iwf_meet_results[${match.db_result_id}]: ${resErr.message}`);
        }
    }

    // 4. Assign the most recent meet's name to the primary iwf_lifters record
    if (isMostRecentMeet && dbLifterId) {
        const { error: primErr } = await config.supabaseIWF
            .from('iwf_lifters')
            .update({ athlete_name: scNormName })
            .eq('db_lifter_id', dbLifterId);
        if (primErr) {
            throw new Error(`Failed updating primary iwf_lifters[${dbLifterId}]: ${primErr.message}`);
        }
    }

    return { resolved: true, action: 'LINKED', secondDbLifterId: secondLifter.db_lifter_id, newName: scNormName };
}

/**
 * Scan other public.iwf_lifters records in the same (country_code, birth_year)
 * for cross-meet IWF-to-IWF duplicate profiles not yet linked in athlete_aliases.
 */
async function checkCrossMeetIwfDuplicates(ath, match, scNormName, iwfLiftersByCountryYear, alreadyLinkedPairs, options = {}, existingIwfQueueMap = null) {
    const scraper = require('./iwf-results-scraper');
    const dbLifterId = match.db_lifter_id;
    const dbIwfId = match.iwf_lifters?.iwf_lifter_id || null;
    const country = (ath.nation || match.country_code || '').trim().toUpperCase();
    const birthYear = ath.birth_year || match.birth_year || null;
    if (!dbLifterId || !country || !birthYear) return { links: 0, reviews: [], mismatches: 0 };

    const pool = [
        ...(iwfLiftersByCountryYear.get(`${country}_${birthYear}`) || []),
        ...(iwfLiftersByCountryYear.get(`NULL_${birthYear}`) || [])
    ];
    const myTokens = tokenizeName(scNormName || match.iwf_lifters?.athlete_name);
    if (myTokens.length < 2) return { links: 0, reviews: [], mismatches: 0 };

    const gender = (ath.gender || '').toUpperCase() || null;
    const normalizeBioUrl = (u) => {
        if (!u || typeof u !== 'string') return null;
        try {
            return new URL(u, 'https://iwf.sport').toString();
        } catch (_) {
            return null;
        }
    };

    let links = 0;
    let mismatches = 0;
    const reviews = [];
    const alreadyInQueue = [];
    const previouslyResolved = [];

    for (const other of pool) {
        if (other.db_lifter_id === dbLifterId) continue;
        if (gender && other.gender && other.gender.toUpperCase() !== gender) continue;

        const pairKey = dbLifterId < other.db_lifter_id
            ? `${dbLifterId}-${other.db_lifter_id}`
            : `${other.db_lifter_id}-${dbLifterId}`;
        if (alreadyLinkedPairs.has(pairKey)) continue;

        const otherTokens = tokenizeName(other.athlete_name);
        if (otherTokens.length < 2) continue;
        const uniqueMyTokens = [...new Set(myTokens)];
        const otherTokenSet = new Set(otherTokens);
        const overlap = uniqueMyTokens.filter(t => otherTokenSet.has(t)).length;
        if (overlap < 2) continue;

        alreadyLinkedPairs.add(pairKey);

        // Skip bio-page scraping if this pair is already in admin_review_queue (PENDING, APPROVED, or REJECTED)
        if (existingIwfQueueMap) {
            const candEntityId = other.iwf_lifter_id || other.db_lifter_id;
            const queued = existingIwfQueueMap.get(`db:${pairKey}`)
                || existingIwfQueueMap.get(`ent:${dbLifterId}->${candEntityId}`)
                || existingIwfQueueMap.get(`ent:${other.db_lifter_id}->${dbIwfId || dbLifterId}`);
            if (queued) {
                const st = (queued.status || '').toUpperCase();
                const entry = {
                    name: scNormName,
                    db_lifter_id: dbLifterId,
                    db_iwf_id: dbIwfId,
                    scraped_iwf_id: candEntityId,
                    other_db_lifter_id: other.db_lifter_id,
                    other_name: other.athlete_name,
                    queue_id: queued.id,
                    source: 'cross_meet_duplicate',
                    reason: st === 'PENDING' ? 'Already in admin_review_queue (PENDING)' : `Previously resolved (${st})`,
                    status: st
                };
                if (st === 'PENDING') {
                    console.log(`  ⏭️  Skipping Cross-Meet IWF ↔ IWF Candidate #${dbLifterId} vs #${other.db_lifter_id} — already in admin_review_queue (ID: ${queued.id}, status: PENDING)`);
                    alreadyInQueue.push(entry);
                } else {
                    previouslyResolved.push(entry);
                }
                continue;
            }
        }

        const myBioUrl = normalizeBioUrl(ath.iwf_athlete_url || match.iwf_lifters?.iwf_athlete_url);
        const otherBioUrl = normalizeBioUrl(other.iwf_athlete_url);

        console.log(`\n  🔍 Cross-Meet IWF ↔ IWF Candidate (${ath.weight_class || 'N/A'}): #${dbLifterId} (IWF ${dbIwfId || 'N/A'}, "${scNormName}") vs #${other.db_lifter_id} (IWF ${other.iwf_lifter_id || 'N/A'}, "${other.athlete_name}")`);

        const myBio = myBioUrl ? await scraper.scrapeAthleteBio(myBioUrl) : { success: false };
        const otherBio = otherBioUrl ? await scraper.scrapeAthleteBio(otherBioUrl) : { success: false };

        const myDob = myBio.birth_date || null;
        const otherDob = otherBio.birth_date || null;
        const myGender = myBio.gender || gender || null;
        const otherGender = otherBio.gender || other.gender || null;

        console.log(`     Bio 1 (ID ${dbIwfId || dbLifterId}): DOB=${myDob || 'unknown'}, Gender=${myGender || '?'}, Country=${country}`);
        console.log(`     Bio 2 (ID ${other.iwf_lifter_id || other.db_lifter_id}): DOB=${otherDob || 'unknown'}, Gender=${otherGender || '?'}, Country=${other.country_code || country}`);

        if ((myGender && otherGender && myGender.toUpperCase() !== otherGender.toUpperCase()) ||
            (otherBio.country_code && otherBio.country_code.toUpperCase() !== country)) {
            console.log(`     ❌ Gender/country mismatch — skipping.`);
            mismatches++;
            continue;
        }

        if (myDob && otherDob && myDob === otherDob) {
            console.log(`     ✅ Confirmed SAME athlete (DOB ${myDob}). ${options.dryRun ? '(would link in athlete_aliases)' : 'Linking in athlete_aliases...'}`);
            if (!options.dryRun) {
                const { error: aliasErr } = await config.supabaseIWF
                    .from('athlete_aliases')
                    .insert({
                        iwf_db_lifter_id: dbLifterId,
                        iwf_db_lifter_id_2: other.db_lifter_id,
                        match_confidence: 100,
                        manual_override: false
                    });
                if (aliasErr) {
                    console.warn(`     ⚠️ Failed inserting athlete_aliases edge: ${aliasErr.message}`);
                } else {
                    console.log(`     ✓ Inserted IWF ↔ IWF edge in athlete_aliases: #${dbLifterId} ↔ #${other.db_lifter_id}`);
                }
            }
            links++;
        } else {
            const reviewReason = (myDob && otherDob)
                ? `Cross-meet same name & birth year (${birthYear}), DOB differs (${myDob} vs ${otherDob}; potential placeholder, swapped month/day, or typo)`
                : `Cross-meet same name & birth year (${birthYear}), bio DOB incomplete (${myDob || 'unknown'} vs ${otherDob || 'unknown'})`;
            console.log(`     ⚠️ Flagged for review (IWF ↔ IWF): ${reviewReason}`);

            let isAlreadyQueued = false;
            let existingQueueStatus = null;
            if (!options.dryRun) {
                const candEntityId = other.iwf_lifter_id || other.db_lifter_id;
                const { data: existingQ } = await config.supabaseIWF
                    .from('admin_review_queue')
                    .select('id, status')
                    .eq('category', 'iwf_duplicate')
                    .or(`and(primary_entity_id.eq.${dbLifterId},candidate_entity_id.eq.${candEntityId}),and(primary_entity_id.eq.${other.db_lifter_id},candidate_entity_id.eq.${dbIwfId || dbLifterId})`)
                    .limit(1);

                if (!existingQ || existingQ.length === 0) {
                    const { data: insertedQ, error: qErr } = await config.supabaseIWF.from('admin_review_queue').insert({
                        category: 'iwf_duplicate',
                        status: 'PENDING',
                        title: `Potential IWF ↔ IWF Match: #${dbLifterId} (IWF ${dbIwfId || 'N/A'}) vs #${other.db_lifter_id} (IWF ${other.iwf_lifter_id || 'N/A'}) ("${scNormName}")`,
                        primary_entity_type: 'iwf_lifters',
                        primary_entity_id: dbLifterId,
                        candidate_entity_type: 'iwf_lifters',
                        candidate_entity_id: candEntityId,
                        confidence_score: 75,
                        evidence: {
                            federations: ['IWF', 'IWF'],
                            reason: reviewReason,
                            scraped_iwf_id: other.iwf_lifter_id,
                            other_db_lifter_id: other.db_lifter_id,
                            scraped_name: other.athlete_name,
                            scraped_athlete_url: otherBioUrl,
                            scraped_bio: otherBio,
                            db_iwf_id: dbIwfId,
                            db_name: scNormName,
                            db_athlete_url: myBioUrl,
                            db_bio: myBio
                        }
                    }).select('id').single();
                    if (qErr) {
                        console.warn(`     ⚠️ Failed staging to admin_review_queue: ${qErr.message}`);
                    } else {
                        console.log(`     ✓ Staged to admin_review_queue (category: iwf_duplicate, ID: ${insertedQ?.id || 'N/A'}).`);
                    }
                } else {
                    isAlreadyQueued = true;
                    existingQueueStatus = existingQ[0].status;
                    console.log(`     ✓ Already in admin_review_queue (ID: ${existingQ[0].id}, status: ${existingQ[0].status}).`);
                }
            }

            const reviewEntry = {
                name: scNormName,
                db_lifter_id: dbLifterId,
                db_iwf_id: dbIwfId,
                scraped_iwf_id: other.iwf_lifter_id || other.db_lifter_id,
                reason: reviewReason,
                status: existingQueueStatus
            };
            if (isAlreadyQueued) {
                const st = (existingQueueStatus || '').toUpperCase();
                if (st === 'PENDING') {
                    alreadyInQueue.push(reviewEntry);
                } else {
                    previouslyResolved.push(reviewEntry);
                }
            } else {
                reviews.push(reviewEntry);
            }
        }
    }

    return { links, reviews, alreadyInQueue, previouslyResolved, mismatches };
}

/**
 * Import single event to database
 * Main workflow orchestrator
 *
 * @param {string} eventId - IWF event ID
 * @param {number} year - Event year
 * @param {string} eventDate - Event date (YYYY-MM-DD)
 * @param {Object} options - Import options
 * @returns {Promise<Object>} - Import summary
 */
async function importEventToDatabase(eventId, year, eventDate, options = {}) {
    const startTime = Date.now();
    let lockAcquired = false;

    const summary = {
        iwf_meet_id: eventId ? String(eventId) : null,
        eventId: eventId,
        year: year,
        eventDate: eventDate,
        success: false,
        meet: null,
        importStats: null,
        errors: [],
        executionTimeMs: 0,
        affectedLifters: []  // Will be populated with {db_lifter_id, year} objects
    };

    try {
        LockManager.acquireLock();
        lockAcquired = true;

        console.log(`\n${'='.repeat(80)}`);
        console.log(`IWF DATABASE IMPORT`);
        console.log('='.repeat(80));
        console.log(`Event ID: ${eventId}`);
        console.log(`Year: ${year}`);
        console.log(`Date: ${eventDate}`);
        if (options.force) console.log(`Mode: FORCE RE-IMPORT`);
        if (options.syncNames) console.log(`Mode: SYNC NAMES ONLY (updates changed athlete names without overwriting other scorecards)`);
        if (options.dryRun) console.log(`Mode: DRY RUN (no database changes)`);
        if (options.athleteName) console.log(`Target Athlete Filter: "${options.athleteName}"`);
        if (options.htmlFile) console.log(`Source: HTML File (${options.htmlFile})`);
        console.log('='.repeat(80));

        let scraperResult = null;
        if (options.rawHtml || options.htmlFile) {
            console.log(`\n📄 Parsing meet directly from HTML source...`);
            const htmlContent = options.rawHtml || fs.readFileSync(options.htmlFile, 'utf8');
            const scraper = require('./iwf-results-scraper');
            scraperResult = scraper.parseIwfEventHtml(htmlContent, eventId);
            if (!scraperResult.success) {
                throw new Error('Failed to parse meet results from HTML');
            }
            if (!eventId && scraperResult.event_id) {
                eventId = scraperResult.event_id;
                summary.eventId = eventId;
                summary.iwf_meet_id = String(eventId);
            }
            if (options.meetName) {
                scraperResult.meet_name = options.meetName;
            }
        }

        // Step 1: Check if meet already exists and has results
        const existingMeet = await meetManager.findExistingMeet(eventId);

        if (existingMeet && !options.force && !options.syncNames) {
            console.log(`\n✓ Meet already exists: ${existingMeet.meet || existingMeet.Meet} (ID: ${existingMeet.iwf_meet_id})`);

            const resultsCheck = await meetManager.checkMeetHasResults(existingMeet.db_meet_id || existingMeet.iwf_meet_id);
            if (resultsCheck.hasResults && options.date && options.url) {
                const { data, error } = await config.supabaseIWF.from('iwf_archive_coverage')
                    .select('has_results').eq('db_meet_id', existingMeet.db_meet_id).single();
                if (error) throw new Error(error.message);
                resultsCheck.hasResults = data.has_results;
            }

            if (resultsCheck.hasResults) {
                console.log(`✓ Meet already has ${resultsCheck.count} results`);
                summary.meet = existingMeet;
                summary.success = true;
                summary.executionTimeMs = Date.now() - startTime;

                if (options.dryRun) {
                    console.log(`⚠️ DRY RUN ADVISORY: Meet ${existingMeet.iwf_meet_id || eventId} already exists with ${resultsCheck.count} results. Live non-forced execution would SKIP scorecard scraping for this meet; downstream cross-federation athlete pairing will proceed. Pass --force to simulate scorecard updates and inserts.`);
                    summary.importStats = {
                        dryRun: true,
                        iwf_meet_id: String(existingMeet.iwf_meet_id || eventId),
                        wouldSkip: true,
                        skipReason: `Meet scorecards already exist in database (${resultsCheck.count} results). Live execution without --force skips scorecard scraping; downstream athlete linking proceeds.`,
                        existingResults: resultsCheck.count,
                        simulatedUpdates: 0,
                        simulatedInserts: 0,
                        simulatedLocked: 0
                    };
                } else {
                    console.log(`\n⏭️  Skipping import (use --force to re-import)`);
                    summary.importStats = {
                        iwf_meet_id: String(existingMeet.iwf_meet_id || eventId),
                        skipped: true,
                        existingResults: resultsCheck.count
                    };
                }

                console.log('__IWF_SUMMARY_JSON__:' + JSON.stringify(summary));
                return summary;
            }

            console.log(`⚠️  Meet exists but has no results - proceeding with import`);
        }

        // Step 2: Extract meet metadata from event discovery data
        console.log(`\n📋 Extracting meet metadata...`);
        let meetMetadata = meetManager.extractMeetMetadata(eventId, year);

        if (!meetMetadata) {
            if (existingMeet) {
                console.log(`✓ Using existing database metadata for meet: ${existingMeet.meet}`);
                meetMetadata = {
                    event_id: eventId,
                    Meet: existingMeet.meet,
                    Level: existingMeet.level || 'International',
                    Date: existingMeet.date || eventDate || null,
                    URL: options.url || config.getIwfMeetUrl(eventId, eventDate || existingMeet.date || year)
                };
            } else {
                const resolvedMeetName = options.meetName || null;
                const resolvedDate = eventDate || options.date || null;
                meetMetadata = {
                    event_id: eventId,
                    Meet: resolvedMeetName || `Event ${eventId}`,
                    Level: 'International',
                    Date: resolvedDate,
                    URL: options.url || config.getIwfMeetUrl(eventId, resolvedDate || year)
                };
            }
        } else if (options.url) {
            console.log(`✓ Overriding cached meet URL with user-provided URL: ${options.url}`);
            meetMetadata.URL = options.url;
        }

        if (options.date && options.url) meetMetadata.Date = options.date;

        // Determine target URL with priority:
        // 1. Explicit CLI --url option
        // 2. Canonical 4-tier chronological getIwfMeetUrl (avoids stale cached/DB URLs)
        // 3. Fallback to meetMetadata.URL
        const canonicalDate = eventDate || meetMetadata?.Date || existingMeet?.date || options.date || year;
        const targetScrapeUrl = options.url || config.getIwfMeetUrl(eventId, canonicalDate) || meetMetadata?.URL;
        if (!options.url && meetMetadata && targetScrapeUrl) {
            meetMetadata.URL = targetScrapeUrl;
        }

        // Step 3: Scrape event results (if not already parsed from HTML)
        const keepBrowserForSyncNames = options.syncNames && !options.reuseBrowser && !options.htmlFile && !options.rawHtml;
        if (!scraperResult) {
            console.log(`\n🌐 Scraping event results...`);
            scraperResult = await runScraper(eventId, year, eventDate || meetMetadata?.Date || options.date || null, null, targetScrapeUrl, options.reuseBrowser === true || keepBrowserForSyncNames);

            if (!scraperResult.success) {
                throw new Error('Failed to scrape event results');
            }
        }

        const mensResults = scraperResult.mens_weight_classes;
        const womensResults = scraperResult.womens_weight_classes;

        console.log(`\n✓ Scraping complete:`);
        console.log(`  Men's athletes: ${mensResults?.total_athletes || 0}`);
        console.log(`  Women's athletes: ${womensResults?.total_athletes || 0}`);
        console.log(`  Total athletes: ${(mensResults?.total_athletes || 0) + (womensResults?.total_athletes || 0)}`);

        // Synchronize authentic meet metadata from scraper/discovery if present
        if (scraperResult?.meet_metadata) {
            const sm = scraperResult.meet_metadata;
            if (!options.meetName && (!meetMetadata.Meet || meetMetadata.Meet === `Event ${eventId}`)) {
                meetMetadata.Meet = sm.meet_name || meetMetadata.Meet;
            }
            if (!options.date && !eventDate && (!meetMetadata.Date || !meetMetadata.Date.trim())) {
                meetMetadata.Date = sm.date || meetMetadata.Date;
            }
            if (!meetMetadata.location_city && sm.location_city) {
                meetMetadata.location_city = sm.location_city;
            }
            if (!meetMetadata.location_country && sm.location_country) {
                meetMetadata.location_country = sm.location_country;
            }
            if (!meetMetadata.location_text && sm.location_text) {
                meetMetadata.location_text = sm.location_text;
            }
            console.log(`✓ Synchronized authentic meet metadata: "${meetMetadata.Meet}" (${meetMetadata.Date || 'Date N/A'}), Location: ${meetMetadata.location_city || 'N/A'}, ${meetMetadata.location_country || 'N/A'}`);
        }

        // Name-sync-only mode: update only iwf_lifters.athlete_name and iwf_meet_results.lifter_name for changed names
        if (options.syncNames) {
            console.log(`\n🔄 NAME SYNC MODE${options.dryRun ? ' (DRY RUN - no database writes)' : ''} - Checking for athlete name changes...`);
            const meetTotalAthletes = (mensResults?.total_athletes || 0) + (womensResults?.total_athletes || 0);
            let existingDbScorecards = [];

            if (existingMeet?.db_meet_id) {
                const { data: dbRows, error: dbErr } = await config.supabaseIWF
                    .from('iwf_meet_results')
                    .select('db_result_id, db_lifter_id, lifter_name, weight_class, birth_year, country_code, manual_override, iwf_lifters(db_lifter_id, athlete_name, iwf_lifter_id, iwf_athlete_url)')
                    .eq('db_meet_id', existingMeet.db_meet_id);
                if (dbErr) {
                    throw new Error(`Failed to fetch existing meet scorecards: ${dbErr.message}`);
                }
                existingDbScorecards = dbRows || [];
            }

            const allMens = (mensResults?.weight_classes || []).flatMap(wc =>
                (wc.athletes || []).map(a => ({ ...a, gender: a.gender || 'M', weight_class: a.weight_class || wc.weight_class }))
            );
            const allWomens = (womensResults?.weight_classes || []).flatMap(wc =>
                (wc.athletes || []).map(a => ({ ...a, gender: a.gender || 'F', weight_class: a.weight_class || wc.weight_class }))
            );
            const allAthletes = [...allMens, ...allWomens];

            // Preload existing IWF <-> IWF athlete_aliases edges and iwf_lifters in target countries for cross-meet duplicate checks
            const alreadyLinkedPairs = new Set();
            let page = 0;
            while (true) {
                const { data: aliasRows, error: aliasErr } = await config.supabaseIWF
                    .from('athlete_aliases')
                    .select('iwf_db_lifter_id, iwf_db_lifter_id_2')
                    .not('iwf_db_lifter_id', 'is', null)
                    .not('iwf_db_lifter_id_2', 'is', null)
                    .range(page * 1000, (page + 1) * 1000 - 1);
                if (aliasErr || !aliasRows || aliasRows.length === 0) break;
                for (const a of aliasRows) {
                    const key = a.iwf_db_lifter_id < a.iwf_db_lifter_id_2
                        ? `${a.iwf_db_lifter_id}-${a.iwf_db_lifter_id_2}`
                        : `${a.iwf_db_lifter_id_2}-${a.iwf_db_lifter_id}`;
                    alreadyLinkedPairs.add(key);
                }
                if (aliasRows.length < 1000) break;
                page++;
            }

            // Preload existing admin_review_queue (category = 'iwf_duplicate') to skip REJECTED/APPROVED/PENDING pairs before bio scraping
            const existingIwfQueueMap = new Map();
            let qPage = 0;
            while (true) {
                const { data: qRows, error: qFetchErr } = await config.supabaseIWF
                    .from('admin_review_queue')
                    .select('id, status, primary_entity_id, candidate_entity_id, evidence')
                    .eq('category', 'iwf_duplicate')
                    .range(qPage * 1000, (qPage + 1) * 1000 - 1);
                if (qFetchErr || !qRows || qRows.length === 0) break;
                for (const qr of qRows) {
                    const info = { id: qr.id, status: qr.status };
                    if (qr.primary_entity_id && qr.candidate_entity_id) {
                        existingIwfQueueMap.set(`ent:${qr.primary_entity_id}->${qr.candidate_entity_id}`, info);
                    }
                    const otherDbId = qr.evidence?.other_db_lifter_id;
                    if (qr.primary_entity_id && otherDbId) {
                        const p1 = Number(qr.primary_entity_id);
                        const p2 = Number(otherDbId);
                        const sortedKey = p1 < p2 ? `${p1}-${p2}` : `${p2}-${p1}`;
                        existingIwfQueueMap.set(`db:${sortedKey}`, info);
                    }
                }
                if (qRows.length < 1000) break;
                qPage++;
            }

            const targetCountries = [...new Set([
                ...allAthletes.map(a => (a.nation || '').trim().toUpperCase()),
                ...existingDbScorecards.map(r => (r.country_code || '').trim().toUpperCase())
            ].filter(Boolean))];

            const iwfLiftersByCountryYear = new Map();
            for (let i = 0; i < targetCountries.length; i += 25) {
                const chunk = targetCountries.slice(i, i + 25);
                let lPage = 0;
                while (true) {
                    const { data: lRows, error: lErr } = await config.supabaseIWF
                        .from('iwf_lifters')
                        .select('db_lifter_id, athlete_name, birth_year, gender, country_code, iwf_lifter_id, iwf_athlete_url')
                        .in('country_code', chunk)
                        .not('birth_year', 'is', null)
                        .range(lPage * 1000, (lPage + 1) * 1000 - 1);
                    if (lErr || !lRows || lRows.length === 0) break;
                    for (const l of lRows) {
                        const key = `${(l.country_code || '').trim().toUpperCase()}_${l.birth_year}`;
                        if (!iwfLiftersByCountryYear.has(key)) iwfLiftersByCountryYear.set(key, []);
                        iwfLiftersByCountryYear.get(key).push(l);
                    }
                    if (lRows.length < 1000) break;
                    lPage++;
                }
            }

            // Also preload iwf_lifters with country_code IS NULL for the meet's birth years
            const targetBirthYears = [...new Set([
                ...allAthletes.map(a => a.birth_year),
                ...existingDbScorecards.map(r => r.birth_year)
            ].filter(Boolean))];
            if (targetBirthYears.length > 0) {
                let nPage = 0;
                while (true) {
                    const { data: nullCountryRows, error: ncErr } = await config.supabaseIWF
                        .from('iwf_lifters')
                        .select('db_lifter_id, athlete_name, birth_year, gender, country_code, iwf_lifter_id, iwf_athlete_url')
                        .is('country_code', null)
                        .in('birth_year', targetBirthYears)
                        .range(nPage * 1000, (nPage + 1) * 1000 - 1);
                    if (ncErr || !nullCountryRows || nullCountryRows.length === 0) break;
                    for (const l of nullCountryRows) {
                        const key = `NULL_${l.birth_year}`;
                        if (!iwfLiftersByCountryYear.has(key)) iwfLiftersByCountryYear.set(key, []);
                        iwfLiftersByCountryYear.get(key).push(l);
                    }
                    if (nullCountryRows.length < 1000) break;
                    nPage++;
                }
            }

            // Batch-prefetch all historical iwf_meet_results rows for lifters in this meet
            // (eliminates ~500 sequential per-athlete Supabase queries and allows instant in-memory skipping)
            const meetDbLifterIds = [...new Set(existingDbScorecards.map(r => r.db_lifter_id).filter(Boolean))];
            const historicalResultsByLifterId = new Map();
            let prefetchFailed = false;
            for (let i = 0; i < meetDbLifterIds.length; i += 200) {
                const chunk = meetDbLifterIds.slice(i, i + 200);
                let rPage = 0;
                while (true) {
                    const { data: histRows, error: histErr } = await config.supabaseIWF
                        .from('iwf_meet_results')
                        .select('db_result_id, db_lifter_id, lifter_name')
                        .in('db_lifter_id', chunk)
                        .range(rPage * 1000, (rPage + 1) * 1000 - 1);
                    if (histErr) {
                        prefetchFailed = true;
                        console.warn(`  ⚠️ Failed batch-prefetching historical results: ${histErr.message}`);
                        break;
                    }
                    if (!histRows || histRows.length === 0) break;
                    for (const hr of histRows) {
                        if (!historicalResultsByLifterId.has(hr.db_lifter_id)) {
                            historicalResultsByLifterId.set(hr.db_lifter_id, []);
                        }
                        historicalResultsByLifterId.get(hr.db_lifter_id).push(hr);
                    }
                    if (histRows.length < 1000) break;
                    rPage++;
                }
            }

            const updatedAthletes = [];
            const flaggedForReview = [];
            const alreadyInQueue = [];
            const previouslyResolved = [];
            const unmatchedAthletes = [];
            const lockedAthletes = [];
            let unmatchedCount = 0;
            let unchangedCount = 0;
            let lockedSkipped = 0;
            let failedUpdates = 0;
            let candidateCount = 0;
            let directNameUpdates = 0;
            let confirmedSameLinks = 0;
            let distinctMismatches = 0;

            for (const ath of allAthletes) {
                const match = findMatchingDbScorecard(ath, existingDbScorecards);
                if (!match) {
                    unmatchedCount++;
                    const uEntry = {
                        name: ath.name || ath.athlete_name || 'Unknown',
                        weight_class: ath.weight_class || 'N/A',
                        nation: ath.nation || 'N/A',
                        birth_year: ath.birth_year || null,
                        iwf_lifter_id: ath.iwf_lifter_id || null
                    };
                    unmatchedAthletes.push(uEntry);

                    // Check if a plausible candidate exists in this meet's DB scorecards and stage for review
                    const scTokens = tokenizeName(ath.name || ath.athlete_name);
                    const scNation = (ath.nation || '').trim().toUpperCase();
                    const meetCandidate = existingDbScorecards.find(r => {
                        if (scNation && r.country_code && r.country_code.trim().toUpperCase() !== scNation) return false;
                        if (ath.birth_year && r.birth_year && Number(ath.birth_year) === Number(r.birth_year)) {
                            const rTokens = tokenizeName(r.lifter_name);
                            return scTokens.some(t => rTokens.some(rt => isFuzzyTokenMatch(t, rt)));
                        }
                        return false;
                    });
                    if (meetCandidate && !options.dryRun && ath.iwf_lifter_id) {
                        const { data: exQ } = await config.supabaseIWF
                            .from('admin_review_queue')
                            .select('id, status')
                            .eq('category', 'iwf_duplicate')
                            .eq('primary_entity_id', meetCandidate.db_lifter_id)
                            .eq('candidate_entity_id', ath.iwf_lifter_id)
                            .limit(1);
                        if (!exQ || exQ.length === 0) {
                            await config.supabaseIWF.from('admin_review_queue').insert({
                                category: 'iwf_duplicate',
                                status: 'PENDING',
                                title: `Unmatched Meet Athlete Candidate: #${meetCandidate.db_lifter_id} ("${meetCandidate.lifter_name}") vs IWF ${ath.iwf_lifter_id} ("${ath.name}")`,
                                primary_entity_type: 'iwf_lifters',
                                primary_entity_id: meetCandidate.db_lifter_id,
                                candidate_entity_type: 'iwf_lifters',
                                candidate_entity_id: ath.iwf_lifter_id,
                                confidence_score: 65,
                                evidence: {
                                    federations: ['IWF', 'IWF'],
                                    reason: `Unmatched in meet ${eventId}; same country/birth_year candidate in meet scorecards`,
                                    scraped_iwf_id: ath.iwf_lifter_id,
                                    scraped_name: ath.name,
                                    scraped_athlete_url: ath.iwf_athlete_url || null,
                                    db_iwf_id: meetCandidate.iwf_lifters?.iwf_lifter_id || null,
                                    db_name: meetCandidate.lifter_name,
                                    db_athlete_url: meetCandidate.iwf_lifters?.iwf_athlete_url || null
                                }
                            });
                        }
                    }
                    continue;
                }
                // Note: manual_override locks lift attempts/totals, not verbatim athlete names.
                const scNormName = lifterManager.normalizeName ? lifterManager.normalizeName(ath.name || '') : (ath.name || '').trim();
                const dbLifterName = (match.iwf_lifters?.athlete_name || '').trim();
                const dbResultName = (match.lifter_name || '').trim();

                // Check for distinct IWF ID conflict (e.g. same athlete assigned two official IWF IDs across meets)
                if (ath.iwf_lifter_id && match.iwf_lifters?.iwf_lifter_id &&
                    String(ath.iwf_lifter_id) !== String(match.iwf_lifters.iwf_lifter_id)) {
                    let allowNameSyncAfterConflict = false;
                    try {
                        const conflictRes = await resolveIwfIdConflictViaBioPages(ath, match, scNormName, existingMeet, options, existingIwfQueueMap);
                        if (conflictRes.resolved) {
                            confirmedSameLinks++;
                            updatedAthletes.push({
                                db_lifter_id: match.db_lifter_id,
                                second_db_lifter_id: conflictRes.secondDbLifterId || null,
                                db_result_id: match.db_result_id,
                                weight_class: ath.weight_class,
                                old_name: dbLifterName,
                                new_name: conflictRes.newName,
                                resolution: conflictRes.action
                            });
                        } else if (conflictRes.action === 'REVIEW_STAGED') {
                            flaggedForReview.push({
                                name: scNormName,
                                db_lifter_id: match.db_lifter_id,
                                db_iwf_id: match.iwf_lifters?.iwf_lifter_id,
                                scraped_iwf_id: ath.iwf_lifter_id,
                                reason: conflictRes.reason
                            });
                        } else if (conflictRes.action === 'ALREADY_IN_QUEUE') {
                            alreadyInQueue.push({
                                name: scNormName,
                                db_lifter_id: match.db_lifter_id,
                                db_iwf_id: match.iwf_lifters?.iwf_lifter_id,
                                scraped_iwf_id: ath.iwf_lifter_id,
                                queue_id: conflictRes.existingQueueId || null,
                                source: 'direct_iwf_id_conflict',
                                reason: conflictRes.reason,
                                status: conflictRes.existingStatus
                            });
                        } else if (conflictRes.action === 'PREVIOUSLY_RESOLVED') {
                            previouslyResolved.push({
                                name: scNormName,
                                db_lifter_id: match.db_lifter_id,
                                db_iwf_id: match.iwf_lifters?.iwf_lifter_id,
                                scraped_iwf_id: ath.iwf_lifter_id,
                                queue_id: conflictRes.existingQueueId || null,
                                source: 'direct_iwf_id_conflict',
                                reason: conflictRes.reason,
                                status: conflictRes.existingStatus
                            });
                            if (conflictRes.existingStatus === 'APPROVED' || conflictRes.existingStatus === 'RESOLVED') {
                                allowNameSyncAfterConflict = true;
                            }
                        } else {
                            distinctMismatches++;
                        }
                    } catch (conflictErr) {
                        failedUpdates++;
                        summary.errors.push(`Conflict resolution IWF[${match.db_lifter_id}]: ${conflictErr.message}`);
                        console.error(`    ❌ Conflict resolution failed: ${conflictErr.message}`);
                    }
                    if (!allowNameSyncAfterConflict) continue;
                }

                const lifterNameDiffers = Boolean(scNormName && dbLifterName && scNormName !== dbLifterName);
                const currentResultDiffers = Boolean(scNormName && dbResultName && scNormName !== dbResultName);

                // Check all historical iwf_meet_results rows for this db_lifter_id from batch prefetch
                let mismatchedResultIds = [];
                if (match.db_lifter_id && scNormName && !prefetchFailed) {
                    const allLifterResults = historicalResultsByLifterId.get(match.db_lifter_id) || [];
                    mismatchedResultIds = allLifterResults
                        .filter(r => (r.lifter_name || '').trim() !== scNormName)
                        .map(r => r.db_result_id);
                } else if (match.db_lifter_id && scNormName) {
                    const { data: allLifterResults, error: histErr } = await config.supabaseIWF
                        .from('iwf_meet_results')
                        .select('db_result_id, lifter_name')
                        .eq('db_lifter_id', match.db_lifter_id);
                    if (histErr) {
                        console.warn(`    ⚠️ Failed checking historical results for IWF[${match.db_lifter_id}]: ${histErr.message}`);
                        if (currentResultDiffers && match.db_result_id) {
                            mismatchedResultIds = [match.db_result_id];
                        }
                    } else {
                        mismatchedResultIds = (allLifterResults || [])
                            .filter(r => (r.lifter_name || '').trim() !== scNormName)
                            .map(r => r.db_result_id);
                    }
                } else if (currentResultDiffers && match.db_result_id) {
                    mismatchedResultIds = [match.db_result_id];
                }

                if (!lifterNameDiffers && mismatchedResultIds.length === 0) {
                    unchangedCount++;
                    const crossRes = await checkCrossMeetIwfDuplicates(ath, match, scNormName, iwfLiftersByCountryYear, alreadyLinkedPairs, options, existingIwfQueueMap);
                    confirmedSameLinks += crossRes.links;
                    distinctMismatches += crossRes.mismatches;
                    flaggedForReview.push(...crossRes.reviews);
                    alreadyInQueue.push(...(crossRes.alreadyInQueue || []));
                    previouslyResolved.push(...(crossRes.previouslyResolved || []));
                    continue;
                }

                const actionTag = options.dryRun ? '(would update)' : '(pending update)';
                const idxLabel = ++candidateCount;
                console.log(`\n  [${idxLabel}] ${ath.weight_class || 'N/A'} — Scraped: "${ath.name}"`);
                if (lifterNameDiffers) {
                    console.log(`      Lifter profile (iwf_lifters #${match.db_lifter_id}):  "${dbLifterName}" -> "${scNormName}" ${actionTag}`);
                } else {
                    console.log(`      Lifter profile (iwf_lifters #${match.db_lifter_id}):  Already up to date`);
                }
                if (mismatchedResultIds.length > 0) {
                    console.log(`      Meet results (iwf_meet_results):       ${mismatchedResultIds.length} row(s) -> "${scNormName}" ${actionTag}`);
                } else {
                    console.log(`      Meet results (iwf_meet_results):       Already up to date`);
                }

                const oldDisplay = lifterNameDiffers ? dbLifterName : dbResultName;

                if (!options.dryRun) {
                    if (lifterNameDiffers && match.db_lifter_id) {
                        const { error: lifterErr } = await config.supabaseIWF
                            .from('iwf_lifters')
                            .update({ athlete_name: scNormName })
                            .eq('db_lifter_id', match.db_lifter_id);
                        if (lifterErr) {
                            failedUpdates++;
                            summary.errors.push(`iwf_lifters[${match.db_lifter_id}]: ${lifterErr.message}`);
                            console.error(`    ❌ Failed updating iwf_lifters[${match.db_lifter_id}]: ${lifterErr.message}`);
                            continue;
                        }
                        if (match.iwf_lifters) match.iwf_lifters.athlete_name = scNormName;
                    }
                    if (mismatchedResultIds.length > 0) {
                        const { error: resErr } = await config.supabaseIWF
                            .from('iwf_meet_results')
                            .update({ lifter_name: scNormName })
                            .in('db_result_id', mismatchedResultIds);
                        if (resErr) {
                            failedUpdates++;
                            summary.errors.push(`iwf_meet_results[${match.db_lifter_id}]: ${resErr.message}`);
                            console.error(`    ❌ Failed updating iwf_meet_results for IWF[${match.db_lifter_id}]: ${resErr.message}`);
                            continue;
                        }
                        const cachedRows = historicalResultsByLifterId.get(match.db_lifter_id);
                        if (cachedRows) {
                            const updatedSet = new Set(mismatchedResultIds);
                            for (const cr of cachedRows) {
                                if (updatedSet.has(cr.db_result_id)) cr.lifter_name = scNormName;
                            }
                        }
                    }
                    console.log(`      ✅ Updated in database`);
                }

                directNameUpdates++;
                updatedAthletes.push({
                    db_lifter_id: match.db_lifter_id,
                    iwf_lifter_id: match.iwf_lifter_id || ath.iwf_lifter_id || null,
                    db_result_id: match.db_result_id,
                    updated_result_rows: mismatchedResultIds.length,
                    weight_class: ath.weight_class,
                    old_name: oldDisplay,
                    new_name: scNormName
                });

                const crossRes = await checkCrossMeetIwfDuplicates(ath, match, scNormName, iwfLiftersByCountryYear, alreadyLinkedPairs, options, existingIwfQueueMap);
                confirmedSameLinks += crossRes.links;
                distinctMismatches += crossRes.mismatches;
                flaggedForReview.push(...crossRes.reviews);
                alreadyInQueue.push(...(crossRes.alreadyInQueue || []));
                previouslyResolved.push(...(crossRes.previouslyResolved || []));
            }

            const verb = options.dryRun ? 'would be ' : '';
            console.log(`\n${'='.repeat(80)}`);
            console.log(`${failedUpdates > 0 ? '⚠️' : '✓'} NAME SYNC SUMMARY${options.dryRun ? ' (DRY RUN)' : ''}`);
            console.log('='.repeat(80));
            console.log(`  Total scraped athletes:                ${meetTotalAthletes}`);
            console.log(`  Left alone (already up to date):       ${unchangedCount}`);
            console.log(`  Unmatched in meet database records:    ${unmatchedCount}`);
            console.log(`  Locked skipped (manual_override):      ${lockedSkipped}`);
            console.log(`  Direct name updates (${verb}applied):    ${directNameUpdates}`);
            console.log(`  IWF ID conflicts investigated:         ${confirmedSameLinks + flaggedForReview.length + alreadyInQueue.length + previouslyResolved.length + distinctMismatches}`);
            console.log(`    - Confirmed same-athlete links:      ${confirmedSameLinks}`);
            console.log(`    - Newly staged for review:           ${flaggedForReview.length}`);
            console.log(`    - Already in review queue (pending): ${alreadyInQueue.length}`);
            console.log(`    - Previously resolved (skipped):     ${previouslyResolved.length}`);
            console.log(`    - Determined distinct (mismatch):    ${distinctMismatches}`);
            console.log(`  Failed updates:                        ${failedUpdates}`);
            if (updatedAthletes.length > 0) {
                console.log(`\n  ✏️  Direct Name Updates (${updatedAthletes.length}):`);
                updatedAthletes.forEach((u, idx) => {
                    console.log(`     ${idx + 1}. "${u.old_name}" -> "${u.new_name}" (DB #${u.db_lifter_id}, IWF ${u.iwf_lifter_id || 'N/A'}, ${u.weight_class}, ${u.updated_result_rows} result row(s))`);
                });
            }
            if (flaggedForReview.length > 0) {
                console.log(`\n  📋 Newly Staged for Review (category = 'iwf_duplicate'):`);
                flaggedForReview.forEach((f, idx) => {
                    console.log(`     ${idx + 1}. "${f.name}" (DB #${f.db_lifter_id} / IWF ${f.db_iwf_id} vs IWF ${f.scraped_iwf_id}) — ${f.reason}`);
                });
            }
            if (alreadyInQueue.length > 0) {
                console.log(`\n  ℹ️  Already in Review Queue (pending):`);
                alreadyInQueue.forEach((f, idx) => {
                    const qTag = f.queue_id ? `Queue #${f.queue_id}, ` : '';
                    console.log(`     ${idx + 1}. "${f.name}" (DB #${f.db_lifter_id} / IWF ${f.db_iwf_id || 'N/A'} vs IWF ${f.scraped_iwf_id || 'N/A'}) [${qTag}${f.status}] — ${f.reason}`);
                });
            }
            if (previouslyResolved.length > 0) {
                console.log(`\n  📜 Previously Resolved in admin_review_queue (${previouslyResolved.length}):`);
                previouslyResolved.forEach((f, idx) => {
                    const qTag = f.queue_id ? `Queue #${f.queue_id}, ` : '';
                    const srcTag = f.source === 'direct_iwf_id_conflict' ? 'direct IWF ID conflict' : 'cross-meet candidate';
                    const otherTag = f.other_db_lifter_id ? ` vs DB #${f.other_db_lifter_id} ("${f.other_name || 'Unknown'}")` : ` vs IWF ${f.scraped_iwf_id || 'N/A'}`;
                    console.log(`     ${idx + 1}. "${f.name}" (DB #${f.db_lifter_id} / IWF ${f.db_iwf_id || 'N/A'}${otherTag}) [${qTag}${f.status}, ${srcTag}] — ${f.reason}`);
                });
            }
            if (unmatchedAthletes.length > 0) {
                console.log(`\n  ❓ Unmatched in Meet Database Records (${unmatchedAthletes.length}):`);
                unmatchedAthletes.forEach((u, idx) => {
                    console.log(`     ${idx + 1}. "${u.name}" (${u.weight_class}, ${u.nation}, born ${u.birth_year || 'N/A'}, IWF ${u.iwf_lifter_id || 'N/A'})`);
                });
            }
            if (lockedAthletes.length > 0) {
                console.log(`\n  🔒 Locked Skipped (manual_override = true, ${lockedAthletes.length}):`);
                lockedAthletes.forEach((l, idx) => {
                    console.log(`     ${idx + 1}. "${l.lifter_name}" (DB Result #${l.db_result_id}, Lifter #${l.db_lifter_id}, ${l.weight_class}, scraped "${l.scraped_name}")`);
                });
            }
            console.log('='.repeat(80));

            summary.meet = existingMeet || meetMetadata;
            summary.success = failedUpdates === 0;
            summary.importStats = {
                syncNames: true,
                dryRun: !!options.dryRun,
                iwf_meet_id: String(eventId),
                totalAthletes: meetTotalAthletes,
                unchangedCount,
                unmatchedCount,
                lockedSkipped,
                directNameUpdates,
                confirmedSameLinks,
                flaggedForReviewCount: flaggedForReview.length,
                alreadyInQueueCount: alreadyInQueue.length,
                previouslyResolvedCount: previouslyResolved.length,
                distinctMismatches,
                nameUpdatesCount: updatedAthletes.length,
                failedUpdates,
                updatedAthletes,
                flaggedForReview,
                alreadyInQueue,
                previouslyResolved,
                unmatchedAthletes,
                lockedAthletes
            };
            summary.executionTimeMs = Date.now() - startTime;
            console.log('__IWF_SUMMARY_JSON__:' + JSON.stringify(summary));
            return summary;
        }

        // Dry run mode: stop here (with in-memory --athlete-name filtering & scorecard breakdown)
        if (options.dryRun) {
            console.log(`\n📊 DRY RUN MODE - No database changes made`);
            const meetTotalAthletes = (mensResults?.total_athletes || 0) + (womensResults?.total_athletes || 0);

            // Fetch existing database results for this meet to evaluate simulated actions (UPDATE vs INSERT vs LOCKED_SKIP)
            let existingDbScorecards = [];
            if (existingMeet?.db_meet_id) {
                try {
                    const { data: dbRows, error: dbErr } = await config.supabaseIWF
                        .from('iwf_meet_results')
                        .select('db_result_id, db_lifter_id, lifter_name, weight_class, birth_year, country_code, manual_override, total, snatch_lift_1, snatch_lift_2, snatch_lift_3, cj_lift_1, cj_lift_2, cj_lift_3, best_snatch, best_cj, iwf_lifters(iwf_lifter_id)')
                        .eq('db_meet_id', existingMeet.db_meet_id);
                    if (!dbErr && dbRows) {
                        existingDbScorecards = dbRows;
                    }
                } catch (fetchErr) {
                    console.warn(`[Dry Run] Warning: Failed to fetch existing meet scorecards: ${fetchErr.message}`);
                }
            }

            const evaluateScorecardSimulation = (sc) => {
                const match = findMatchingDbScorecard(sc, existingDbScorecards);

                if (!match) {
                    return {
                        simulatedAction: 'INSERT',
                        existingResultId: null,
                        hasChanges: true,
                        diffFields: []
                    };
                }

                if (match.manual_override === true) {
                    return {
                        simulatedAction: 'LOCKED_SKIP',
                        existingResultId: match.db_result_id,
                        hasChanges: false,
                        diffFields: []
                    };
                }

                const diffFields = [];
                const checkDiff = (field, scVal, dbVal) => {
                    const s1 = scVal != null ? String(scVal).trim() : '';
                    const s2 = dbVal != null ? String(dbVal).trim() : '';
                    if (s1 !== s2) diffFields.push(field);
                };

                const scNormName = lifterManager.normalizeName ? lifterManager.normalizeName(sc.name || sc.athlete_name || '') : (sc.name || sc.athlete_name || '');
                const dbNormName = (match.lifter_name || '').trim();
                if (scNormName && dbNormName && scNormName.toLowerCase() !== dbNormName.toLowerCase()) {
                    diffFields.push('lifter_name');
                }

                checkDiff('snatch_1', sc.snatch_1, match.snatch_lift_1);
                checkDiff('snatch_2', sc.snatch_2, match.snatch_lift_2);
                checkDiff('snatch_3', sc.snatch_3, match.snatch_lift_3);
                checkDiff('best_snatch', sc.best_snatch, match.best_snatch);
                checkDiff('cj_1', sc.cj_1, match.cj_lift_1);
                checkDiff('cj_2', sc.cj_2, match.cj_lift_2);
                checkDiff('cj_3', sc.cj_3, match.cj_lift_3);
                checkDiff('best_cj', sc.best_cj, match.best_cj);
                checkDiff('total', sc.total, match.total);

                return {
                    simulatedAction: 'UPDATE',
                    existingResultId: match.db_result_id,
                    existingLifterName: dbNormName,
                    newLifterName: scNormName,
                    hasChanges: diffFields.length > 0,
                    diffFields: diffFields
                };
            };

            if (options.athleteName) {
                const allMens = (mensResults && mensResults.weight_classes)
                    ? mensResults.weight_classes.flatMap(wc => (wc.athletes || []).map(a => ({ ...a, gender: a.gender || 'M', weight_class: a.weight_class || wc.weight_class })))
                    : [];
                const allWomens = (womensResults && womensResults.weight_classes)
                    ? womensResults.weight_classes.flatMap(wc => (wc.athletes || []).map(a => ({ ...a, gender: a.gender || 'F', weight_class: a.weight_class || wc.weight_class })))
                    : [];
                const allAthletes = [...allMens, ...allWomens];

                const targetTokens = options.athleteName.trim().toLowerCase().split(/\s+/).filter(Boolean);
                const matchesAthlete = (a) => {
                    const rawName = (a.name || '').toLowerCase();
                    const normalized = (lifterManager.normalizeName ? lifterManager.normalizeName(a.name || '') : '').toLowerCase();
                    return targetTokens.every(tok => rawName.includes(tok)) ||
                        (normalized && targetTokens.every(tok => normalized.includes(tok)));
                };

                const matchedScorecards = allAthletes.filter(matchesAthlete);

                if (matchedScorecards.length > 0) {
                    console.log(`\n🎯 DRY RUN TARGETED ATHLETE MATCH ("${options.athleteName}"): ${matchedScorecards.length} scorecard(s) found in IWF Event ${eventId}`);

                    const formattedScorecards = matchedScorecards.map(ath => {
                        const sim = evaluateScorecardSimulation(ath);
                        return {
                            athlete_name: ath.name,
                            name: ath.name,
                            division: (ath.gender === 'F' || ath.gender === 'women' || ath.gender === 'W') ? "Women's Division" : "Men's Division",
                            weight_class: ath.weight_class,
                            nation: ath.nation,
                            birth_year: ath.birth_year,
                            body_weight_kg: ath.body_weight != null ? String(ath.body_weight) : null,
                            snatch_1: ath.snatch_1 != null ? String(ath.snatch_1) : null,
                            snatch_2: ath.snatch_2 != null ? String(ath.snatch_2) : null,
                            snatch_3: ath.snatch_3 != null ? String(ath.snatch_3) : null,
                            best_snatch: ath.best_snatch != null ? String(ath.best_snatch) : null,
                            cj_1: ath.cj_1 != null ? String(ath.cj_1) : null,
                            cj_2: ath.cj_2 != null ? String(ath.cj_2) : null,
                            cj_3: ath.cj_3 != null ? String(ath.cj_3) : null,
                            best_cj: ath.best_cj != null ? String(ath.best_cj) : null,
                            total: ath.total != null ? String(ath.total) : null,
                            rank: ath.rank != null ? String(ath.rank) : null,
                            simulatedAction: sim.simulatedAction,
                            existingResultId: sim.existingResultId,
                            hasChanges: sim.hasChanges,
                            diffFields: sim.diffFields
                        };
                    });

                    formattedScorecards.forEach((ath, idx) => {
                        console.log(`${'-'.repeat(80)}`);
                        console.log(`Scorecard #${idx + 1}: ${ath.name} (${ath.nation || 'N/A'}) | Born: ${ath.birth_year || 'N/A'} | Gender: ${ath.division}`);
                        console.log(`  IWF Meet ID:        ${eventId} (${meetMetadata?.Meet || `Event ${eventId}`})`);
                        console.log(`  Weight Class:       ${ath.weight_class || 'N/A'} | Body Weight: ${ath.body_weight_kg ?? 'N/A'} kg`);
                        console.log(`  Snatch 1-3:         ${ath.snatch_1 ?? '-'} / ${ath.snatch_2 ?? '-'} / ${ath.snatch_3 ?? '-'} | Best Snatch: ${ath.best_snatch ?? '-'}`);
                        console.log(`  C&J 1-3:            ${ath.cj_1 ?? '-'} / ${ath.cj_2 ?? '-'} / ${ath.cj_3 ?? '-'} | Best C&J:    ${ath.best_cj ?? '-'}`);
                        console.log(`  Total / Rank:       ${ath.total ?? '-'} kg (Rank: ${ath.rank ?? 'DNF'})`);
                        console.log(`  Simulation Action:  ${ath.simulatedAction} (Existing Result ID: ${ath.existingResultId || 'None - New Record'})`);
                        if (ath.diffFields && ath.diffFields.length > 0) {
                            console.log(`  Diff Fields:        ${ath.diffFields.join(', ')}`);
                        }
                    });
                    console.log(`${'-'.repeat(80)}`);

                    console.log('###TARGET_ATHLETE_JSON###');
                    console.log(JSON.stringify(formattedScorecards[0], null, 2));
                    console.log('###END_TARGET_ATHLETE_JSON###');

                    const simulatedUpdates = formattedScorecards.filter(s => s.simulatedAction === 'UPDATE').length;
                    const simulatedInserts = formattedScorecards.filter(s => s.simulatedAction === 'INSERT').length;
                    const simulatedLocked = formattedScorecards.filter(s => s.simulatedAction === 'LOCKED_SKIP').length;

                    summary.success = true;
                    summary.importStats = {
                        dryRun: true,
                        iwf_meet_id: String(eventId),
                        wouldSkip: false,
                        athleteName: options.athleteName,
                        athleteFilter: options.athleteName,
                        athleteFound: true,
                        totalAthletes: matchedScorecards.length,
                        simulatedUpdates: simulatedUpdates,
                        simulatedInserts: simulatedInserts,
                        simulatedLocked: simulatedLocked,
                        targetAthlete: formattedScorecards[0],
                        targetAthletes: formattedScorecards,
                        matchedScorecards: formattedScorecards,
                        meetTotalAthletes: meetTotalAthletes
                    };
                } else {
                    // Find close matches (sharing any token >= 3 chars)
                    const significantTokens = targetTokens.filter(t => t.length >= 3);
                    const closeMatches = allAthletes
                        .filter(a => {
                            const rawName = (a.name || '').toLowerCase();
                            return significantTokens.some(tok => rawName.includes(tok));
                        })
                        .slice(0, 10)
                        .map(a => ({
                            name: a.name,
                            nation: a.nation,
                            birth_year: a.birth_year,
                            gender: a.gender,
                            weight_class: a.weight_class
                        }));

                    console.log(`⚠️ Athlete "${options.athleteName}" not found in scraped results for Event ${eventId}.`);
                    console.log(`\n⚠️  DRY RUN TARGETED ATHLETE NOT FOUND: "${options.athleteName}" was not present in IWF Event ${eventId} (searched ${meetTotalAthletes} athletes).`);
                    if (closeMatches.length > 0) {
                        console.log(`  Close matches in Event ${eventId}:`);
                        closeMatches.forEach(cm => {
                            console.log(`    - ${cm.name} (${cm.nation || 'N/A'}, Born: ${cm.birth_year || 'N/A'}, Class: ${cm.weight_class || 'N/A'})`);
                        });
                    }

                    summary.success = true;
                    summary.importStats = {
                        dryRun: true,
                        iwf_meet_id: String(eventId),
                        wouldSkip: false,
                        athleteName: options.athleteName,
                        athleteFilter: options.athleteName,
                        athleteFound: false,
                        totalAthletes: 0,
                        simulatedUpdates: 0,
                        simulatedInserts: 0,
                        simulatedLocked: 0,
                        targetAthlete: null,
                        matchedScorecards: [],
                        closeMatches: closeMatches,
                        meetTotalAthletes: meetTotalAthletes
                    };
                }
            } else {
                const allMens = (mensResults && mensResults.weight_classes)
                    ? mensResults.weight_classes.flatMap(wc => (wc.athletes || []).map(a => ({ ...a, gender: a.gender || 'M', weight_class: a.weight_class || wc.weight_class })))
                    : [];
                const allWomens = (womensResults && womensResults.weight_classes)
                    ? womensResults.weight_classes.flatMap(wc => (wc.athletes || []).map(a => ({ ...a, gender: a.gender || 'F', weight_class: a.weight_class || wc.weight_class })))
                    : [];
                const allAthletes = [...allMens, ...allWomens];

                const evaluatedAthletes = allAthletes.map(ath => ({
                    athlete: ath,
                    simulation: evaluateScorecardSimulation(ath)
                }));

                const insertEntries = evaluatedAthletes.filter(e => e.simulation.simulatedAction === 'INSERT');
                const lockedEntries = evaluatedAthletes.filter(e => e.simulation.simulatedAction === 'LOCKED_SKIP');
                const totalUpdates = evaluatedAthletes.filter(e => e.simulation.simulatedAction === 'UPDATE').length;
                const totalInserts = insertEntries.length;
                const totalLocked = lockedEntries.length;

                console.log(`\n📊 Dry-Run Meet Simulation Breakdown (${meetTotalAthletes} total athletes):`);
                console.log(`   Updates: ${totalUpdates}`);
                console.log(`   Inserts: ${totalInserts}`);
                console.log(`   Locked (manual override): ${totalLocked}`);

                // Granular investigation reporting for simulated inserts
                if (insertEntries.length > 0) {
                    console.log(`\n${'='.repeat(80)}`);
                    console.log(`📥 SIMULATED INSERTS (${insertEntries.length} Unmatched Scorecards):`);
                    console.log(`${'='.repeat(80)}`);

                    insertEntries.forEach((entry, idx) => {
                        const a = entry.athlete;
                        console.log(`\n[Insert #${idx + 1}] ${a.name} (${a.nation || 'N/A'})`);
                        console.log(`   Category:    ${a.weight_class || 'N/A'} | Division: ${a.gender === 'F' ? "Women's" : "Men's"} | Born: ${a.birth_year || 'N/A'}`);
                        console.log(`   Bodyweight:  ${a.body_weight != null ? a.body_weight + ' kg' : 'N/A'} | Rank: ${a.rank ?? 'DNF'}`);
                        console.log(`   Snatch 1-3:  ${a.snatch_1 ?? '-'} / ${a.snatch_2 ?? '-'} / ${a.snatch_3 ?? '-'} | Best: ${a.best_snatch ?? '-'}`);
                        console.log(`   C&J 1-3:     ${a.cj_1 ?? '-'} / ${a.cj_2 ?? '-'} / ${a.cj_3 ?? '-'} | Best: ${a.best_cj ?? '-'}`);
                        console.log(`   Total:       ${a.total ?? '-'} kg`);

                        // Cohort inspection: Find existing database scorecards in this exact weight class
                        const normWc = (a.weight_class || '').replace(/\s+/g, ' ').trim().toLowerCase();
                        const sameClassDb = existingDbScorecards.filter(r => {
                            const rNormWc = (r.weight_class || '').replace(/\s+/g, ' ').trim().toLowerCase();
                            return normWc && rNormWc && normWc === rNormWc;
                        });

                        if (sameClassDb.length > 0) {
                            console.log(`   🔍 Existing Database Scorecards in Class (${a.weight_class}):`);
                            sameClassDb.forEach(r => {
                                console.log(`      - DB Result ID ${r.db_result_id}: "${r.lifter_name}" | Total: ${r.total ?? '-'} kg | Snatch: ${r.best_snatch ?? '-'} | C&J: ${r.best_cj ?? '-'}`);
                            });
                        } else {
                            console.log(`   ℹ️ No existing scorecards found in database for class: ${a.weight_class}`);
                        }
                    });
                    console.log(`\n${'='.repeat(80)}`);
                }

                if (lockedEntries.length > 0) {
                    console.log(`\n🔒 LOCKED SCORECARDS (${lockedEntries.length} Manual Overrides Preserved):`);
                    lockedEntries.forEach(entry => {
                        console.log(`   - ${entry.athlete.name} (${entry.athlete.weight_class}): Preserved DB Result ID ${entry.simulation.existingResultId}`);
                    });
                }

                const nameChangeEntries = evaluatedAthletes.filter(
                    e => e.simulation.simulatedAction === 'UPDATE' && e.simulation.diffFields.includes('lifter_name')
                );
                if (nameChangeEntries.length > 0) {
                    console.log(`\n🔄 ATHLETE NAME CHANGES DETECTED (${nameChangeEntries.length}):`);
                    nameChangeEntries.forEach(entry => {
                        console.log(`   - DB Result ID ${entry.simulation.existingResultId} (${entry.athlete.weight_class}): "${entry.simulation.existingLifterName}" -> "${entry.simulation.newLifterName}"`);
                    });
                }

                summary.success = true;
                summary.importStats = {
                    dryRun: true,
                    iwf_meet_id: String(eventId),
                    wouldSkip: false,
                    totalAthletes: meetTotalAthletes,
                    simulatedUpdates: totalUpdates,
                    simulatedInserts: totalInserts,
                    simulatedLocked: totalLocked,
                    simulatedInsertsDetails: insertEntries.map(e => ({
                        athlete_name: e.athlete.name,
                        weight_class: e.athlete.weight_class,
                        gender: e.athlete.gender,
                        birth_year: e.athlete.birth_year,
                        nation: e.athlete.nation,
                        total: e.athlete.total,
                        rank: e.athlete.rank
                    })),
                    menCount: mensResults?.total_athletes || 0,
                    womenCount: womensResults?.total_athletes || 0
                };
            }

            summary.executionTimeMs = Date.now() - startTime;
            console.log('__IWF_SUMMARY_JSON__:' + JSON.stringify(summary));
            return summary;
        }

        if (options.date && options.url && !require('./lib/iwf-results-fingerprint').hasLifts(scraperResult)) {
            throw new Error('No recorded lifts at the requested event source');
        }
        // Step 4: Upsert meet record
        console.log(`\n📝 Upserting meet record...`);
        const meet = await meetManager.upsertIWFMeet(meetMetadata);
        summary.meet = meet;
        summary.iwf_meet_id = String(meet.iwf_meet_id || eventId);

        // Step 5: Upsert location record (if we have location data)
        if (meetMetadata.location_city || meetMetadata.location_country) {
            console.log(`\n📍 Upserting meet location...`);
            const locationData = meetManager.parseLocationData(meetMetadata);
            await meetManager.upsertIWFMeetLocation(meet.iwf_meet_id, locationData);
        }

        // Step 6: Import results with YTD calculations
        console.log(`\n💾 Importing competition results...`);
        const importStats = await resultsImporter.importMeetResults(
            mensResults,
            womensResults,
            meet.db_meet_id,
            {
                Meet: meet.Meet,
                Date: meet.Date,
                Level: meet.Level,
                iwf_meet_id: meet.iwf_meet_id  // Pass IWF event ID for correct foreign key
            },
            {
                batchSize: options.batchSize || 100,
                delayMs: options.delayMs || 200,
                limit: options.limit || null,
                athleteName: options.athleteName || null
            }
        );

        importStats.iwf_meet_id = String(meet.iwf_meet_id || eventId);
        summary.importStats = importStats;
        summary.success = true;

        // Populate affected lifters for YTD backfill
        if (importStats.affectedLifterIds && importStats.affectedLifterIds.length > 0) {
            const meetYear = new Date(meet.Date).getFullYear();
            summary.affectedLifters = importStats.affectedLifterIds.map(id => ({
                db_lifter_id: id,
                year: meetYear
            }));
        }

        // Step 6b: Automated Post-Import Anomaly Audit
        if (!options.dryRun && meet.db_meet_id) {
            await auditMeetDuplicates(meet.db_meet_id, meet.Meet, meet.iwf_meet_id || eventId);
        }

        // Step 6c: Refresh static meet shard
        if (!options.dryRun && (meet.iwf_meet_id || eventId)) {
            await triggerMeetShardRefresh('iwf', meet.iwf_meet_id || eventId, { supabase: config.supabaseIWF });
        }

        const baseline = require('./lib/iwf-results-fingerprint').snapshot(
            scraperResult, importStats.total, options, meet, targetScrapeUrl);
        summary.snapshotRecorded = false;
        if (baseline) {
            // Compare the complete published page with the scraper's saved tab data.
            // A missing or stale tab must never become a revision baseline.
            let publishedHash;
            try {
                const html = await require('./iwf-results-discovery').fetchPage(targetScrapeUrl);
                publishedHash = require('./lib/iwf-publications').detail(html).hash;
            } catch (err) {
                console.warn('Source comparison unavailable: ' + err.message);
            }
            if (publishedHash === baseline.results_hash) {
                const { error } = await config.supabaseIWF.from('iwf_result_source_snapshots').insert(baseline);
                if (error) throw new Error('Results imported but source snapshot failed: ' + error.message);
                summary.snapshotRecorded = true;
            }
        }

        // Step 7: Print summary
        console.log(`\n${'='.repeat(80)}`);
        console.log(`IMPORT SUMMARY`);
        console.log('='.repeat(80));
        console.log(`Event: ${eventId} - ${meet.Meet}`);
        console.log(`IWF Meet ID: ${meet.iwf_meet_id || eventId}`);
        console.log(`Meet ID: ${meet.db_meet_id}`);
        console.log(`\nResults:`);
        console.log(`  Total athletes: ${importStats.total.totalAthletes}`);
        console.log(`  Successfully imported: ${importStats.total.successful}`);
        console.log(`  Duplicates skipped: ${importStats.total.duplicates}`);
        console.log(`  Errors: ${importStats.total.errors}`);
        console.log(`\nLifters:`);
        console.log(`  New lifters created: ${importStats.total.newLifters}`);
        console.log(`  Existing lifters: ${importStats.total.existingLifters}`);

        if (importStats.total.errors > 0) {
            console.log(`\n⚠️  Errors occurred during import:`);
            const errorSample = [
                ...(importStats.mens?.errorDetails || []),
                ...(importStats.womens?.errorDetails || [])
            ].slice(0, 5);

            errorSample.forEach(err => {
                console.log(`  - ${err.athlete} (${err.weightClass}): ${err.error}`);
            });

            if (importStats.total.errors > 5) {
                console.log(`  ... and ${importStats.total.errors - 5} more errors`);
            }
        }

        summary.executionTimeMs = Date.now() - startTime;
        console.log(`\nExecution time: ${(summary.executionTimeMs / 1000).toFixed(2)} seconds`);
        console.log('='.repeat(80));
        console.log('__IWF_SUMMARY_JSON__:' + JSON.stringify(summary));

        return summary;

    } catch (error) {
        console.error(`\n❌ Import failed: ${error.message}`);
        console.error(error.stack);

        summary.success = false;
        summary.errors.push(error.message);
        summary.executionTimeMs = Date.now() - startTime;

        return summary;
    } finally {
        if (options.syncNames && !options.reuseBrowser && !options.htmlFile && !options.rawHtml) {
            await require('./iwf-results-scraper').closeBrowser().catch(() => {});
        }
        if (lockAcquired) {
            LockManager.releaseLock();
        }
    }
}

/**
 * Automatically audits a meet for athletes competing in multiple weight classes
 * and stages detected anomalies into public.admin_review_queue.
 *
 * @param {number} dbMeetId - Database meet ID
 * @param {string} meetName - Competition name
 * @param {string|number} iwfMeetId - IWF official event ID
 * @returns {Promise<Object>} - Audit results summary
 */
async function auditMeetDuplicates(dbMeetId, meetName, iwfMeetId) {
    if (!dbMeetId) return { audited: false, anomaliesCount: 0 };
    try {
        console.log(`\n🔍 [AUTO-AUDIT] Checking Meet ${dbMeetId} for multi-class scorecards...`);

        const { data: results, error: fetchErr } = await config.supabaseIWF
            .from('iwf_meet_results')
            .select('db_result_id, db_lifter_id, lifter_name, weight_class, birth_year')
            .eq('db_meet_id', dbMeetId);

        if (fetchErr) {
            console.error(`⚠️ [AUTO-AUDIT] Query failed for meet ${dbMeetId}: ${fetchErr.message}`);
            return { audited: false, error: fetchErr.message };
        }

        if (!results || results.length === 0) {
            console.log(`✓ [AUTO-AUDIT] No scorecards found for Meet ${dbMeetId}.`);
            return { audited: true, anomaliesCount: 0 };
        }

        // Group scorecards by athlete
        const lifterGroups = new Map();
        for (const r of results) {
            const key = r.db_lifter_id ? `id_${r.db_lifter_id}` : `name_${(r.lifter_name || '').trim().toLowerCase()}`;
            if (!lifterGroups.has(key)) {
                lifterGroups.set(key, {
                    db_lifter_id: r.db_lifter_id,
                    lifter_name: r.lifter_name,
                    birth_year: r.birth_year,
                    weight_classes: new Set(),
                    scorecard_ids: []
                });
            }
            const group = lifterGroups.get(key);
            if (r.weight_class) group.weight_classes.add(r.weight_class);
            group.scorecard_ids.push(r.db_result_id);
        }

        const anomalies = Array.from(lifterGroups.values()).filter(g => g.weight_classes.size > 1);

        if (anomalies.length === 0) {
            console.log(`✓ [AUTO-AUDIT] Clean: 0 multi-class duplicates found in Meet ${dbMeetId}.`);
            return { audited: true, anomaliesCount: 0 };
        }

        console.log(`⚠️ [AUTO-AUDIT] Detected ${anomalies.length} athlete(s) with multi-class scorecards in Meet ${dbMeetId}:`);

        for (const anom of anomalies) {
            const weightClasses = Array.from(anom.weight_classes);
            console.log(`   - ${anom.lifter_name} (Lifter ID: ${anom.db_lifter_id || 'N/A'}): ${weightClasses.join(', ')}`);

            const reviewRecord = {
                category: 'iwf_duplicate',
                status: 'PENDING',
                title: `IWF Same-Meet Duplicate: ${anom.lifter_name} (${meetName || `Meet ${dbMeetId}`})`,
                primary_entity_type: 'iwf_meet_results',
                primary_entity_id: anom.db_lifter_id || 0,
                candidate_entity_type: 'iwf_lifters',
                candidate_entity_id: anom.db_lifter_id || 0,
                confidence_score: 90,
                evidence: {
                    db_meet_id: String(dbMeetId),
                    iwf_meet_id: String(iwfMeetId || ''),
                    meet_name: meetName,
                    athlete_name: anom.lifter_name,
                    birth_year: anom.birth_year,
                    weight_classes: weightClasses,
                    scorecard_ids: anom.scorecard_ids,
                    note: 'Athlete recorded under multiple weight classes at the exact same international championship.'
                }
            };

            const { error: insertErr } = await config.supabaseIWF
                .from('admin_review_queue')
                .insert([reviewRecord]);

            if (insertErr) {
                if (insertErr.code === '23505' || insertErr.message?.includes('uq_admin_review_iwf_duplicate_pending')) {
                    console.log(`   ℹ️ [AUTO-AUDIT] Review ticket already pending for ${anom.lifter_name} (Meet ${dbMeetId}).`);
                } else {
                    console.error(`   ❌ [AUTO-AUDIT] Failed staging review item for ${anom.lifter_name}: ${insertErr.message}`);
                }
            } else {
                console.log(`   ✅ [AUTO-AUDIT] Successfully staged review ticket for ${anom.lifter_name}.`);
            }
        }

        return { audited: true, anomaliesCount: anomalies.length };
    } catch (err) {
        console.error(`⚠️ [AUTO-AUDIT] Unexpected error during meet audit: ${err.message}`);
        return { audited: false, error: err.message };
    }
}

/**
 * Batch import multiple events from events file
 *
 * @param {string} eventsFilePath - Path to events JSON file
 * @param {Object} options - Import options
 * @returns {Promise<Object>} - Batch import summary
 */
async function runBatchEvents(events, options = {}) {
    const batchSummary = {
        totalEvents: events.length,
        successful: 0,
        failed: 0,
        skipped: 0,
        results: []
    };

    if (events.length === 0) {
        console.log('No events to process.');
        return batchSummary;
    }

    const scraper = require('./iwf-results-scraper');
    const useSharedBrowser = !options.htmlFile && !options.rawHtml;
    let lockAcquired = false;
    let browserInitialized = false;

    try {
        LockManager.acquireLock();
        lockAcquired = true;

        if (useSharedBrowser) {
            console.log(`\n🌐 Initializing shared Puppeteer browser session for ${events.length} event(s)...`);
            await scraper.initBrowser();
            browserInitialized = true;
        }

        for (let i = 0; i < events.length; i++) {
            const event = events[i];

            console.log(`\n\n${'─'.repeat(80)}`);
            console.log(`Event ${i + 1}/${events.length}: ${event.event_name || event.event_id}`);
            console.log('─'.repeat(80));

            try {
                const result = await importEventToDatabase(
                    event.event_id,
                    event.year || new Date(event.date).getFullYear(),
                    event.date,
                    { ...options, reuseBrowser: useSharedBrowser }
                );

                batchSummary.results.push(result);

                if (result.success) {
                    if (result.importStats?.skipped) {
                        batchSummary.skipped++;
                    } else {
                        batchSummary.successful++;
                    }
                } else {
                    batchSummary.failed++;
                }

                // Delay between events to avoid overwhelming database
                if (i < events.length - 1) {
                    await new Promise(resolve => setTimeout(resolve, 2000));
                }

            } catch (error) {
                console.error(`❌ Failed to import event ${event.event_id}: ${error.message}`);
                batchSummary.failed++;
                batchSummary.results.push({
                    eventId: event.event_id,
                    success: false,
                    errors: [error.message]
                });
            }
        }

        // Print batch summary
        console.log(`\n\n${'='.repeat(80)}`);
        console.log(`BATCH IMPORT SUMMARY`);
        console.log('='.repeat(80));
        console.log(`Total events: ${batchSummary.totalEvents}`);
        console.log(`Successful: ${batchSummary.successful}`);
        console.log(`Skipped: ${batchSummary.skipped}`);
        console.log(`Failed: ${batchSummary.failed}`);
        if (options.syncNames && batchSummary.results.length > 1) {
            const syncResults = batchSummary.results.filter(r => r?.importStats?.syncNames);
            const sumField = (f) => syncResults.reduce((acc, r) => acc + (r.importStats[f] || 0), 0);
            const allDirectUpdates = syncResults.flatMap(r => (r.importStats.updatedAthletes || []).map(x => ({ ...x, meetId: r.importStats.iwf_meet_id || r.iwf_meet_id || r.eventId })));
            const allNewlyStaged = syncResults.flatMap(r => (r.importStats.flaggedForReview || []).map(x => ({ ...x, meetId: r.iwf_meet_id || r.eventId })));
            const allUnmatched = syncResults.flatMap(r => (r.importStats.unmatchedAthletes || []).map(x => ({ ...x, meetId: r.iwf_meet_id || r.eventId })));
            const allLocked = syncResults.flatMap(r => (r.importStats.lockedAthletes || []).map(x => ({ ...x, meetId: r.iwf_meet_id || r.eventId })));

            console.log(`\nBATCH NAME SYNC SUMMARY (${syncResults.length} meet(s)):`);
            console.log(`  Total scraped athletes:                ${sumField('totalAthletes')}`);
            console.log(`  Left alone (already up to date):       ${sumField('unchangedCount')}`);
            console.log(`  Unmatched in meet database records:    ${sumField('unmatchedCount')}`);
            console.log(`  Locked skipped (manual_override):      ${sumField('lockedSkipped')}`);
            console.log(`  Direct name updates:                   ${sumField('directNameUpdates')}`);
            console.log(`  Confirmed same-athlete links:          ${sumField('confirmedSameLinks')}`);
            console.log(`  Newly staged for review:               ${sumField('flaggedForReviewCount')}`);
            console.log(`  Already in review queue (pending):     ${sumField('alreadyInQueueCount')}`);
            console.log(`  Previously resolved (skipped):         ${sumField('previouslyResolvedCount')}`);
            console.log(`  Determined distinct (mismatch):        ${sumField('distinctMismatches')}`);
            console.log(`  Failed updates:                        ${sumField('failedUpdates')}`);

            if (allDirectUpdates.length > 0) {
                console.log(`\n  ✏️  All Direct Name Updates (${allDirectUpdates.length}):`);
                allDirectUpdates.forEach((u, idx) => {
                    console.log(`     ${idx + 1}. [Meet ${u.meetId}] "${u.old_name}" -> "${u.new_name}" (DB #${u.db_lifter_id}, IWF ${u.iwf_lifter_id || 'N/A'}, ${u.weight_class}, ${u.updated_result_rows} result row(s))`);
                });
            }
            if (allNewlyStaged.length > 0) {
                console.log(`\n  📋 All Newly Staged for Review (${allNewlyStaged.length}):`);
                allNewlyStaged.forEach((f, idx) => {
                    console.log(`     ${idx + 1}. [Meet ${f.meetId}] "${f.name}" (DB #${f.db_lifter_id} / IWF ${f.db_iwf_id} vs IWF ${f.scraped_iwf_id}) — ${f.reason}`);
                });
            }
            if (allUnmatched.length > 0) {
                console.log(`\n  ❓ All Unmatched Athletes (${allUnmatched.length}):`);
                allUnmatched.forEach((u, idx) => {
                    console.log(`     ${idx + 1}. [Meet ${u.meetId}] "${u.name}" (${u.weight_class}, ${u.nation}, born ${u.birth_year || 'N/A'}, IWF ${u.iwf_lifter_id || 'N/A'})`);
                });
            }
            if (allLocked.length > 0) {
                console.log(`\n  🔒 All Locked Skipped (${allLocked.length}):`);
                allLocked.forEach((l, idx) => {
                    console.log(`     ${idx + 1}. [Meet ${l.meetId}] "${l.lifter_name}" (DB Result #${l.db_result_id}, Lifter #${l.db_lifter_id}, ${l.weight_class})`);
                });
            }
        }
        console.log('='.repeat(80));

        return batchSummary;
    } finally {
        if (browserInitialized) {
            await scraper.closeBrowser().catch(() => {});
        }
        if (lockAcquired) {
            LockManager.releaseLock();
        }
    }
}

async function batchImportEvents(eventsFilePath, options = {}) {
    console.log(`\n${'='.repeat(80)}`);
    console.log(`BATCH IMPORT FROM FILE`);
    console.log('='.repeat(80));
    console.log(`File: ${eventsFilePath}`);
    console.log('='.repeat(80));

    if (!fs.existsSync(eventsFilePath)) {
        throw new Error(`Events file not found: ${eventsFilePath}`);
    }

    const events = JSON.parse(fs.readFileSync(eventsFilePath, 'utf8'));
    console.log(`Loaded ${events.length} events`);

    return await runBatchEvents(events, options);
}

/**
 * Batch import all IWF meets in database for a given calendar year
 * using a single shared Puppeteer browser session.
 *
 * @param {number} year - Calendar year (e.g., 2026)
 * @param {Object} options - Import options
 * @returns {Promise<Object>} - Batch import summary
 */
async function batchImportYear(year, options = {}) {
    console.log(`\n${'='.repeat(80)}`);
    console.log(`BATCH IMPORT FOR CALENDAR YEAR ${year}`);
    console.log('='.repeat(80));

    const { data: yearMeets, error: yearErr } = await config.supabaseIWF
        .from('iwf_meets')
        .select('iwf_meet_id, meet, date')
        .ilike('date', `%${year}%`)
        .order('db_meet_id', { ascending: true });

    if (yearErr) {
        throw new Error(`Failed to query iwf_meets for year ${year}: ${yearErr.message}`);
    }

    const events = (yearMeets || [])
        .filter(m => m.iwf_meet_id)
        .map(m => ({
            event_id: m.iwf_meet_id,
            event_name: m.meet,
            year: year,
            date: m.date
        }));

    console.log(`Found ${events.length} IWF meet(s) in database for ${year}`);
    return await runBatchEvents(events, options);
}

/**
 * Batch import a specific list of IWF event IDs (e.g. --event-ids 676,700)
 * using a single shared Puppeteer browser session.
 *
 * @param {Array<string>} eventIds - Ordered list of IWF event IDs
 * @param {Object} options - Import options
 * @returns {Promise<Object>} - Batch import summary
 */
async function batchImportEventIds(eventIds, options = {}) {
    console.log(`\n${'='.repeat(80)}`);
    console.log(`BATCH IMPORT FOR EVENT IDS: ${eventIds.join(', ')}`);
    console.log('='.repeat(80));

    const { data: dbMeets, error: dbErr } = await config.supabaseIWF
        .from('iwf_meets')
        .select('iwf_meet_id, meet, date')
        .in('iwf_meet_id', eventIds.map(String));

    if (dbErr) {
        throw new Error(`Failed to query iwf_meets for event IDs: ${dbErr.message}`);
    }

    const meetById = new Map((dbMeets || []).map(m => [String(m.iwf_meet_id), m]));
    const events = eventIds.map(id => {
        const m = meetById.get(String(id));
        let parsedYear = options.year || null;
        if (!parsedYear && m?.date) {
            const ym = String(m.date).match(/\b(19\d{2}|20\d{2})\b/);
            if (ym) parsedYear = parseInt(ym[1], 10);
        }
        return {
            event_id: String(id),
            event_name: m?.meet || `Event ${id}`,
            year: parsedYear || new Date().getFullYear(),
            date: m?.date || options.date || null
        };
    });

    return await runBatchEvents(events, options);
}

// ============================================================================
// CLI INTERFACE
// ============================================================================

/**
 * Parse command-line arguments
 */
function parseArgs() {
    const args = process.argv.slice(2);
    const options = {
        eventId: null,
        eventIds: null,
        year: null,
        date: null,
        eventsFile: null,
        athleteName: null,
        force: false,
        syncNames: false,
        dryRun: false,
        batchSize: 100,
        delayMs: 200
    };

    for (let i = 0; i < args.length; i++) {
        switch (args[i]) {
            case '--event-id':
                options.eventId = args[++i];
                break;
            case '--event-ids':
                options.eventIds = args[++i].split(',').map(s => s.trim()).filter(Boolean);
                break;
            case '--html-file':
                options.htmlFile = args[++i];
                break;
            case '--meet-name':
                options.meetName = args[++i];
                break;
            case '--year':
                options.year = parseInt(args[++i]);
                break;
            case '--date':
                options.date = args[++i];
                break;
            case '--events-file':
                options.eventsFile = args[++i];
                break;
            case '--athlete-name':
                options.athleteName = args[++i];
                break;
            case '--url':
                options.url = args[++i];
                break;
            case '--force':
                options.force = true;
                break;
            case '--sync-names':
                options.syncNames = true;
                break;
            case '--dry-run':
                options.dryRun = true;
                break;
            case '--batch-size':
                options.batchSize = parseInt(args[++i]);
                break;
            case '--delay':
                options.delayMs = parseInt(args[++i]);
                break;
            case '--help':
                printHelp();
                process.exit(0);
            default:
                console.error(`Unknown argument: ${args[i]}`);
                printHelp();
                process.exit(1);
        }
    }

    return options;
}

/**
 * Print CLI help message
 */
function printHelp() {
    console.log(`
IWF Database Importer - Import International Weightlifting Federation Results

USAGE:
  node iwf-database-importer.js [OPTIONS]

OPTIONS:
  --event-id <id>       IWF event ID to import
  --url <url>           Full IWF event URL (bypasses endpoint calculation)
  --html-file <path>    Path to saved IWF meet HTML file (bypasses browser scraping)
  --meet-name <name>    Custom meet name override
  --year <year>         Event year (for endpoint selection)
  --date <date>         Event date (YYYY-MM-DD format)
  --events-file <path>  Path to events JSON file for batch import
  --athlete-name <name> Filter import to a specific athlete name
  --force               Force re-import even if event already exists
  --dry-run             Scrape/parse data but don't import to database
  --batch-size <n>      Results batch size (default: 100)
  --delay <ms>          Delay between batches in ms (default: 200)
  --help                Show this help message

EXAMPLES:
  # Single event import from HTML file
  node iwf-database-importer.js --html-file meet.html --event-id 154

  # Single event import (MODERN endpoint)
  node iwf-database-importer.js --event-id 661 --year 2025 --date "2025-06-01"

  # Single event import (HISTORICAL endpoint)
  node iwf-database-importer.js --event-id 438 --year 2009

  # Force re-import existing event
  node iwf-database-importer.js --event-id 661 --year 2025 --force

  # Dry run (no database changes)
  node iwf-database-importer.js --event-id 661 --year 2025 --dry-run

  # Batch import from events file
  node iwf-database-importer.js --events-file output/iwf_events_2024.json

  # Batch import with custom batch size
  node iwf-database-importer.js --events-file output/iwf_events_2024.json --batch-size 50
`);
}

// ============================================================================
// MAIN
// ============================================================================

async function main() {
    const options = parseArgs();

    if (options.url) {
        if (!options.eventId) {
            const m = options.url.match(/[?&]event_id=(\d+)/i);
            if (m) options.eventId = m[1];
        }
        if (!options.year) {
            if (options.url.includes('2025-2026')) options.year = 2026;
            else if (options.url.includes('2018-2025')) options.year = 2024;
            else if (options.url.includes('upto2018')) options.year = 2018;
            else options.year = new Date().getFullYear();
        }
    }

    // Validate options
    if (!options.eventId && !(options.eventIds && options.eventIds.length > 0) && !options.eventsFile && !options.htmlFile && !options.url && !options.year) {
        console.error('Error: Either --event-id, --event-ids, --events-file, --html-file, --url, or --year must be specified');
        printHelp();
        process.exit(1);
    }

    if (options.eventId && !options.year && !options.htmlFile) {
        console.error('Error: --year is required when using --event-id (without --html-file)');
        printHelp();
        process.exit(1);
    }

    try {
        if (options.eventsFile) {
            // Batch import mode from events file
            const batchResult = await batchImportEvents(options.eventsFile, options);
            if (batchResult && batchResult.failed > 0 && batchResult.successful === 0) {
                throw new Error(`Batch import failed (${batchResult.failed} failed, 0 succeeded)`);
            }
        } else if (options.eventIds && options.eventIds.length > 0) {
            // Batch import mode for explicit comma-separated event IDs
            const batchResult = await batchImportEventIds(options.eventIds, options);
            if (batchResult && batchResult.failed > 0 && batchResult.successful === 0) {
                throw new Error(`Event IDs batch import failed (${batchResult.failed} failed, 0 succeeded)`);
            }
        } else if (options.year && !options.eventId && !options.htmlFile && !options.url) {
            // Batch import mode for all meets in a calendar year
            const batchResult = await batchImportYear(options.year, options);
            if (batchResult && batchResult.failed > 0 && batchResult.successful === 0) {
                throw new Error(`Year batch import failed (${batchResult.failed} failed, 0 succeeded)`);
            }
        } else {
            // Single event import mode
            const result = await importEventToDatabase(
                options.eventId,
                options.year,
                options.date,
                options
            );
            if (result && !result.success) {
                const errMsg = result.errors && result.errors.length > 0
                    ? result.errors.join('; ')
                    : 'Event import failed';
                throw new Error(errMsg);
            }
        }

        console.log(`\n✅ Import completed successfully\n`);
        process.exit(0);

    } catch (error) {
        console.error(`\n❌ Import failed: ${error.message}\n`);
        process.exit(1);
    }
}

// Run if called directly
if (require.main === module) {
    main();
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
    importEventToDatabase,
    batchImportEvents,
    runScraper,
    auditMeetDuplicates
};
