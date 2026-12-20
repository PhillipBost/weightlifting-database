#!/usr/bin/env node
/**
 * PRODUCTION: Symmetrical Athlete Linking Evaluation Worker (v3.0 Strict + Shared-Meet Physics)
 *
 * Drains and evaluates queued linking tasks from public.athlete_linking_evaluations
 * across all registered federations (USAW, IWF, OWLCMS, and future governing bodies).
 *
 * Architecture Compliance:
 *   1. Decouples operational identity edges (athlete_aliases) from evaluation states.
 *   2. Enforces Strict Auto-Link Policy: exact substantive names + demographics, manual
 *      whitelists, or shared-meet 6-attempt signed physics only.
 *   3. Routes multi-candidate ties, extra/missing middle names, 1-2 character typos, and
 *      +/-2 year or missing birth-year matches to REVIEW_NEEDED instead of guessing or isolating.
 *   4. Uses paginated fetchAll() on every cohort and alias query (eliminates 1,000-row truncation).
 *   5. Enforces pairwise alias integrity: check_alias_type = 2.
 *   6. Persists complete audit provenance in evidence_breakdown JSONB and algorithm_version.
 *   7. Emits machine-parseable JSON summary contract for frontend consumers.
 *
 * Usage:
 *   node scripts/production/run-athlete-linking-evaluator.js [options]
 *
 * Options:
 *   --limit=<number>         Maximum evaluations to process in this run (default: 100)
 *   --dry-run, -d            Preview match calculations without writing to database
 *   --source-fed=<code|uuid> Filter by source federation (e.g. USAW, IWF, OWLCMS)
 *   --target-fed=<code|uuid> Filter by target federation
 *   --athlete-id=<id>        Target single athlete ID in source federation
 *   --re-evaluate            Include VETTED_ISOLATED / REVIEW_NEEDED records
 *   --verbose, -v            Enable verbose candidate comparison logging
 */

require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const minimist = require('minimist');
const {
    ALGORITHM_VERSION,
    MANUAL_MEET_MAP,
    tokenize,
    extractSubstantiveTokens,
    analyzeNameMatch,
    getWhitelistedTargetIds,
    evaluateCandidateMatch,
    evaluateSharedMeetPhysics,
    fetchHistoricalTotals
} = require('./lib/athlete-evaluator-engine.js');

const supabase = (process.env.SUPABASE_URL && (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY))
    ? createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
    )
    : null;

// Generic paginated fetch helper to bypass PostgREST 1000-row limits
async function fetchAll(client, table, select, filterFn) {
    let allData = [];
    let page = 0;
    const PAGE_SIZE = 1000;
    while (true) {
        let query = client.from(table).select(select).range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
        if (filterFn) query = filterFn(query);
        const { data, error } = await query;
        if (error) {
            console.error(`fetchAll error on ${table}:`, error.message);
            break;
        }
        if (!data || data.length === 0) break;
        allData.push(...data);
        if (data.length < PAGE_SIZE) break;
        page++;
    }
    return allData;
}

function makeNodeKey(fedCode, athleteId) {
    const fed = String(fedCode || '').trim().toUpperCase();
    const id = parseInt(athleteId, 10);
    if (!fed || isNaN(id)) return null;
    return `${fed}:${id}`;
}

/**
 * Disjoint-Set Union (Union-Find) index over pairwise public.athlete_aliases rows.
 * Enables O(alpha(N)) connected-component lookups without materializing closure edges.
 */
function buildAliasComponentIndex(rows) {
    const parent = new Map();

    const find = (key) => {
        if (!key) return null;
        if (!parent.has(key)) {
            parent.set(key, key);
            return key;
        }
        let root = key;
        while (parent.get(root) !== root) {
            root = parent.get(root);
        }
        let curr = key;
        while (curr !== root) {
            const next = parent.get(curr);
            parent.set(curr, root);
            curr = next;
        }
        return root;
    };

    const union = (keyA, keyB) => {
        const rootA = find(keyA);
        const rootB = find(keyB);
        if (!rootA || !rootB || rootA === rootB) return;
        if (rootA < rootB) parent.set(rootB, rootA);
        else parent.set(rootA, rootB);
    };

    const areConnected = (fedA, idA, fedB, idB) => {
        const keyA = makeNodeKey(fedA, idA);
        const keyB = makeNodeKey(fedB, idB);
        if (!keyA || !keyB) return false;
        if (keyA === keyB) return true;
        if (!parent.has(keyA) || !parent.has(keyB)) return false;
        return find(keyA) === find(keyB);
    };

    const getComponentPeers = (fedCode, athleteId, targetFedCode) => {
        const srcKey = makeNodeKey(fedCode, athleteId);
        const tFed = String(targetFedCode || '').trim().toUpperCase();
        if (!srcKey || !tFed || !parent.has(srcKey)) return [];
        const srcRoot = find(srcKey);
        const peers = [];
        const prefix = `${tFed}:`;
        for (const key of parent.keys()) {
            if (!key.startsWith(prefix) || key === srcKey) continue;
            if (find(key) === srcRoot) {
                const id = parseInt(key.slice(prefix.length), 10);
                if (!isNaN(id)) peers.push(id);
            }
        }
        peers.sort((a, b) => a - b);
        return peers;
    };

    for (const row of rows || []) {
        const nodes = [];
        if (row.usaw_lifter_id) nodes.push(makeNodeKey('USAW', row.usaw_lifter_id));
        if (row.iwf_db_lifter_id) nodes.push(makeNodeKey('IWF', row.iwf_db_lifter_id));
        if (row.iwf_db_lifter_id_2) nodes.push(makeNodeKey('IWF', row.iwf_db_lifter_id_2));
        if (row.owlcms_lifter_id) nodes.push(makeNodeKey('OWLCMS', row.owlcms_lifter_id));
        if (row.owlcms_lifter_id_2) nodes.push(makeNodeKey('OWLCMS', row.owlcms_lifter_id_2));
        for (let i = 1; i < nodes.length; i++) {
            union(nodes[0], nodes[i]);
        }
    }

    return { find, union, areConnected, getComponentPeers };
}

/**
 * Collapse candidate evaluations belonging to the same connected component in
 * public.athlete_aliases so a new athlete matching {A, B} (already linked) is
 * treated as one cluster candidate rather than a competing homonym tie.
 */
function dedupeCandidatesByComponent(qualifyingList, targetFedCode, componentIndex) {
    if (!componentIndex || !Array.isArray(qualifyingList) || qualifyingList.length <= 1) {
        return qualifyingList || [];
    }
    const sorted = [...qualifyingList].sort((a, b) => {
        if (b.result.score !== a.result.score) return b.result.score - a.result.score;
        if (a.result.status === 'MATCHED' && b.result.status !== 'MATCHED') return -1;
        if (b.result.status === 'MATCHED' && a.result.status !== 'MATCHED') return 1;
        return parseInt(a.candidate.id, 10) - parseInt(b.candidate.id, 10);
    });
    const seenRoots = new Set();
    const collapsed = [];
    for (const entry of sorted) {
        const nodeKey = makeNodeKey(targetFedCode, entry.candidate?.id);
        const root = nodeKey ? componentIndex.find(nodeKey) : null;
        if (root && seenRoots.has(root)) continue;
        if (root) seenRoots.add(root);
        collapsed.push(entry);
    }
    return collapsed;
}

function makeExistingAliasKey(fedA, idA, fedB, idB) {
    const a = parseInt(idA, 10);
    const b = parseInt(idB, 10);
    if (isNaN(a) || isNaN(b)) return null;

    if (fedA === 'IWF' && fedB === 'USAW') return `IWF_USAW:${a}_${b}`;
    if (fedA === 'USAW' && fedB === 'IWF') return `IWF_USAW:${b}_${a}`;
    if (fedA === 'USAW' && fedB === 'OWLCMS') return `USAW_OWLCMS:${a}_${b}`;
    if (fedA === 'OWLCMS' && fedB === 'USAW') return `USAW_OWLCMS:${b}_${a}`;
    if (fedA === 'IWF' && fedB === 'OWLCMS') return `IWF_OWLCMS:${a}_${b}`;
    if (fedA === 'OWLCMS' && fedB === 'IWF') return `IWF_OWLCMS:${b}_${a}`;
    if (fedA === 'IWF' && fedB === 'IWF') return `IWF_IWF:${Math.min(a, b)}_${Math.max(a, b)}`;
    if (fedA === 'OWLCMS' && fedB === 'OWLCMS') return `OWLCMS_OWLCMS:${Math.min(a, b)}_${Math.max(a, b)}`;
    return null;
}

function shouldSkipBroadBlacklist(task, rejectedCandidateIds) {
    return task.is_blacklisted === true && rejectedCandidateIds.size === 0;
}

function buildRejectedAliasLookup(rows) {
    const lookup = new Map();
    const addEdge = (srcFed, srcId, tgtFed, tgtId) => {
        if (!srcFed || !tgtFed) return;
        const sFed = String(srcFed).trim().toUpperCase();
        const tFed = String(tgtFed).trim().toUpperCase();
        const sId = parseInt(srcId, 10);
        const tId = parseInt(tgtId, 10);
        if (!sFed || !tFed || isNaN(sId) || isNaN(tId)) return;
        const key = `${sFed}:${sId}:${tFed}`;
        if (!lookup.has(key)) lookup.set(key, new Set());
        lookup.get(key).add(tId);
    };
    for (const row of rows || []) {
        addEdge(row.federation_a, row.entity_id_a, row.federation_b, row.entity_id_b);
        addEdge(row.federation_b, row.entity_id_b, row.federation_a, row.entity_id_a);
    }
    return lookup;
}

function mergeEvidenceBreakdown(existingBreakdown, nextBreakdown, rejectedCandidateIds) {
    const merged = {
        ...nextBreakdown,
        rejected_candidate_ids: Array.from(rejectedCandidateIds)
    };
    if (existingBreakdown && typeof existingBreakdown === 'object' && existingBreakdown.admin_resolution !== undefined) {
        merged.admin_resolution = existingBreakdown.admin_resolution;
    }
    return merged;
}

async function insertAlias(client, payload) {
    const { data, error } = await client.from('athlete_aliases').insert(payload).select('id');
    if (error) {
        return { inserted: false, alreadyExists: error.code === '23505', error };
    }
    return { inserted: Array.isArray(data) && data.length === 1, alreadyExists: false, error: null };
}

/**
 * Verify that an intra-OWLCMS multi-candidate tie (2+ qualifying >=80% targets)
 * represents multiple meet-level duplicate profiles of the same person rather
 * than distinct homonyms:
 *   1. At most one distinct real exact_birth_date (ignoring '-01-01' placeholders).
 *   2. Zero shared meet_id values across the profiles in the group.
 */
async function checkIntraOwlcmsMultiMatchSafety(client, sourceId, candidateIds) {
    const allIds = Array.from(new Set([Number(sourceId), ...candidateIds.map(Number)].filter(n => !isNaN(n))));
    if (allIds.length < 2) return { safe: true, reason: null };

    const { data: lifters, error: lErr } = await client
        .from('owlcms_lifters')
        .select('lifter_id, exact_birth_date')
        .in('lifter_id', allIds);
    if (lErr) {
        return { safe: false, reason: `Safety check query error (owlcms_lifters): ${lErr.message}` };
    }

    const realDobs = new Set(
        (lifters || [])
            .map(l => (l.exact_birth_date ? String(l.exact_birth_date).slice(0, 10) : null))
            .filter(d => d && !d.endsWith('-01-01'))
    );
    if (realDobs.size > 1) {
        return {
            safe: false,
            reason: `Conflicting exact birth dates across candidates (${Array.from(realDobs).sort().join(' vs ')})`
        };
    }

    const { data: resRows, error: rErr } = await client
        .from('owlcms_meet_results')
        .select('lifter_id, meet_id')
        .in('lifter_id', allIds);
    if (rErr) {
        return { safe: false, reason: `Safety check query error (owlcms_meet_results): ${rErr.message}` };
    }

    const liftersByMeet = new Map();
    for (const r of (resRows || [])) {
        if (!liftersByMeet.has(r.meet_id)) liftersByMeet.set(r.meet_id, new Set());
        liftersByMeet.get(r.meet_id).add(Number(r.lifter_id));
    }
    for (const [meetId, lSet] of liftersByMeet.entries()) {
        if (lSet.size > 1) {
            return {
                safe: false,
                reason: `Multiple candidates competed in the same OWLCMS meet #${meetId} (possible homonyms)`
            };
        }
    }

    return { safe: true, reason: null };
}

async function updateEvaluationIfUnchanged(client, task, updates) {
    const { data, error } = await client.from('athlete_linking_evaluations')
        .update(updates)
        .eq('evaluation_id', task.evaluation_id)
        .eq('updated_at', task.updated_at)
        .select('evaluation_id');
    if (error) throw new Error(`Failed to update evaluation ${task.evaluation_id}: ${error.message}`);
    return Array.isArray(data) && data.length === 1;
}

function mapRawRowToProfile(fedCode, row) {
    if (!row) return null;
    if (fedCode === 'IWF') {
        return {
            id: row.db_lifter_id,
            name: row.athlete_name || row.lifter_name,
            gender: row.gender || null,
            birth_year: row.birth_year || null,
            country: row.country_code || row.country_name || null,
            country_code: row.country_code || null
        };
    }
    if (fedCode === 'USAW') {
        return {
            id: row.lifter_id,
            name: row.lifter_name || row.athlete_name,
            gender: row.gender || null,
            birth_year: row.birth_year || null,
            country: 'USA',
            country_code: 'USA'
        };
    }
    if (fedCode === 'OWLCMS') {
        return {
            id: row.lifter_id,
            name: row.athlete_name,
            gender: row.gender || null,
            birth_year: row.birth_year || null,
            country_code: row.country_code || null,
            club_name: row.club_name || null
        };
    }
    return null;
}

async function lookupAthleteProfileById(client, fedCode, athleteId) {
    const cleanId = parseInt(athleteId, 10);
    if (isNaN(cleanId)) {
        return {
            profile: null,
            notFound: false,
            error: new Error(`Invalid numeric athlete ID: ${athleteId}`),
            unsupportedFederation: false
        };
    }

    if (fedCode === 'IWF') {
        const { data, error } = await client
            .from('iwf_lifters')
            .select('db_lifter_id, athlete_name, gender, birth_year, country_code, country_name')
            .eq('db_lifter_id', cleanId)
            .maybeSingle();
        if (error) return { profile: null, notFound: false, error, unsupportedFederation: false };
        if (!data) return { profile: null, notFound: true, error: null, unsupportedFederation: false };
        return { profile: mapRawRowToProfile('IWF', data), notFound: false, error: null, unsupportedFederation: false };
    }
    if (fedCode === 'USAW') {
        const { data, error: viewErr } = await client
            .from('distinct_usaw_lifters_view')
            .select('lifter_id, lifter_name, gender, birth_year')
            .eq('lifter_id', cleanId)
            .maybeSingle();
        if (!viewErr && data) {
            return { profile: mapRawRowToProfile('USAW', data), notFound: false, error: null, unsupportedFederation: false };
        }

        // Authoritative check on base table usaw_lifters (handles debut/zero-total lifters and confirms true deletion)
        const { data: baseRow, error: baseErr } = await client
            .from('usaw_lifters')
            .select('lifter_id, athlete_name')
            .eq('lifter_id', cleanId)
            .maybeSingle();
        if (baseErr) return { profile: null, notFound: false, error: baseErr, unsupportedFederation: false };
        if (!baseRow) return { profile: null, notFound: true, error: null, unsupportedFederation: false };
        return { profile: mapRawRowToProfile('USAW', baseRow), notFound: false, error: null, unsupportedFederation: false };
    }
    if (fedCode === 'OWLCMS') {
        const { data, error } = await client
            .from('owlcms_lifters')
            .select('lifter_id, athlete_name, gender, birth_year, country_code, club_name')
            .eq('lifter_id', cleanId)
            .maybeSingle();
        if (error) return { profile: null, notFound: false, error, unsupportedFederation: false };
        if (!data) return { profile: null, notFound: true, error: null, unsupportedFederation: false };
        return { profile: mapRawRowToProfile('OWLCMS', data), notFound: false, error: null, unsupportedFederation: false };
    }
    return { profile: null, notFound: false, error: null, unsupportedFederation: true };
}

async function fetchAthleteProfileById(fedCode, athleteId) {
    const res = await lookupAthleteProfileById(supabase, fedCode, athleteId);
    return res.profile;
}

async function handleMissingSourceEvaluation({ client, task, sCode, isDryRun, logger = console }) {
    if (isDryRun) {
        logger.log(`  [DRY RUN] Would prune orphaned evaluation ${task.evaluation_id} for missing source athlete [${sCode}] ${task.source_athlete_id}.`);
        return { pruned: true, dryRun: true, error: null };
    }

    const { error } = await client
        .from('athlete_linking_evaluations')
        .delete()
        .eq('evaluation_id', task.evaluation_id);

    if (error) {
        logger.error(`  ❌ Failed to prune orphaned evaluation ${task.evaluation_id} for missing source athlete [${sCode}] ${task.source_athlete_id}: ${error.message}`);
        return { pruned: false, dryRun: false, error };
    }

    logger.warn(`  🧹 Pruned orphaned evaluation ${task.evaluation_id} for missing source athlete [${sCode}] ${task.source_athlete_id}.`);
    return { pruned: true, dryRun: false, error: null };
}

async function fetchSourceMeetResultsForPhysics(fedCode, athleteId) {
    const cleanId = parseInt(athleteId, 10);
    if (isNaN(cleanId)) return [];

    if (fedCode === 'IWF') {
        return await fetchAll(
            supabase,
            'iwf_meet_results',
            'db_meet_id, db_lifter_id, lifter_name, gender, birth_year, country_code, snatch_lift_1, snatch_lift_2, snatch_lift_3, best_snatch, cj_lift_1, cj_lift_2, cj_lift_3, best_cj, total',
            q => q.eq('db_lifter_id', cleanId)
        );
    }
    if (fedCode === 'USAW') {
        return await fetchAll(
            supabase,
            'usaw_meet_results',
            'meet_id, lifter_id, lifter_name, gender, birth_year, snatch_lift_1, snatch_lift_2, snatch_lift_3, best_snatch, cj_lift_1, cj_lift_2, cj_lift_3, best_cj, total',
            q => q.eq('lifter_id', cleanId)
        );
    }
    return [];
}

async function fetchMeetRosterCached(fedCode, meetId, meetRosterCache) {
    const numericId = Number(meetId);
    const cache = meetRosterCache[fedCode];
    if (cache.has(numericId)) return cache.get(numericId);

    let rows = [];
    if (fedCode === 'IWF') {
        rows = await fetchAll(
            supabase,
            'iwf_meet_results',
            'db_meet_id, db_lifter_id, lifter_name, gender, birth_year, country_code, snatch_lift_1, snatch_lift_2, snatch_lift_3, best_snatch, cj_lift_1, cj_lift_2, cj_lift_3, best_cj, total',
            q => q.eq('db_meet_id', numericId)
        );
    } else if (fedCode === 'USAW') {
        rows = await fetchAll(
            supabase,
            'usaw_meet_results',
            'meet_id, lifter_id, lifter_name, gender, birth_year, snatch_lift_1, snatch_lift_2, snatch_lift_3, best_snatch, cj_lift_1, cj_lift_2, cj_lift_3, best_cj, total',
            q => q.eq('meet_id', numericId)
        );
    }

    const grouped = new Map();
    for (const r of rows) {
        const id = fedCode === 'IWF' ? r.db_lifter_id : r.lifter_id;
        if (id == null) continue;
        if (!grouped.has(id)) {
            grouped.set(id, {
                profile: mapRawRowToProfile(fedCode, r),
                results: []
            });
        }
        grouped.get(id).results.push(r);
    }

    cache.set(numericId, grouped);
    return grouped;
}

async function fetchCohortCandidates(tCode, genderKey, birthYearKey) {
    if (tCode === 'IWF') {
        const data = await fetchAll(
            supabase,
            'iwf_lifters',
            'db_lifter_id, athlete_name, gender, birth_year, country_code, country_name',
            q => q.eq('gender', genderKey).eq('birth_year', birthYearKey)
        );
        return data.map(d => mapRawRowToProfile('IWF', d));
    }
    if (tCode === 'USAW') {
        const data = await fetchAll(
            supabase,
            'distinct_usaw_lifters_view',
            'lifter_id, lifter_name, gender, birth_year',
            q => q.eq('gender', genderKey).eq('birth_year', birthYearKey)
        );
        return data.map(d => mapRawRowToProfile('USAW', d));
    }
    if (tCode === 'OWLCMS') {
        const data = await fetchAll(
            supabase,
            'owlcms_lifters',
            'lifter_id, athlete_name, gender, birth_year, country_code, club_name',
            q => q.eq('gender', genderKey).eq('birth_year', birthYearKey)
        );
        return data.map(d => mapRawRowToProfile('OWLCMS', d));
    }
    return [];
}

/**
 * Lightweight token-filtered candidate lookup for +/-2 year or NULL birth-year review fallback.
 * Filters by gender and the longest substantive name token to avoid scanning full cohorts.
 */
async function fetchBirthYearFallbackCandidates(tCode, genderKey, birthYearKey, sourceName) {
    const substantive = extractSubstantiveTokens(tokenize(sourceName));
    if (substantive.length < 2) return [];

    // Pick longest token (at least 3 chars when available) to maximize index selectivity
    const anchorToken = [...substantive].sort((a, b) => b.length - a.length)[0];
    if (!anchorToken || anchorToken.length < 2) return [];

    const adjacentYears = birthYearKey
        ? [birthYearKey - 2, birthYearKey - 1, birthYearKey + 1, birthYearKey + 2]
        : null;

    const pattern = `%${anchorToken}%`;
    const tableConfig = {
        IWF: {
            table: 'iwf_lifters',
            select: 'db_lifter_id, athlete_name, gender, birth_year, country_code, country_name',
            nameCol: 'athlete_name'
        },
        USAW: {
            table: 'distinct_usaw_lifters_view',
            select: 'lifter_id, lifter_name, gender, birth_year',
            nameCol: 'lifter_name'
        },
        OWLCMS: {
            table: 'owlcms_lifters',
            select: 'lifter_id, athlete_name, gender, birth_year, country_code, club_name',
            nameCol: 'athlete_name'
        }
    }[tCode];

    if (!tableConfig) return [];

    const combined = new Map();
    const addRows = (rows) => {
        for (const row of rows || []) {
            const prof = mapRawRowToProfile(tCode, row);
            if (prof && prof.id != null && !combined.has(prof.id)) {
                combined.set(prof.id, prof);
            }
        }
    };

    if (adjacentYears) {
        const adjRows = await fetchAll(
            supabase,
            tableConfig.table,
            tableConfig.select,
            q => q.eq('gender', genderKey).in('birth_year', adjacentYears).ilike(tableConfig.nameCol, pattern)
        );
        addRows(adjRows);

        const nullYearRows = await fetchAll(
            supabase,
            tableConfig.table,
            tableConfig.select,
            q => q.eq('gender', genderKey).is('birth_year', null).ilike(tableConfig.nameCol, pattern)
        );
        addRows(nullYearRows);
    } else {
        // Source birth_year is NULL: search matching gender + anchor token across any birth year
        const anyYearRows = await fetchAll(
            supabase,
            tableConfig.table,
            tableConfig.select,
            q => q.eq('gender', genderKey).ilike(tableConfig.nameCol, pattern)
        );
        addRows(anyYearRows);
    }

    return Array.from(combined.values());
}

async function hydrateTotals(fedCode, profile) {
    if (!profile || profile.historical_totals !== undefined) return;
    const { totals, bestTotal } = await fetchHistoricalTotals(supabase, fedCode, profile.id);
    profile.historical_totals = totals;
    profile.best_total = bestTotal;
}

async function main() {
    if (!supabase) {
        console.error('ERROR: Missing SUPABASE_URL or SUPABASE_SECRET_KEY / SUPABASE_SERVICE_ROLE_KEY in environment.');
        process.exit(1);
    }
    const startTime = Date.now();
    const args = minimist(process.argv.slice(2), {
        boolean: ['dry-run', 're-evaluate', 'verbose'],
        alias: { d: 'dry-run', v: 'verbose', r: 're-evaluate' },
        default: { limit: 100 }
    });

    const isDryRun = args['dry-run'];
    const isReEvaluate = args['re-evaluate'];
    const isVerbose = args.verbose;
    const batchLimit = parseInt(args.limit, 10) || 100;
    const sourceFedParam = args['source-fed'];
    const targetFedParam = args['target-fed'];
    const targetAthleteId = args['athlete-id'] ? parseInt(args['athlete-id'], 10) : null;
    const statusParam = args.status
        ? String(args.status).split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
        : null;

    console.log(`\n============================================================`);
    console.log(`[ATHLETE LINKING EVALUATOR] Starting Symmetrical Worker (${ALGORITHM_VERSION})`);
    console.log(`Mode: ${isDryRun ? 'DRY-RUN (Preview Only)' : 'LIVE (Database Mutation)'}`);
    console.log(`Batch Limit: ${batchLimit}`);
    if (statusParam && statusParam.length > 0) console.log(`Filter Status: ${statusParam.join(', ')}`);
    else if (isReEvaluate) console.log(`Filter: RE-EVALUATE (Including previously isolated/reviewed)`);
    if (sourceFedParam) console.log(`Filter Source Federation: ${sourceFedParam}`);
    if (targetFedParam) console.log(`Filter Target Federation: ${targetFedParam}`);
    if (targetAthleteId) console.log(`Filter Athlete ID: ${targetAthleteId}`);
    console.log(`Checks per athlete:`);
    console.log(`  1. Manual Whitelists (bypass birth year and name differences)`);
    console.log(`  2. Shared-Meet 6-Attempt Scorecard Physics (IWF <-> USAW mapped meets, ignores birth year)`);
    console.log(`  3. Exact (Gender + Birth Year) Cohort (exact, inverted, middle names, 1-2 character typos, all historical totals)`);
    console.log(`  4. Bad/Missing Birth-Year Fallback (+/-2 years and NULL birth year, same gender + exact name -> Review)`);
    console.log(`============================================================\n`);

    // 1. Load Federation Registry Lookups
    const { data: federations, error: fedErr } = await supabase
        .from('federation_registry')
        .select('id, canonical_name, short_code');

    if (fedErr || !federations || federations.length === 0) {
        console.error('ERROR: Failed to load federation_registry:', fedErr?.message);
        process.exit(1);
    }

    const fedByUuid = new Map();
    const fedByCode = new Map();
    for (const f of federations) {
        fedByUuid.set(f.id, f);
        if (f.short_code) fedByCode.set(f.short_code.toUpperCase(), f);
    }

    function resolveFedUuid(param) {
        if (!param) return null;
        if (fedByUuid.has(param)) return param;
        const code = param.trim().toUpperCase();
        if (fedByCode.has(code)) return fedByCode.get(code).id;
        return null;
    }

    const sourceFedUuid = resolveFedUuid(sourceFedParam);
    const targetFedUuid = resolveFedUuid(targetFedParam);

    // 2. Query Pending / Targeted Evaluations from Ledger
    let query = supabase
        .from('athlete_linking_evaluations')
        .select('*')
        .order('created_at', { ascending: true })
        .limit(batchLimit);

    if (statusParam && statusParam.length > 0) {
        query = statusParam.length === 1
            ? query.eq('status', statusParam[0])
            : query.in('status', statusParam);
    } else if (isReEvaluate) {
        query = query.in('status', ['PENDING', 'REVIEW_NEEDED', 'VETTED_ISOLATED']);
    } else {
        query = query.eq('status', 'PENDING');
    }

    if (sourceFedUuid) query = query.eq('source_federation_id', sourceFedUuid);
    if (targetFedUuid) query = query.eq('target_federation_id', targetFedUuid);
    if (targetAthleteId) query = query.eq('source_athlete_id', targetAthleteId);

    const { data: tasks, error: taskErr } = await query;
    if (taskErr) {
        console.error('ERROR: Failed to fetch evaluation tasks:', taskErr.message);
        process.exit(1);
    }

    if (!tasks || tasks.length === 0) {
        console.log('No eligible evaluations found to process in queue.');
        const summary = {
            evaluationsProcessed: 0,
            matchedCount: 0,
            reviewNeededCount: 0,
            isolatedCount: 0,
            orphansPruned: 0,
            isDryRun,
            isReEvaluate,
            executionTimeMs: Date.now() - startTime
        };
        console.log('__ATHLETE_EVALUATOR_SUMMARY_JSON__:' + JSON.stringify(summary));
        process.exit(0);
    }

    console.log(`Found ${tasks.length} evaluation task(s) to process.\n`);

    // 3. Preload existing pairwise edges from public.athlete_aliases (paginated)
    const existingAliasRows = await fetchAll(
        supabase,
        'athlete_aliases',
        'usaw_lifter_id, iwf_db_lifter_id, iwf_db_lifter_id_2, owlcms_lifter_id, owlcms_lifter_id_2'
    );
    const aliasComponents = buildAliasComponentIndex(existingAliasRows);
    const existingAliasesSet = new Set();
    for (const row of existingAliasRows) {
        if (row.iwf_db_lifter_id && row.usaw_lifter_id) {
            existingAliasesSet.add(makeExistingAliasKey('IWF', row.iwf_db_lifter_id, 'USAW', row.usaw_lifter_id));
        }
        if (row.usaw_lifter_id && row.owlcms_lifter_id) {
            existingAliasesSet.add(makeExistingAliasKey('USAW', row.usaw_lifter_id, 'OWLCMS', row.owlcms_lifter_id));
        }
        if (row.iwf_db_lifter_id && row.owlcms_lifter_id) {
            existingAliasesSet.add(makeExistingAliasKey('IWF', row.iwf_db_lifter_id, 'OWLCMS', row.owlcms_lifter_id));
        }
        if (row.iwf_db_lifter_id && row.iwf_db_lifter_id_2) {
            existingAliasesSet.add(makeExistingAliasKey('IWF', row.iwf_db_lifter_id, 'IWF', row.iwf_db_lifter_id_2));
        }
        if (row.owlcms_lifter_id && row.owlcms_lifter_id_2) {
            existingAliasesSet.add(makeExistingAliasKey('OWLCMS', row.owlcms_lifter_id, 'OWLCMS', row.owlcms_lifter_id_2));
        }
    }

    // 3b. Preload canonical bidirectional rejected pairs from public.rejected_athlete_aliases
    const rejectedAliasRows = await fetchAll(
        supabase,
        'rejected_athlete_aliases',
        'federation_a, entity_id_a, federation_b, entity_id_b'
    );
    const rejectedAliasLookup = buildRejectedAliasLookup(rejectedAliasRows);
    if (isVerbose) {
        console.log(`Loaded ${rejectedAliasRows.length} rejected pair(s) from public.rejected_athlete_aliases.`);
    }

    // 4. Preload meet_aliases + MANUAL_MEET_MAP if any task involves IWF <-> USAW
    const hasIwfUsawTask = tasks.some(t => {
        const s = fedByUuid.get(t.source_federation_id)?.short_code?.toUpperCase();
        const tg = fedByUuid.get(t.target_federation_id)?.short_code?.toUpperCase();
        return (s === 'IWF' && tg === 'USAW') || (s === 'USAW' && tg === 'IWF');
    });

    const iwfToUsawMeets = new Map();
    const usawToIwfMeets = new Map();
    const registerMeetPair = (iwfMeetId, usawMeetId) => {
        const iId = Number(iwfMeetId);
        const uId = Number(usawMeetId);
        if (isNaN(iId) || isNaN(uId)) return;
        if (!iwfToUsawMeets.has(iId)) iwfToUsawMeets.set(iId, new Set());
        iwfToUsawMeets.get(iId).add(uId);
        if (!usawToIwfMeets.has(uId)) usawToIwfMeets.set(uId, new Set());
        usawToIwfMeets.get(uId).add(iId);
    };

    if (hasIwfUsawTask) {
        const meetAliasRows = await fetchAll(supabase, 'meet_aliases', 'iwf_meet_id, usaw_meet_id');
        for (const ma of meetAliasRows) {
            registerMeetPair(ma.iwf_meet_id, ma.usaw_meet_id);
        }
        for (const [iwfId, usawIds] of Object.entries(MANUAL_MEET_MAP || {})) {
            for (const uId of usawIds || []) {
                registerMeetPair(iwfId, uId);
            }
        }
        if (isVerbose) {
            console.log(`Loaded ${iwfToUsawMeets.size} mapped IWF meet(s) <-> ${usawToIwfMeets.size} mapped USAW meet(s) for shared-meet physics.`);
        }
    }

    // In-memory caches to prevent redundant roundtrips
    const demographicCaches = {
        IWF: new Map(),
        USAW: new Map(),
        OWLCMS: new Map()
    };
    const meetRosterCache = {
        IWF: new Map(),
        USAW: new Map()
    };

    let matchedCount = 0;
    let reviewNeededCount = 0;
    let isolatedCount = 0;
    let orphansPruned = 0;

    for (const task of tasks) {
        const sourceFed = fedByUuid.get(task.source_federation_id);
        const targetFed = fedByUuid.get(task.target_federation_id);

        const sCode = sourceFed?.short_code?.toUpperCase() || 'UNKNOWN';
        const tCode = targetFed?.short_code?.toUpperCase() || 'UNKNOWN';

        const rejectedCandidateIds = new Set(
            (task.evidence_breakdown?.rejected_candidate_ids || []).map(id => parseInt(id, 10)).filter(id => !isNaN(id))
        );
        const canonicalRejectedIds = rejectedAliasLookup.get(`${sCode}:${parseInt(task.source_athlete_id, 10)}:${tCode}`);
        if (canonicalRejectedIds) {
            for (const id of canonicalRejectedIds) {
                rejectedCandidateIds.add(id);
            }
        }

        // Preserve legacy broad-blacklisted rows that have no per-candidate rejection list
        if (shouldSkipBroadBlacklist(task, rejectedCandidateIds)) {
            if (isVerbose) {
                console.log(`[Task ${task.evaluation_id}] Skipping blacklisted evaluation (is_blacklisted=true, no per-candidate list).`);
            }
            continue;
        }

        if (isVerbose) {
            console.log(`[Task ${task.evaluation_id}] Evaluating Source [${sCode}] ID ${task.source_athlete_id} -> Target [${tCode}]`);
        }

        // Skip redundant evaluations when source is already transitively linked to a target-federation peer
        const connectedTargetPeers = aliasComponents.getComponentPeers(sCode, task.source_athlete_id, tCode);
        if (connectedTargetPeers.length > 0 && (task.status === 'PENDING' || task.status === 'REVIEW_NEEDED')) {
            const primaryPeerId = connectedTargetPeers[0];
            console.log(`  🔗 ALREADY CONNECTED: [${sCode}:${task.source_athlete_id}] already shares a connected component with [${tCode}:${primaryPeerId}]${connectedTargetPeers.length > 1 ? ` (+${connectedTargetPeers.length - 1} more)` : ''}; closing redundant ${task.status} evaluation.`);
            if (!isDryRun) {
                const updated = await updateEvaluationIfUnchanged(supabase, task, {
                    status: 'MATCHED',
                    target_athlete_id: primaryPeerId,
                    algorithm_version: ALGORITHM_VERSION,
                    evidence_breakdown: mergeEvidenceBreakdown(task.evidence_breakdown, {
                        auto_closed_reason: 'same_connected_component',
                        connected_peer_ids: connectedTargetPeers,
                        breakdown: [`Source [${sCode}:${task.source_athlete_id}] is already transitively linked to [${tCode}:${primaryPeerId}] in public.athlete_aliases`]
                    }, rejectedCandidateIds),
                    evaluated_at: new Date().toISOString()
                });
                if (!updated) {
                    console.warn(`  ⚠️ Evaluation ${task.evaluation_id} changed during processing; preserving its current state.`);
                    continue;
                }
            }
            matchedCount++;
            continue;
        }

        // Fetch Source Athlete Profile (with strict separation of true deletion vs transient errors)
        const sourceLookup = await lookupAthleteProfileById(supabase, sCode, task.source_athlete_id);
        if (sourceLookup.error) {
            console.error(`  ❌ Database error looking up source athlete [${sCode}] ${task.source_athlete_id}: ${sourceLookup.error.message}. Skipping without pruning.`);
            continue;
        }
        if (sourceLookup.unsupportedFederation) {
            console.warn(`  ⚠️ Unsupported source federation [${sCode}] for evaluation_id=${task.evaluation_id}. Skipping without pruning.`);
            continue;
        }
        if (sourceLookup.notFound) {
            const pruneResult = await handleMissingSourceEvaluation({
                client: supabase,
                task,
                sCode,
                isDryRun
            });
            if (pruneResult.pruned) orphansPruned++;
            continue;
        }
        const sourceProfile = sourceLookup.profile;

        const isIwfUsawPair = (sCode === 'IWF' && tCode === 'USAW') || (sCode === 'USAW' && tCode === 'IWF');
        let sourceMeetResults = [];

        if (isIwfUsawPair) {
            sourceMeetResults = await fetchSourceMeetResultsForPhysics(sCode, sourceProfile.id);
            const totals = sourceMeetResults
                .map(r => parseFloat(r.total))
                .filter(t => !isNaN(t) && t > 0);
            sourceProfile.historical_totals = totals;
            sourceProfile.best_total = totals.length > 0 ? Math.max(...totals) : null;
        } else {
            await hydrateTotals(sCode, sourceProfile);
        }

        const genderKey = sourceProfile.gender ? sourceProfile.gender.trim().toUpperCase() : null;
        const birthYearKey = sourceProfile.birth_year ? parseInt(sourceProfile.birth_year, 10) : null;
        const cohortKey = genderKey && birthYearKey ? `${genderKey}_${birthYearKey}` : `${genderKey || 'NULL'}_${birthYearKey || 'NULL'}`;

        // Collect all qualifying candidates (>= 60) keyed by target candidate ID
        const qualifyingById = new Map();
        const TIER_RANK = {
            EXACT_ORDERED: 6,
            EXACT_SET_REORDERED: 5,
            TOKEN_SUBSET: 4,
            FUZZY_EXACT_OR_SUBSET: 3,
            PARTIAL_OVERLAP_NON_SUBSET: 2,
            SINGLE_SURNAME_ONLY: 1,
            BLACKLISTED: 0,
            NONE: 0
        };
        let nameOverlapCount = 0;
        let closestRejected = null;
        const recordRejectedNearMiss = (candidate, result, quickNameTier = null) => {
            if (!candidate || candidate.id == null || !result || result.score >= 60) return;
            const tier = result.matchTier && result.matchTier !== 'NONE' ? result.matchTier : (quickNameTier || 'NONE');
            const rank = TIER_RANK[tier] || 0;
            const prevRank = closestRejected ? (TIER_RANK[closestRejected.tier] || 0) : -1;
            if (!closestRejected || rank > prevRank || (rank === prevRank && result.score > closestRejected.result.score)) {
                closestRejected = { candidate, result, tier };
            }
        };
        const recordCandidateResult = (candidate, result, quickNameTier = null) => {
            if (!candidate || candidate.id == null || !result) return;
            if (result.score < 60) {
                recordRejectedNearMiss(candidate, result, quickNameTier);
                return;
            }
            const cid = parseInt(candidate.id, 10);
            const existing = qualifyingById.get(cid);
            if (!existing || result.score > existing.result.score || (result.score === existing.result.score && result.status === 'MATCHED' && existing.result.status !== 'MATCHED')) {
                qualifyingById.set(cid, { candidate, result });
            }
        };

        // --- STEP A: Direct Manual Whitelist Resolution (bypasses cohort & name pre-screens) ---
        const whitelistedTargetIds = getWhitelistedTargetIds(sCode, sourceProfile.id, tCode);
        for (const targetId of whitelistedTargetIds) {
            if (sCode === tCode && targetId === sourceProfile.id) continue;
            if (rejectedCandidateIds.has(targetId)) continue;
            const targetProfile = await fetchAthleteProfileById(tCode, targetId);
            if (!targetProfile) continue;
            await hydrateTotals(tCode, targetProfile);
            const wlResult = evaluateCandidateMatch(sourceProfile, targetProfile, sCode, tCode);
            recordCandidateResult(targetProfile, wlResult);
        }

        // --- STEP B: Tier-1 Shared-Meet 6-Attempt Physics Pass (IWF <-> USAW) ---
        let sharedMeetsChecked = 0;
        if (isIwfUsawPair && sourceMeetResults.length > 0) {
            const meetLookup = sCode === 'IWF' ? iwfToUsawMeets : usawToIwfMeets;
            const mappedTargetMeetIds = new Set();
            for (const r of sourceMeetResults) {
                const smId = Number(sCode === 'IWF' ? r.db_meet_id : r.meet_id);
                const targets = meetLookup.get(smId);
                if (targets) {
                    for (const tmId of targets) mappedTargetMeetIds.add(tmId);
                }
            }
            sharedMeetsChecked = mappedTargetMeetIds.size;

            if (mappedTargetMeetIds.size > 0) {
                const targetResultsByAthlete = new Map();
                for (const tmId of mappedTargetMeetIds) {
                    const roster = await fetchMeetRosterCached(tCode, tmId, meetRosterCache);
                    for (const [candId, entry] of roster.entries()) {
                        if (rejectedCandidateIds.has(parseInt(candId, 10))) continue;
                        if (!targetResultsByAthlete.has(candId)) {
                            targetResultsByAthlete.set(candId, {
                                profile: entry.profile,
                                results: []
                            });
                        }
                        targetResultsByAthlete.get(candId).results.push(...entry.results);
                    }
                }

                for (const [, entry] of targetResultsByAthlete.entries()) {
                    const physicsResult = evaluateSharedMeetPhysics(
                        sourceProfile,
                        sourceMeetResults,
                        entry.profile,
                        entry.results,
                        meetLookup,
                        sCode,
                        tCode
                    );
                    if (physicsResult && physicsResult.score >= 60) {
                        recordCandidateResult(entry.profile, physicsResult);
                    }
                }
            }
        }

        // --- STEP C: Primary Exact Demographic Cohort Evaluation (Paginated fetchAll) ---
        let cohortCandidateCount = 0;
        if (genderKey && birthYearKey) {
            const targetCache = demographicCaches[tCode];
            let candidates = [];
            if (targetCache && targetCache.has(cohortKey)) {
                candidates = targetCache.get(cohortKey);
            } else {
                candidates = await fetchCohortCandidates(tCode, genderKey, birthYearKey);
                if (targetCache) targetCache.set(cohortKey, candidates);
            }

            if (sCode === tCode) {
                candidates = candidates.filter(c => c.id !== sourceProfile.id);
            }
            cohortCandidateCount = candidates.length;

            for (const candidate of candidates) {
                if (rejectedCandidateIds.has(parseInt(candidate.id, 10))) {
                    if (isVerbose) {
                        console.log(`     ⏭️ Skipping candidate [${tCode}:${candidate.id}] "${candidate.name}" (in rejected_candidate_ids)`);
                    }
                    continue;
                }

                // Pre-screen name tier before hydrating totals
                const quickName = analyzeNameMatch(sourceProfile.name, candidate.name);
                if (quickName.tier === 'NONE') continue;
                nameOverlapCount++;

                await hydrateTotals(tCode, candidate);

                const result = evaluateCandidateMatch(sourceProfile, candidate, sCode, tCode);
                recordCandidateResult(candidate, result, quickName.tier);
            }
        }

        // --- STEP D: Bounded Bad or Missing Birth-Year Fallback (+/-2 years or NULL, Review-Only) ---
        let fallbackExactHits = 0;
        const hasMatchedCandidate = Array.from(qualifyingById.values()).some(x => x.result.status === 'MATCHED');
        if (!hasMatchedCandidate && genderKey) {
            const fallbackCandidates = await fetchBirthYearFallbackCandidates(tCode, genderKey, birthYearKey, sourceProfile.name);
            for (const candidate of fallbackCandidates) {
                if (sCode === tCode && candidate.id === sourceProfile.id) continue;
                const cid = parseInt(candidate.id, 10);
                if (rejectedCandidateIds.has(cid) || qualifyingById.has(cid)) continue;

                const quickName = analyzeNameMatch(sourceProfile.name, candidate.name);
                if (quickName.tier !== 'EXACT_ORDERED' && quickName.tier !== 'EXACT_SET_REORDERED') continue;
                fallbackExactHits++;

                await hydrateTotals(tCode, candidate);

                const fbResult = evaluateCandidateMatch(sourceProfile, candidate, sCode, tCode, {
                    allowBirthYearFallback: true
                });
                recordCandidateResult(candidate, fbResult, quickName.tier);
            }
        }

        // --- STEP E: Multi-Candidate Tie Guard & Outcome Routing ---
        // Collapse intra-cluster duplicates so matching already-linked {A, B} counts as 1 cluster candidate.
        const qualifyingList = dedupeCandidatesByComponent(
            Array.from(qualifyingById.values()),
            tCode,
            aliasComponents
        );

        const autoLinkCandidates = qualifyingList.filter(x => x.result.status === 'MATCHED');

        // For intra-OWLCMS (OWLCMS -> OWLCMS), athletes who competed in 3+ meets without a
        // shared membership number legitimately have 2+ qualifying >=80% duplicate profiles.
        // Auto-link all of them when homonym-safety checks pass (no conflicting real DOB,
        // no shared meet_id); otherwise fall through to REVIEW_NEEDED.
        let intraOwlcmsSafety = null;
        if (sCode === 'OWLCMS' && tCode === 'OWLCMS' && autoLinkCandidates.length >= 2) {
            intraOwlcmsSafety = await checkIntraOwlcmsMultiMatchSafety(
                supabase,
                sourceProfile.id,
                autoLinkCandidates.map(x => x.candidate.id)
            );
        }

        if (autoLinkCandidates.length === 1 || (intraOwlcmsSafety && intraOwlcmsSafety.safe)) {
            const winner = autoLinkCandidates[0];
            const bestCandidate = winner.candidate;
            const bestScore = winner.result.score;
            const isIntraMultiDup = autoLinkCandidates.length >= 2 && sCode === 'OWLCMS' && tCode === 'OWLCMS';
            const bestBreakdown = isIntraMultiDup
                ? [
                    ...winner.result.breakdown,
                    `Intra-OWLCMS multi-duplicate auto-link (${autoLinkCandidates.length} exact-match profiles verified: no conflicting birth dates or shared meets)`
                ]
                : winner.result.breakdown;
            const additionalCandidates = qualifyingList
                .slice(1, 6)
                .map(x => ({
                    id: x.candidate.id,
                    name: x.candidate.name,
                    birth_year: x.candidate.birth_year,
                    country: x.candidate.country || x.candidate.country_code || null,
                    score: x.result.score,
                    match_tier: x.result.matchTier,
                    breakdown: x.result.breakdown
                }));

            const targetsToLink = isIntraMultiDup ? autoLinkCandidates : [winner];
            const aliasKey = makeExistingAliasKey(sCode, sourceProfile.id, tCode, bestCandidate.id);
            const alreadyLinked = aliasKey ? existingAliasesSet.has(aliasKey) : false;

            console.log(`  🎯 MATCH: [${sCode}:${sourceProfile.id}] "${sourceProfile.name}" ── [${tCode}:${bestCandidate.id}] "${bestCandidate.name}"${isIntraMultiDup ? ` (+${autoLinkCandidates.length - 1} more duplicate profiles)` : ''} (Score: ${bestScore}${alreadyLinked ? ' | already linked' : ''})`);
            console.log(`     Evidence: ${bestBreakdown.join(', ')}`);

            if (!isDryRun) {
                let aliasInsertFailed = false;
                for (const targetEntry of targetsToLink) {
                    const targetCand = targetEntry.candidate;
                    const tKey = makeExistingAliasKey(sCode, sourceProfile.id, tCode, targetCand.id);
                    if (tKey && existingAliasesSet.has(tKey)) continue;

                    const aliasPayload = {
                        match_confidence: targetEntry.result.score,
                        manual_override: targetEntry.result.breakdown.includes('Candidate explicitly whitelisted in shared mappings')
                    };

                    if (sCode === 'IWF' && tCode === 'USAW') {
                        aliasPayload.iwf_db_lifter_id = sourceProfile.id;
                        aliasPayload.usaw_lifter_id = targetCand.id;
                    } else if (sCode === 'USAW' && tCode === 'IWF') {
                        aliasPayload.usaw_lifter_id = sourceProfile.id;
                        aliasPayload.iwf_db_lifter_id = targetCand.id;
                    } else if (sCode === 'USAW' && tCode === 'OWLCMS') {
                        aliasPayload.usaw_lifter_id = sourceProfile.id;
                        aliasPayload.owlcms_lifter_id = targetCand.id;
                    } else if (sCode === 'OWLCMS' && tCode === 'USAW') {
                        aliasPayload.owlcms_lifter_id = sourceProfile.id;
                        aliasPayload.usaw_lifter_id = targetCand.id;
                    } else if (sCode === 'IWF' && tCode === 'OWLCMS') {
                        aliasPayload.iwf_db_lifter_id = sourceProfile.id;
                        aliasPayload.owlcms_lifter_id = targetCand.id;
                    } else if (sCode === 'OWLCMS' && tCode === 'IWF') {
                        aliasPayload.owlcms_lifter_id = sourceProfile.id;
                        aliasPayload.iwf_db_lifter_id = targetCand.id;
                    } else if (sCode === 'IWF' && tCode === 'IWF') {
                        aliasPayload.iwf_db_lifter_id = Math.min(sourceProfile.id, targetCand.id);
                        aliasPayload.iwf_db_lifter_id_2 = Math.max(sourceProfile.id, targetCand.id);
                    } else if (sCode === 'OWLCMS' && tCode === 'OWLCMS') {
                        aliasPayload.owlcms_lifter_id = Math.min(sourceProfile.id, targetCand.id);
                        aliasPayload.owlcms_lifter_id_2 = Math.max(sourceProfile.id, targetCand.id);
                    }

                    const aliasResult = await insertAlias(supabase, aliasPayload);
                    if (!aliasResult.inserted && !aliasResult.alreadyExists) {
                        console.error(`    ⚠️ Alias was not inserted: ${aliasResult.error?.message || 'blocked by an alias guard'}. Evaluation remains unchanged.`);
                        aliasInsertFailed = true;
                        break;
                    }
                    if (tKey) existingAliasesSet.add(tKey);
                    aliasComponents.union(
                        makeNodeKey(sCode, sourceProfile.id),
                        makeNodeKey(tCode, targetCand.id)
                    );
                }
                if (aliasInsertFailed) continue;

                const updated = await updateEvaluationIfUnchanged(supabase, task, {
                        status: 'MATCHED',
                        target_athlete_id: bestCandidate.id,
                        confidence_score: bestScore,
                        algorithm_version: ALGORITHM_VERSION,
                        evidence_breakdown: mergeEvidenceBreakdown(task.evidence_breakdown, {
                            source: sourceProfile,
                            target: bestCandidate,
                            score: bestScore,
                            breakdown: bestBreakdown,
                            match_tier: isIntraMultiDup ? 'INTRA_OWLCMS_MULTI_DUPLICATE' : winner.result.matchTier,
                            candidate_count: qualifyingList.length,
                            ...(isIntraMultiDup ? { linked_duplicate_ids: autoLinkCandidates.map(x => x.candidate.id) } : {}),
                            additional_candidates: additionalCandidates,
                            cohort: cohortKey
                        }, rejectedCandidateIds),
                        evaluated_at: new Date().toISOString()
                    });
                if (!updated) {
                    console.warn(`  ⚠️ Evaluation ${task.evaluation_id} changed during processing; preserving its current state.`);
                    continue;
                }
            }
            matchedCount++;
        } else if (qualifyingList.length >= 1) {
            const top = qualifyingList[0];
            const isMultiCandidateTie = autoLinkCandidates.length >= 2;
            const reviewScore = isMultiCandidateTie ? 79 : top.result.score;
            const reviewBreakdown = isMultiCandidateTie
                ? [
                    ...top.result.breakdown,
                    intraOwlcmsSafety && intraOwlcmsSafety.reason
                        ? `Multi-candidate tie (${autoLinkCandidates.length} qualifying targets >= 80%): ${intraOwlcmsSafety.reason}`
                        : `Multi-candidate tie (${autoLinkCandidates.length} qualifying targets >= 80%): routed to manual review to distinguish duplicate profiles from homonyms`
                ]
                : top.result.breakdown;

            const additionalCandidates = qualifyingList
                .slice(1, 10)
                .map(x => ({
                    id: x.candidate.id,
                    name: x.candidate.name,
                    birth_year: x.candidate.birth_year,
                    country: x.candidate.country || x.candidate.country_code || null,
                    score: x.result.score,
                    match_tier: x.result.matchTier,
                    breakdown: x.result.breakdown
                }));

            console.log(`  ⚠️ REVIEW: [${sCode}:${sourceProfile.id}] "${sourceProfile.name}" ── [${tCode}:${top.candidate.id}] "${top.candidate.name}" (Score: ${reviewScore}${isMultiCandidateTie ? ` | ${autoLinkCandidates.length} tied candidates` : ''})`);
            console.log(`     Evidence: ${reviewBreakdown.join(', ')}`);

            if (!isDryRun) {
                const updated = await updateEvaluationIfUnchanged(supabase, task, {
                        status: 'REVIEW_NEEDED',
                        target_athlete_id: top.candidate.id,
                        confidence_score: reviewScore,
                        algorithm_version: ALGORITHM_VERSION,
                        evidence_breakdown: mergeEvidenceBreakdown(task.evidence_breakdown, {
                            source: sourceProfile,
                            target: top.candidate,
                            score: reviewScore,
                            breakdown: reviewBreakdown,
                            match_tier: isMultiCandidateTie ? 'MULTI_CANDIDATE_TIE' : top.result.matchTier,
                            candidate_count: qualifyingList.length,
                            additional_candidates: additionalCandidates,
                            cohort: cohortKey
                        }, rejectedCandidateIds),
                        evaluated_at: new Date().toISOString()
                    });
                if (!updated) {
                    console.warn(`  ⚠️ Evaluation ${task.evaluation_id} changed during processing; preserving its current state.`);
                    continue;
                }
            }
            reviewNeededCount++;
        } else {
            const reason = !genderKey
                ? 'Missing biographical demographic anchor (gender)'
                : (!birthYearKey
                    ? 'Missing birth_year with no exact-name fallback candidate found'
                    : (cohortCandidateCount === 0
                        ? 'Demographic cohort empty and no +/-2 year exact-name fallback found'
                        : 'No candidate reached review threshold (>= 60) under strict v3.0 policy'));

            const sCountryDisplay = sourceProfile.country || sourceProfile.country_code || 'N/A';
            const sTotalDisplay = sourceProfile.best_total != null ? `${sourceProfile.best_total}kg` : 'no total';
            console.log(`  ⚪ ISOLATED: [${sCode}:${sourceProfile.id}] "${sourceProfile.name}" (${genderKey || '?'}, ${birthYearKey || '?'}, ${sCountryDisplay}, Best: ${sTotalDisplay}) -> [${tCode}]`);

            const checks = [];
            if (isIwfUsawPair) {
                checks.push(`Shared mapped meets = ${sharedMeetsChecked}`);
            }
            if (genderKey && birthYearKey) {
                checks.push(`Exact (${genderKey}, ${birthYearKey}) cohort = ${cohortCandidateCount} (${nameOverlapCount} name overlaps)`);
                checks.push(`Birth-year fallback (${birthYearKey - 2}-${birthYearKey + 2}/NULL) = ${fallbackExactHits} exact-name hits`);
            } else if (genderKey) {
                checks.push(`Missing birth year -> any-year exact-name fallback = ${fallbackExactHits} exact-name hits`);
            } else {
                checks.push(reason);
            }
            console.log(`     Checked: ${checks.join(' | ')}`);

            if (closestRejected) {
                const rc = closestRejected.candidate;
                const rr = closestRejected.result;
                const rCountry = rc.country || rc.country_code || 'N/A';
                const rTotal = rc.best_total != null ? `${rc.best_total}kg` : 'no total';
                const rejectNote = (rr.breakdown && rr.breakdown.length > 0)
                    ? rr.breakdown[rr.breakdown.length - 1]
                    : (rr.verdict || 'Below review threshold');
                console.log(`     Closest rejected: [${tCode}:${rc.id}] "${rc.name}" (${rc.birth_year || '?'}, ${rCountry}, Best: ${rTotal}) [${closestRejected.tier}] — ${rejectNote}`);
            }
            if (!isDryRun) {
                const updated = await updateEvaluationIfUnchanged(supabase, task, {
                        status: 'VETTED_ISOLATED',
                        confidence_score: 0,
                        algorithm_version: ALGORITHM_VERSION,
                        evidence_breakdown: mergeEvidenceBreakdown(task.evidence_breakdown, {
                            reason,
                            highest_score: 0,
                            cohort: cohortKey,
                            candidates_checked: cohortCandidateCount
                        }, rejectedCandidateIds),
                        evaluated_at: new Date().toISOString()
                    });
                if (!updated) {
                    console.warn(`  ⚠️ Evaluation ${task.evaluation_id} changed during processing; preserving its current state.`);
                    continue;
                }
            }
            isolatedCount++;
        }
    }

    const summary = {
        evaluationsProcessed: tasks.length,
        matchedCount,
        reviewNeededCount,
        isolatedCount,
        orphansPruned,
        isDryRun,
        isReEvaluate,
        executionTimeMs: Date.now() - startTime
    };

    console.log(`\n[ATHLETE LINKING EVALUATOR] Run Complete (${ALGORITHM_VERSION}):`);
    console.log(`  Evaluations Processed: ${summary.evaluationsProcessed}`);
    console.log(`  Matches Formed:        ${summary.matchedCount}`);
    console.log(`  Staged for Review:     ${summary.reviewNeededCount}`);
    console.log(`  Vetted Isolated:       ${summary.isolatedCount}`);
    console.log(`  Orphans Pruned:        ${summary.orphansPruned}`);
    console.log(`  Execution Time:        ${summary.executionTimeMs}ms\n`);

    console.log('__ATHLETE_EVALUATOR_SUMMARY_JSON__:' + JSON.stringify(summary));
    process.exit(0);
}

if (require.main === module) {
    main().catch(err => {
        console.error('Fatal Evaluator Exception:', err);
        process.exit(1);
    });
}

module.exports = {
    lookupAthleteProfileById,
    handleMissingSourceEvaluation,
    mapRawRowToProfile,
    shouldSkipBroadBlacklist,
    buildRejectedAliasLookup,
    buildAliasComponentIndex,
    dedupeCandidatesByComponent,
    mergeEvidenceBreakdown,
    insertAlias,
    updateEvaluationIfUnchanged
};
