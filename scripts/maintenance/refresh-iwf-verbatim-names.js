#!/usr/bin/env node
/**
 * Historical IWF Verbatim Name Refresh Script
 *
 * Re-scrapes IWF event pages and restores exact verbatim athlete names (token order & casing)
 * on `public.iwf_meet_results.lifter_name` per competition, then syncs `public.iwf_lifters.athlete_name`
 * to each lifter's chronologically most recent verbatim competition name.
 *
 * Safety Guarantees:
 *   - Default-safe DRY RUN unless `--live` is explicitly passed
 *   - Preserves all primary keys, foreign keys, `athlete_aliases`, and `manual_override = true` rows
 *   - Only updates `lifter_name` / `athlete_name` (never modifies lift attempts, totals, or analytics)
 *   - Shares a single Puppeteer browser session across all meets
 *
 * Usage:
 *   node scripts/maintenance/refresh-iwf-verbatim-names.js --event-id 661             # Dry run single event
 *   node scripts/maintenance/refresh-iwf-verbatim-names.js --event-id 661 --live      # Live single event
 *   node scripts/maintenance/refresh-iwf-verbatim-names.js --year 2025 --live         # Live single year
 *   node scripts/maintenance/refresh-iwf-verbatim-names.js --from-year 2020 --to-year 2026 --offset 0 --limit 50 --live
 */

require('dotenv').config();
const minimist = require('minimist');
const config = require('../production/iwf-config');
const lifterManager = require('../production/iwf-lifter-manager');
const scraper = require('../production/iwf-results-scraper');
const { parseResultDateToIso } = require('../production/assembler');

function normalizeWeightClass(wc) {
    return String(wc || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function tokenizeAlphaNum(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/[.\-_/]/g, ' ')
        .replace(/[^a-z0-9\s]/g, '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
}

/**
 * Match a scraped IWF athlete card to a single existing `iwf_meet_results` row for the same meet.
 * Never mutates IDs; returns null if ambiguous or unmatched.
 */
function matchScrapedAthleteToResult(scraped, dbRows, usedResultIds = new Set()) {
    if (!scraped || !Array.isArray(dbRows) || dbRows.length === 0) return null;

    const available = dbRows.filter(r => !usedResultIds.has(r.db_result_id));
    if (available.length === 0) return null;

    const scWc = normalizeWeightClass(scraped.weight_class);
    const sameWc = available.filter(r => {
        const rWc = normalizeWeightClass(r.weight_class);
        return !(scWc && rWc && scWc !== rWc);
    });
    const pool = sameWc.length > 0 ? sameWc : available;

    // Priority 1: Exact iwf_lifter_id match
    if (scraped.iwf_lifter_id) {
        const idMatches = pool.filter(
            r => r.iwf_lifters?.iwf_lifter_id != null &&
                 String(r.iwf_lifters.iwf_lifter_id) === String(scraped.iwf_lifter_id)
        );
        if (idMatches.length === 1) return idMatches[0];
    }

    const scCleanName = lifterManager.normalizeName(scraped.name || scraped.athlete_name || '');
    const scTokenSetKey = lifterManager.getTokenSetKey(scCleanName);
    const scNation = String(scraped.nation || '').trim().toUpperCase();

    // Priority 2: Exact order-independent token permutation (+ nation/birth_year filter when multiple)
    if (scTokenSetKey) {
        let permMatches = pool.filter(r => lifterManager.getTokenSetKey(r.lifter_name || r.iwf_lifters?.athlete_name) === scTokenSetKey);
        if (permMatches.length > 1 && scNation) {
            const byNation = permMatches.filter(r => !r.country_code || String(r.country_code).trim().toUpperCase() === scNation);
            if (byNation.length > 0) permMatches = byNation;
        }
        if (permMatches.length > 1 && scraped.birth_year) {
            const byBirth = permMatches.filter(r => !r.birth_year || Number(r.birth_year) === Number(scraped.birth_year));
            if (byBirth.length > 0) permMatches = byBirth;
        }
        if (permMatches.length === 1) return permMatches[0];
    }

    // Priority 3: Unique token-subset match with matching nation + birth_year
    const scTokens = tokenizeAlphaNum(scCleanName);
    if (scTokens.length >= 2) {
        const subsetMatches = pool.filter(r => {
            if (scNation && r.country_code && String(r.country_code).trim().toUpperCase() !== scNation) return false;
            if (scraped.birth_year && r.birth_year && Number(r.birth_year) !== Number(scraped.birth_year)) return false;
            const rTokens = tokenizeAlphaNum(r.lifter_name || r.iwf_lifters?.athlete_name);
            if (rTokens.length < 2) return false;
            const [shorter, longer] = rTokens.length <= scTokens.length ? [rTokens, scTokens] : [scTokens, rTokens];
            return shorter.every(t => longer.includes(t));
        });
        if (subsetMatches.length === 1) return subsetMatches[0];
    }

    return null;
}

/**
 * Given a lifter's `iwf_meet_results` rows, select the verbatim `lifter_name` from
 * the chronologically most recent meet (using UTC-safe `parseResultDateToIso`).
 */
function pickLatestChronologicalName(resultRows) {
    if (!Array.isArray(resultRows) || resultRows.length === 0) return null;

    let best = null;
    for (const row of resultRows) {
        const cleanName = lifterManager.normalizeName(row?.lifter_name || '');
        if (!cleanName) continue;
        const parsed = parseResultDateToIso(row?.date);
        const ts = parsed ? parsed.ts : -Infinity;
        const resultId = Number(row?.db_result_id) || 0;

        if (!best || ts > best.ts || (ts === best.ts && resultId > best.resultId)) {
            best = { name: cleanName, ts, resultId };
        }
    }
    return best ? best.name : null;
}

function extractMeetYear(meet) {
    const parsed = parseResultDateToIso(meet?.date);
    if (parsed) return parsed.year;
    const m = String(meet?.date || '').match(/\b(19|20)\d{2}\b/);
    return m ? parseInt(m[0], 10) : null;
}

async function fetchTargetMeets(opts) {
    const PAGE_SIZE = 1000;
    const allMeets = [];
    let page = 0;

    while (true) {
        let query = config.supabaseIWF
            .from('iwf_meets')
            .select('db_meet_id, iwf_meet_id, meet, date, url')
            .order('db_meet_id', { ascending: true })
            .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);

        if (opts.eventId) {
            query = query.eq('iwf_meet_id', String(opts.eventId));
        }

        const { data, error } = await query;
        if (error) throw new Error(`Failed to fetch iwf_meets: ${error.message}`);
        if (!data || data.length === 0) break;
        allMeets.push(...data);
        if (data.length < PAGE_SIZE) break;
        page++;
    }

    let filtered = allMeets.filter(m => m.iwf_meet_id);
    if (opts.year) {
        filtered = filtered.filter(m => extractMeetYear(m) === opts.year);
    } else if (opts.fromYear || opts.toYear) {
        filtered = filtered.filter(m => {
            const y = extractMeetYear(m);
            if (!y) return false;
            if (opts.fromYear && y < opts.fromYear) return false;
            if (opts.toYear && y > opts.toYear) return false;
            return true;
        });
    }

    if (opts.offset > 0) {
        filtered = filtered.slice(opts.offset);
    }
    if (opts.limit > 0) {
        filtered = filtered.slice(0, opts.limit);
    }

    return filtered;
}

async function run() {
    const argv = minimist(process.argv.slice(2), {
        string: ['event-id', 'year', 'from-year', 'to-year', 'limit', 'offset', 'delay'],
        boolean: ['live', 'dry-run', 'skip-lifter-sync']
    });

    const isLive = argv.live === true && argv['dry-run'] !== true;
    const opts = {
        isLive,
        eventId: argv['event-id'] || null,
        year: argv.year ? parseInt(argv.year, 10) : null,
        fromYear: argv['from-year'] ? parseInt(argv['from-year'], 10) : null,
        toYear: argv['to-year'] ? parseInt(argv['to-year'], 10) : null,
        limit: argv.limit ? parseInt(argv.limit, 10) : 0,
        offset: argv.offset ? parseInt(argv.offset, 10) : 0,
        delayMs: argv.delay ? parseInt(argv.delay, 10) : 1500,
        skipLifterSync: Boolean(argv['skip-lifter-sync'])
    };

    console.log(`\n=== IWF Verbatim Name Refresh (${isLive ? 'LIVE' : 'DRY RUN'}) ===`);
    const meets = await fetchTargetMeets(opts);
    console.log(`Target meets: ${meets.length}`);
    if (meets.length === 0) return;

    const stats = {
        mode: isLive ? 'LIVE' : 'DRY_RUN',
        meets_total: meets.length,
        meets_processed: 0,
        meets_failed: 0,
        results_matched: 0,
        results_unmatched: 0,
        results_locked_skipped: 0,
        results_unchanged: 0,
        results_updated: 0,
        lifters_synced: 0,
        lifters_unchanged: 0
    };

    const affectedLifterIds = new Set();

    await scraper.initBrowser();
    try {
        for (let i = 0; i < meets.length; i++) {
            const meet = meets[i];
            const meetYear = extractMeetYear(meet) || new Date().getUTCFullYear();
            console.log(`\n[${i + 1}/${meets.length}] Meet #${meet.db_meet_id} (iwf_meet_id=${meet.iwf_meet_id}): ${meet.meet || 'Unknown'} (${meet.date || 'N/A'})`);

            try {
                const { data: dbRows, error: dbErr } = await config.supabaseIWF
                    .from('iwf_meet_results')
                    .select('db_result_id, db_lifter_id, lifter_name, weight_class, birth_year, country_code, manual_override, iwf_lifters(db_lifter_id, iwf_lifter_id, athlete_name)')
                    .eq('db_meet_id', meet.db_meet_id);

                if (dbErr) throw new Error(`DB fetch failed: ${dbErr.message}`);
                if (!dbRows || dbRows.length === 0) {
                    console.log('  Skipping (0 database results)');
                    stats.meets_processed++;
                    continue;
                }

                const scrapeRes = await scraper.scrapeEventResults(
                    meet.iwf_meet_id,
                    meetYear,
                    meet.date || null,
                    null,
                    meet.url || null
                );

                if (!scrapeRes || !scrapeRes.success) {
                    throw new Error('Scrape returned unsuccessful result');
                }

                const scrapedAthletes = [
                    ...((scrapeRes.mens_results?.weight_classes || []).flatMap(wc =>
                        (wc.athletes || []).map(a => ({ ...a, weight_class: a.weight_class || wc.weight_class }))
                    )),
                    ...((scrapeRes.womens_results?.weight_classes || []).flatMap(wc =>
                        (wc.athletes || []).map(a => ({ ...a, weight_class: a.weight_class || wc.weight_class }))
                    ))
                ];

                const usedResultIds = new Set();
                let meetUpdated = 0;

                for (const ath of scrapedAthletes) {
                    const verbatimName = lifterManager.normalizeName(ath.name || ath.athlete_name || '');
                    if (!verbatimName) continue;

                    const match = matchScrapedAthleteToResult(ath, dbRows, usedResultIds);
                    if (!match) {
                        stats.results_unmatched++;
                        continue;
                    }
                    usedResultIds.add(match.db_result_id);
                    stats.results_matched++;

                    if (match.manual_override === true) {
                        stats.results_locked_skipped++;
                        continue;
                    }

                    const currentName = String(match.lifter_name || '').trim();
                    if (currentName === verbatimName) {
                        stats.results_unchanged++;
                        continue;
                    }

                    meetUpdated++;
                    stats.results_updated++;
                    if (match.db_lifter_id) affectedLifterIds.add(match.db_lifter_id);

                    if (isLive) {
                        const { error: updErr } = await config.supabaseIWF
                            .from('iwf_meet_results')
                            .update({ lifter_name: verbatimName })
                            .eq('db_result_id', match.db_result_id);
                        if (updErr) {
                            console.error(`  [ERR] db_result_id=${match.db_result_id}: ${updErr.message}`);
                        }
                    } else if (meetUpdated <= 10) {
                        console.log(`  [DRY RUN] db_result_id=${match.db_result_id}: "${currentName}" -> "${verbatimName}"`);
                    }
                }

                console.log(`  Matched=${usedResultIds.size}, ${isLive ? 'Updated' : 'Would update'}=${meetUpdated}`);
                stats.meets_processed++;
            } catch (err) {
                stats.meets_failed++;
                console.error(`  [FAIL] Meet ${meet.iwf_meet_id}: ${err.message}`);
            }

            if (i < meets.length - 1 && opts.delayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, opts.delayMs));
            }
        }
    } finally {
        await scraper.closeBrowser();
    }

    if (!opts.skipLifterSync && affectedLifterIds.size > 0) {
        console.log(`\n=== Syncing iwf_lifters.athlete_name for ${affectedLifterIds.size} affected lifters ===`);
        for (const dbLifterId of affectedLifterIds) {
            const { data: lifterRow, error: lErr } = await config.supabaseIWF
                .from('iwf_lifters')
                .select('db_lifter_id, athlete_name')
                .eq('db_lifter_id', dbLifterId)
                .single();
            if (lErr || !lifterRow) continue;

            const { data: resRows, error: rErr } = await config.supabaseIWF
                .from('iwf_meet_results')
                .select('db_result_id, date, lifter_name')
                .eq('db_lifter_id', dbLifterId);
            if (rErr || !resRows || resRows.length === 0) continue;

            const latestName = pickLatestChronologicalName(resRows);
            if (!latestName || latestName === String(lifterRow.athlete_name || '').trim()) {
                stats.lifters_unchanged++;
                continue;
            }

            stats.lifters_synced++;
            if (isLive) {
                const { error: updErr } = await config.supabaseIWF
                    .from('iwf_lifters')
                    .update({ athlete_name: latestName })
                    .eq('db_lifter_id', dbLifterId);
                if (updErr) {
                    console.error(`  [ERR] iwf_lifters#${dbLifterId}: ${updErr.message}`);
                }
            } else if (stats.lifters_synced <= 15) {
                console.log(`  [DRY RUN] iwf_lifters#${dbLifterId}: "${lifterRow.athlete_name}" -> "${latestName}"`);
            }
        }
    }

    console.log('\n=== Summary ===');
    console.log(JSON.stringify(stats, null, 2));
}

if (require.main === module) {
    run().catch(err => {
        console.error('[FATAL]', err);
        process.exit(1);
    });
}

module.exports = {
    matchScrapedAthleteToResult,
    pickLatestChronologicalName
};
