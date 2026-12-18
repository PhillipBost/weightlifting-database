/**
 * Pure OWLCMS Administrative Review Diff & Mutation Builder
 *
 * Zero database or storage side effects. Safe for dry runs and preview endpoints.
 * Produces 5 distinct buckets:
 *   1. metadataBackfills  - genuinely missing lifter/result metadata fields
 *   2. resultCorrections  - changed attempts, totals, bodyweight, category, eligibility
 *   3. addedAthletes      - athletes in proposed export absent from existing meet
 *   4. ambiguousMatches   - athletes matching >1 existing result (requires admin disambiguation)
 *   5. omissions          - athletes in existing meet absent from proposed export (never deleted)
 */

const {
    normalizeDate,
    normalizeAttempt,
    calculateSha256,
    normalizeAthleteNameForMatch,
    isCompatibleAthleteName,
    resolveOwlcmsCountryCode
} = require('../owlcms-importer.js');

const RESULT_DIFF_FIELDS = [
    'category',
    'body_weight_kg',
    'scale_weight_kg',
    'session_name',
    'snatch_1',
    'snatch_2',
    'snatch_3',
    'best_snatch',
    'cj_1',
    'cj_2',
    'cj_3',
    'best_cj',
    'total',
    'eligible_for_individual_ranking',
    'ranking_status_reason'
];

function normalizeNum(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isNaN(n) ? null : n;
}

function valuesEqual(a, b) {
    if (a === b) return true;
    if ((a === null || a === undefined || a === '') && (b === null || b === undefined || b === '')) {
        return true;
    }
    if (typeof a === 'number' || typeof b === 'number') {
        const na = normalizeNum(a);
        const nb = normalizeNum(b);
        return na !== null && nb !== null && na === nb;
    }
    return String(a).trim() === String(b).trim();
}

function buildTeamMap(payload) {
    const teamMap = new Map();
    const teams = Array.isArray(payload && payload.teams) ? payload.teams : [];
    for (const t of teams) {
        if (t && t.id !== undefined && t.name) {
            teamMap.set(String(t.id), String(t.name).trim());
            teamMap.set(Number(t.id), String(t.name).trim());
        }
    }
    return teamMap;
}

function resolveClubName(ath, teamMap) {
    let clubName = ath.club ? String(ath.club).trim() : null;
    if (clubName && /^-?\d+$/.test(clubName)) {
        clubName = teamMap.get(clubName) || teamMap.get(Number(clubName)) || null;
    }
    if (!clubName && ath.team !== undefined && ath.team !== null) {
        const mapped = teamMap.get(ath.team) || teamMap.get(String(ath.team));
        if (mapped) clubName = String(mapped).trim();
    }
    if (clubName && /^-?\d+$/.test(clubName)) {
        clubName = null;
    }
    return clubName || null;
}

function buildCategoryMap(payload) {
    const catMap = new Map();
    const categories = Array.isArray(payload && payload.categories) ? payload.categories : [];
    for (const c of categories) {
        if (!c) continue;
        const code = (c.code || c.categoryCode || c.name || '').toString().trim();
        if (!code) continue;
        if (c.id !== undefined && c.id !== null) {
            catMap.set(String(c.id), code);
            catMap.set(Number(c.id), code);
        }
        catMap.set(code, code);
    }
    return catMap;
}

function resolveCategory(ath, categoryMap) {
    const raw = ath.categoryCode ?? ath.category ?? ath.categoryId;
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
        const key = String(raw).trim();
        if (categoryMap && categoryMap.has(key)) return categoryMap.get(key);
        if (categoryMap && categoryMap.has(Number(key))) return categoryMap.get(Number(key));
        return key;
    }
    return 'OPEN';
}

function normalizeProposedAthlete(ath, index, teamMap, categoryMap) {
    const firstName = ath.firstName ? String(ath.firstName).trim() : '';
    const lastName = ath.lastName ? String(ath.lastName).trim() : '';
    const athleteName = `${firstName} ${lastName}`.trim() || 'Unknown Athlete';
    const gender = ath.gender ? String(ath.gender).trim().toUpperCase() : null;
    const exactBirthDate = normalizeDate(ath.isoBirthDate || ath.fullBirthDate || ath.birthDate);
    let birthYear = null;
    if (exactBirthDate) {
        birthYear = parseInt(exactBirthDate.split('-')[0], 10);
    } else if (ath.yearOfBirth || ath.birthYear) {
        birthYear = parseInt(ath.yearOfBirth || ath.birthYear, 10);
    }
    const membership = (ath.membership || ath.membershipNumber || '').toString().trim() || null;
    const clubName = resolveClubName(ath, teamMap);
    const countryCode = resolveOwlcmsCountryCode(ath, teamMap);
    const category = resolveCategory(ath, categoryMap);

    const snatch1 = normalizeAttempt(ath.snatch1ActualLift ?? ath.snatch1);
    const snatch2 = normalizeAttempt(ath.snatch2ActualLift ?? ath.snatch2);
    const snatch3 = normalizeAttempt(ath.snatch3ActualLift ?? ath.snatch3);
    const madeSnatches = [snatch1, snatch2, snatch3].filter(v => typeof v === 'number' && v > 0);
    const derivedBestSnatch = madeSnatches.length > 0 ? Math.max(...madeSnatches) : null;
    const bestSnatch = normalizeNum(ath.bestSnatch) ?? derivedBestSnatch;

    const cj1 = normalizeAttempt(ath.cleanJerk1ActualLift ?? ath.cj1 ?? ath.cleanJerk1);
    const cj2 = normalizeAttempt(ath.cleanJerk2ActualLift ?? ath.cj2 ?? ath.cleanJerk2);
    const cj3 = normalizeAttempt(ath.cleanJerk3ActualLift ?? ath.cj3 ?? ath.cleanJerk3);
    const madeCjs = [cj1, cj2, cj3].filter(v => typeof v === 'number' && v > 0);
    const derivedBestCj = madeCjs.length > 0 ? Math.max(...madeCjs) : null;
    const bestCj = normalizeNum(ath.bestCleanJerk ?? ath.bestCj) ?? derivedBestCj;

    const derivedTotal = (bestSnatch && bestSnatch > 0 && bestCj && bestCj > 0) ? bestSnatch + bestCj : 0;
    const explicitTotal = normalizeNum(ath.total);
    const total = explicitTotal !== null ? explicitTotal : (derivedTotal > 0 ? derivedTotal : null);

    const sessionName = (ath.sessionName || ath.sessionPattern)
        ? String(ath.sessionName || ath.sessionPattern).trim()
        : null;

    return {
        proposedKey: String(ath.key || ath.id || `ath_${index}`),
        athleteName,
        firstName,
        lastName,
        gender,
        birthYear: Number.isNaN(birthYear) ? null : birthYear,
        exactBirthDate,
        membership,
        clubName,
        countryCode,
        resultFields: {
            category,
            body_weight_kg: normalizeNum(ath.bodyWeight ?? ath.presumedBodyWeight),
            scale_weight_kg: normalizeNum(ath.scaleWeight),
            session_name: sessionName,
            snatch_1: snatch1,
            snatch_2: snatch2,
            snatch_3: snatch3,
            best_snatch: bestSnatch,
            cj_1: cj1,
            cj_2: cj2,
            cj_3: cj3,
            best_cj: bestCj,
            total,
            eligible_for_individual_ranking: ath.eligibleForIndividualRanking !== false,
            ranking_status_reason: ath.rankingStatusReason || null
        },
        participations: Array.isArray(ath.participations) ? ath.participations : [],
        rawPayload: ath
    };
}

function isTotalInconsistentWithAttempts(fields) {
    const madeSnatches = [fields.snatch_1, fields.snatch_2, fields.snatch_3].filter(v => typeof v === 'number' && v > 0);
    const madeCjs = [fields.cj_1, fields.cj_2, fields.cj_3].filter(v => typeof v === 'number' && v > 0);
    const calcSnatch = madeSnatches.length > 0 ? Math.max(...madeSnatches) : 0;
    const calcCj = madeCjs.length > 0 ? Math.max(...madeCjs) : 0;
    const expectedTotal = (calcSnatch > 0 && calcCj > 0) ? calcSnatch + calcCj : 0;
    const reportedTotal = typeof fields.total === 'number' ? fields.total : 0;
    return expectedTotal !== reportedTotal;
}

function matchProposedToExisting(proposed, existingEntries) {
    const targetNorm = normalizeAthleteNameForMatch(proposed.athleteName);

    // 1. Membership + demographics + compatible name
    if (proposed.membership && proposed.gender && proposed.birthYear) {
        const memMatches = existingEntries.filter(e =>
            e.lifter &&
            e.lifter.membership_number &&
            String(e.lifter.membership_number).trim() === proposed.membership &&
            String(e.lifter.gender || '').trim().toUpperCase() === proposed.gender &&
            Number(e.lifter.birth_year) === proposed.birthYear &&
            isCompatibleAthleteName(e.lifter.athlete_name || '', proposed.athleteName)
        );
        if (memMatches.length === 1) return { status: 'matched', matchType: 'membership', entry: memMatches[0] };
        if (memMatches.length > 1) return { status: 'ambiguous', candidates: memMatches };
    }

    // 2. Normalized name + demographics (gender, birth_year)
    const nameMatches = existingEntries.filter(e => {
        const existingName = (e.lifter && e.lifter.athlete_name) ||
            `${(e.result.raw_payload && e.result.raw_payload.firstName) || ''} ${(e.result.raw_payload && e.result.raw_payload.lastName) || ''}`.trim();
        if (normalizeAthleteNameForMatch(existingName) !== targetNorm) return false;
        if (proposed.gender && e.lifter && e.lifter.gender &&
            String(e.lifter.gender).trim().toUpperCase() !== proposed.gender) {
            return false;
        }
        if (proposed.birthYear && e.lifter && e.lifter.birth_year &&
            Number(e.lifter.birth_year) !== proposed.birthYear) {
            return false;
        }
        return true;
    });

    if (nameMatches.length === 1) {
        return { status: 'matched', matchType: 'name_demographics', entry: nameMatches[0] };
    }
    if (nameMatches.length > 1) {
        const byCategory = nameMatches.filter(e =>
            String(e.result.category || '').trim().toUpperCase() === proposed.resultFields.category.toUpperCase()
        );
        if (byCategory.length === 1) {
            return { status: 'matched', matchType: 'name_demographics_category', entry: byCategory[0] };
        }
        return { status: 'ambiguous', candidates: nameMatches };
    }

    return { status: 'unmatched' };
}

function diffLifterMetadata(existingLifter, proposed) {
    const fields = {};
    if (!existingLifter) return fields;

    const existingDob = existingLifter.exact_birth_date ? String(existingLifter.exact_birth_date) : null;
    if (proposed.exactBirthDate && !proposed.exactBirthDate.endsWith('-01-01') &&
        (!existingDob || existingDob.endsWith('-01-01'))) {
        fields.exact_birth_date = { from: existingDob, to: proposed.exactBirthDate };
    }
    if (!existingLifter.birth_year && proposed.birthYear) {
        fields.birth_year = { from: null, to: proposed.birthYear };
    }
    if (!existingLifter.membership_number && proposed.membership) {
        fields.membership_number = { from: null, to: proposed.membership };
    }
    if (!existingLifter.club_name && proposed.clubName) {
        fields.club_name = { from: null, to: proposed.clubName };
    }
    if (!existingLifter.country_code && proposed.countryCode) {
        fields.country_code = { from: null, to: proposed.countryCode };
    }
    return fields;
}

function diffResultFields(existingResult, proposedFields) {
    const changes = {};
    for (const field of RESULT_DIFF_FIELDS) {
        const before = existingResult[field] !== undefined ? existingResult[field] : null;
        const after = proposedFields[field] !== undefined ? proposedFields[field] : null;
        if (!valuesEqual(before, after)) {
            changes[field] = { from: before, to: after };
        }
    }
    return changes;
}

/**
 * Build a deterministic 5-bucket review preview and binding previewDigest.
 */
function buildReviewPreview({
    requestId,
    requestKind = 'revision',
    parentMeet,
    existingResults = [],
    existingLifters = [],
    proposedPayload,
    fileName = '',
    fileHash = ''
}) {
    const lifterMap = new Map();
    for (const l of existingLifters) {
        if (l && l.lifter_id !== undefined) lifterMap.set(l.lifter_id, l);
    }

    const existingEntries = existingResults.map(r => ({
        result: r,
        lifter: lifterMap.get(r.lifter_id) || null
    }));

    const teamMap = buildTeamMap(proposedPayload);
    const categoryMap = buildCategoryMap(proposedPayload);
    const rawAthletes = Array.isArray(proposedPayload && proposedPayload.athletes)
        ? proposedPayload.athletes
        : (Array.isArray(proposedPayload && proposedPayload.competitors) ? proposedPayload.competitors : []);

    const matchedResultIds = new Set();
    const metadataBackfills = [];
    const resultCorrections = [];
    const addedAthletes = [];
    const ambiguousMatches = [];

    for (let i = 0; i < rawAthletes.length; i++) {
        const proposed = normalizeProposedAthlete(rawAthletes[i], i, teamMap, categoryMap);
        const match = matchProposedToExisting(proposed, existingEntries);

        if (match.status === 'matched') {
            const { result, lifter } = match.entry;
            matchedResultIds.add(result.result_id);

            const lifterBackfills = diffLifterMetadata(lifter, proposed);
            if (Object.keys(lifterBackfills).length > 0) {
                metadataBackfills.push({
                    resultId: result.result_id,
                    lifterId: result.lifter_id,
                    athleteName: (lifter && lifter.athlete_name) || proposed.athleteName,
                    matchType: match.matchType,
                    fields: lifterBackfills
                });
            }

            const resultChanges = diffResultFields(result, proposed.resultFields);
            if (Object.keys(resultChanges).length > 0) {
                // If only missing category is being backfilled, classify under metadataBackfills too
                const keys = Object.keys(resultChanges);
                if (keys.length === 1 && keys[0] === 'category' && !result.category) {
                    metadataBackfills.push({
                        resultId: result.result_id,
                        lifterId: result.lifter_id,
                        athleteName: (lifter && lifter.athlete_name) || proposed.athleteName,
                        matchType: match.matchType,
                        resultCategoryBackfill: resultChanges.category
                    });
                } else {
                    resultCorrections.push({
                        resultId: result.result_id,
                        lifterId: result.lifter_id,
                        athleteName: (lifter && lifter.athlete_name) || proposed.athleteName,
                        category: proposed.resultFields.category,
                        matchType: match.matchType,
                        changes: resultChanges,
                        totalInconsistentWithAttempts: isTotalInconsistentWithAttempts(proposed.resultFields)
                    });
                }
            }
        } else if (match.status === 'ambiguous') {
            ambiguousMatches.push({
                proposedKey: proposed.proposedKey,
                athleteName: proposed.athleteName,
                category: proposed.resultFields.category,
                proposedResultFields: proposed.resultFields,
                candidateResults: match.candidates.map(c => ({
                    resultId: c.result.result_id,
                    lifterId: c.result.lifter_id,
                    athleteName: (c.lifter && c.lifter.athlete_name) || 'Unknown Athlete',
                    category: c.result.category,
                    total: c.result.total
                }))
            });
        } else {
            addedAthletes.push({
                proposedKey: proposed.proposedKey,
                athleteName: proposed.athleteName,
                gender: proposed.gender,
                birthYear: proposed.birthYear,
                membership: proposed.membership,
                category: proposed.resultFields.category,
                total: proposed.resultFields.total,
                totalInconsistentWithAttempts: isTotalInconsistentWithAttempts(proposed.resultFields),
                resultFields: proposed.resultFields,
                participations: proposed.participations,
                rawPayload: proposed.rawPayload
            });
        }
    }

    const omissions = existingEntries
        .filter(e => !matchedResultIds.has(e.result.result_id))
        .map(e => ({
            resultId: e.result.result_id,
            lifterId: e.result.lifter_id,
            athleteName: (e.lifter && e.lifter.athlete_name) || 'Unknown Athlete',
            category: e.result.category,
            total: e.result.total,
            note: 'Present in published meet, absent in upload. Will NOT be deleted.'
        }));

    const parentMeetId = parentMeet ? parentMeet.meet_id : null;
    const parentVersion = parentMeet && parentMeet.revision_version ? parentMeet.revision_version : 1;

    const summary = {
        metadataBackfills: metadataBackfills.length,
        resultCorrections: resultCorrections.length,
        addedAthletes: addedAthletes.length,
        ambiguousMatches: ambiguousMatches.length,
        omissions: omissions.length
    };

    const digestPayload = JSON.stringify({
        requestId: requestId || null,
        fileHash,
        parentMeetId,
        parentVersion,
        summary,
        metadataBackfills,
        resultCorrections,
        addedAthletes: addedAthletes.map(a => ({ proposedKey: a.proposedKey, resultFields: a.resultFields })),
        ambiguousMatches: ambiguousMatches.map(a => ({ proposedKey: a.proposedKey, candidates: a.candidateResults.map(c => c.resultId) })),
        omissions: omissions.map(o => o.resultId)
    });
    const previewDigest = calculateSha256(digestPayload);

    return {
        requestId: requestId || null,
        requestKind,
        parentMeetId,
        parentVersion,
        fileName,
        fileHash,
        previewDigest,
        summary,
        metadataBackfills,
        resultCorrections,
        addedAthletes,
        ambiguousMatches,
        omissions
    };
}

/**
 * Convert a reviewed preview + admin options + disambiguations into the
 * p_mutations JSONB payload for public.apply_owlcms_review_request().
 * Never emits deletions for omissions.
 */
function buildApplyMutations(preview, options = {}, resolutions = {}) {
    const {
        applyMetadataBackfills = true,
        applyResultCorrections = true,
        applyAddedAthletes = false
    } = options;

    // Enforce explicit disambiguation for all ambiguous matches
    const unresolved = (preview.ambiguousMatches || [])
        .filter(a => !resolutions || !resolutions[a.proposedKey])
        .map(a => a.proposedKey);

    if (unresolved.length > 0) {
        const err = new Error(`Unresolved ambiguous matches: ${unresolved.join(', ')}`);
        err.code = 'UNRESOLVED_AMBIGUITIES';
        err.unresolvedKeys = unresolved;
        throw err;
    }

    const lifter_updates = [];
    const result_updates = [];
    const result_inserts = [];

    if (applyMetadataBackfills) {
        for (const item of (preview.metadataBackfills || [])) {
            if (item.fields && Object.keys(item.fields).length > 0) {
                const fields = {};
                for (const [k, v] of Object.entries(item.fields)) {
                    fields[k] = v.to;
                }
                lifter_updates.push({ lifter_id: item.lifterId, fields });
            }
            if (item.resultCategoryBackfill) {
                result_updates.push({
                    result_id: item.resultId,
                    fields: { category: item.resultCategoryBackfill.to }
                });
            }
        }
    }

    if (applyResultCorrections) {
        for (const item of (preview.resultCorrections || [])) {
            const fields = {};
            for (const [k, v] of Object.entries(item.changes || {})) {
                fields[k] = v.to;
            }
            if (Object.keys(fields).length > 0) {
                result_updates.push({ result_id: item.resultId, fields });
            }
        }
    }

    if (applyAddedAthletes) {
        for (const item of (preview.addedAthletes || [])) {
            const res = resolutions && resolutions[item.proposedKey];
            if (res && res.mode === 'map_lifter' && res.lifterId) {
                result_inserts.push({
                    lifter_id: res.lifterId,
                    ...item.resultFields,
                    participations: item.participations,
                    raw_payload: item.rawPayload
                });
            }
        }
    }

    // Apply explicitly disambiguated ambiguous matches
    for (const amb of (preview.ambiguousMatches || [])) {
        const res = resolutions[amb.proposedKey];
        if (res && res.mode === 'map_result' && res.resultId && applyResultCorrections) {
            result_updates.push({
                result_id: res.resultId,
                fields: amb.proposedResultFields
            });
        }
    }

    return {
        lifter_updates,
        result_updates,
        result_inserts
    };
}

module.exports = {
    buildReviewPreview,
    buildApplyMutations,
    isTotalInconsistentWithAttempts,
    RESULT_DIFF_FIELDS
};
