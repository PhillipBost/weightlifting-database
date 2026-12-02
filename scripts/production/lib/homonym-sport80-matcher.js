/**
 * Pure-logic Sport80 Homonym Reconciliation Matcher
 *
 * Reconciles database scorecards (usaw_meet_results) for a homonym athlete name
 * against scraped Sport80 member-page meet histories for all sibling profiles.
 *
 * Strictly read-only and side-effect-free for deterministic Jest unit testing.
 */

const VERIFICATION_VERSION = 'v1.0-sport80-member-verifier';

function normalizeMeetName(name) {
    if (!name || typeof name !== 'string') return '';
    return name
        .toLowerCase()
        .replace(/[–—]/g, '-')
        .replace(/[‘’`]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/\s+/g, ' ')
        .trim();
}

function stripMeetPunctuation(name) {
    return normalizeMeetName(name)
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function meetNamesMatch(dbMeetName, sport80MeetName) {
    const a = normalizeMeetName(dbMeetName);
    const b = normalizeMeetName(sport80MeetName);
    if (!a || !b) return false;
    if (a === b) return true;
    const pa = stripMeetPunctuation(a);
    const pb = stripMeetPunctuation(b);
    return Boolean(pa && pb && pa === pb);
}

function parseDateMs(raw) {
    if (!raw) return null;
    if (raw instanceof Date) {
        return isNaN(raw.getTime()) ? null : Date.UTC(raw.getUTCFullYear(), raw.getUTCMonth(), raw.getUTCDate());
    }
    const s = String(raw).trim();
    if (!s) return null;

    // YYYY-MM-DD
    const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) {
        return Date.UTC(parseInt(iso[1], 10), parseInt(iso[2], 10) - 1, parseInt(iso[3], 10));
    }
    // MM/DD/YYYY
    const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (mdy) {
        return Date.UTC(parseInt(mdy[3], 10), parseInt(mdy[1], 10) - 1, parseInt(mdy[2], 10));
    }
    const parsed = new Date(s);
    if (isNaN(parsed.getTime())) return null;
    return Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
}

function datesMatch(dbDate, sport80Date, meetName = '') {
    if (!dbDate || !sport80Date) return false;
    const msA = parseDateMs(dbDate);
    const msB = parseDateMs(sport80Date);
    if (msA === null || msB === null) {
        return String(dbDate).trim() === String(sport80Date).trim();
    }
    const diffDays = Math.abs(msA - msB) / (1000 * 60 * 60 * 24);
    const isOnlineQualifier = String(meetName || '').toLowerCase().includes('online qualifier');
    const allowedDays = isOnlineQualifier ? 30 : 14;
    return diffDays <= allowedDays;
}

/**
 * Extract canonical weight-class token (e.g. "81", "+81", "+109", "64") from either
 * a plain DB weight_class ("81kg", "+109", "87+") or a Sport80 category label
 * ("Open Women's +81kg", "Youth 13U Men's 49kg", "Masters Men (40-44) 89 kg").
 * Boundary-safe so "81" never matches "181" or "+81", and age-group numbers are ignored.
 */
function extractWeightClassToken(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s || /^unknown$/i.test(s) || s === '-') return null;

    // 1. Plus / super-heavyweight class with optional kg ("+81kg", "81+ kg", "+109", "87+")
    const plusMatch = s.match(/(?:^|[^\d+])(?:\+\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*\+)(?:\s*kg)?(?=$|[^\d+])/i);
    if (plusMatch) {
        const num = plusMatch[1] || plusMatch[2];
        return `+${parseFloat(num)}`;
    }

    // 2. Explicit "<num> kg" or "<num>kg"
    const kgMatch = s.match(/(?:^|[^\d+])(\d+(?:\.\d+)?)\s*kg\b/i);
    if (kgMatch) {
        return `${parseFloat(kgMatch[1])}`;
    }

    // 3. Plain standalone numeric weight class ("81", "64")
    const plainMatch = s.match(/^\s*(\d+(?:\.\d+)?)\s*$/);
    if (plainMatch) {
        return `${parseFloat(plainMatch[1])}`;
    }

    return null;
}

function weightClassesMatch(dbWeightClass, sport80Category) {
    const dbTok = extractWeightClassToken(dbWeightClass);
    const s80Tok = extractWeightClassToken(sport80Category);
    if (!dbTok || !s80Tok) return true;
    return dbTok === s80Tok;
}

function parseNum(val) {
    if (val === null || val === undefined || val === '' || val === '---') return null;
    const n = parseFloat(val);
    return Number.isFinite(n) ? n : null;
}

function getScorecardCandidateDates(scorecard) {
    if (!scorecard) return [];
    const seen = new Set();
    const dates = [];
    for (const raw of [scorecard.result_date, scorecard.meet_date, scorecard.date]) {
        if (raw === null || raw === undefined) continue;
        const trimmed = String(raw).trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        dates.push(raw);
    }
    return dates;
}

function doesScorecardMatchSport80Row(scorecard, s80Row) {
    if (!scorecard || !s80Row) return false;

    if (!meetNamesMatch(scorecard.meet_name, s80Row.name)) return false;
    const candidateDates = getScorecardCandidateDates(scorecard);
    if (candidateDates.length === 0) return false;
    if (!candidateDates.some(d => datesMatch(d, s80Row.date, scorecard.meet_name))) return false;
    if (!weightClassesMatch(scorecard.weight_class, s80Row.category)) return false;

    const dbTotal = parseNum(scorecard.total);
    const s80Total = parseNum(s80Row.total);
    if (dbTotal !== null && s80Total !== null && Math.abs(dbTotal - s80Total) > 0.1) {
        return false;
    }

    const dbSnatch = parseNum(scorecard.best_snatch);
    const s80Snatch = parseNum(s80Row.snatch ?? s80Row.best_snatch);
    if (dbSnatch !== null && s80Snatch !== null && Math.abs(dbSnatch - s80Snatch) > 0.1) {
        return false;
    }

    const dbCj = parseNum(scorecard.best_cj);
    const s80Cj = parseNum(s80Row.cj ?? s80Row.best_cj);
    if (dbCj !== null && s80Cj !== null && Math.abs(dbCj - s80Cj) > 0.1) {
        return false;
    }

    const dbBw = parseNum(scorecard.body_weight_kg);
    const s80Bw = parseNum(s80Row.bodyweight ?? s80Row.body_weight_kg);
    if (dbBw !== null && s80Bw !== null && Math.abs(dbBw - s80Bw) > 0.25) {
        return false;
    }

    return true;
}

/**
 * Reconcile all DB scorecards for a pending homonym_split ticket against scraped Sport80 histories.
 *
 * @param {Object} params
 * @param {Array<Object>} params.siblings - All usaw_lifters sibling rows ({ lifter_id, athlete_name, membership_number, internal_id })
 * @param {Array<Object>} params.scorecards - All usaw_meet_results rows across sibling lifter_ids
 * @param {Map<string, Object>|Object} params.sport80HistoriesByInternalId - Map keyed by String(internal_id)
 * @param {Object} [params.existingSplitPlan] - Existing evidence.split_plan to preserve & annotate
 * @param {string} [params.verifiedAt] - ISO timestamp
 * @returns {{ verification: Object, updatedSplitPlan: Object }}
 */
function reconcileHomonymTicket({
    siblings = [],
    scorecards = [],
    sport80HistoriesByInternalId = new Map(),
    existingSplitPlan = null,
    verifiedAt = new Date().toISOString()
}) {
    const getHistory = (internalId) => {
        if (internalId === null || internalId === undefined || internalId === '') return null;
        const key = String(internalId);
        if (sport80HistoriesByInternalId instanceof Map) {
            return sport80HistoriesByInternalId.get(key) || null;
        }
        return sport80HistoriesByInternalId[key] || null;
    };

    const siblingSummaries = siblings.map(s => {
        const hasInternalId = s.internal_id !== null && s.internal_id !== undefined && String(s.internal_id).trim() !== '';
        const history = hasInternalId ? getHistory(s.internal_id) : null;
        const scrapeStatus = !hasInternalId
            ? 'MISSING_INTERNAL_ID'
            : (history && history.scrape_status === 'OK' ? 'OK' : 'ERROR');

        return {
            lifter_id: s.lifter_id,
            athlete_name: s.athlete_name || null,
            membership_number: s.membership_number ? String(s.membership_number).trim() : null,
            internal_id: hasInternalId ? parseInt(s.internal_id, 10) : null,
            member_url: hasInternalId
                ? `https://usaweightlifting.sport80.com/public/rankings/member/${s.internal_id}`
                : null,
            scrape_status: scrapeStatus,
            scrape_error: history?.error || null,
            sport80_meet_count: scrapeStatus === 'OK' ? (history.meets || []).length : 0,
            scraped_gender: history?.scraped_gender || null,
            scraped_membership_number: history?.scraped_membership_number || null,
            _meets: scrapeStatus === 'OK' ? (history.meets || []) : []
        };
    });

    const scrapedOkSiblings = siblingSummaries.filter(s => s.scrape_status === 'OK');

    let uniqueMatches = 0;
    let alreadyCorrect = 0;
    const reassignments = [];
    const ambiguousScorecards = [];
    const unmatchedScorecards = [];
    const verifiedByResultId = new Map();
    const verifiedByMeetDate = new Map();

    for (const card of scorecards) {
        const matches = [];
        for (const sib of scrapedOkSiblings) {
            const matchedRow = sib._meets.find(row => doesScorecardMatchSport80Row(card, row));
            if (matchedRow) {
                matches.push({ sibling: sib, row: matchedRow });
            }
        }

        if (matches.length === 1) {
            uniqueMatches++;
            const { sibling, row } = matches[0];
            verifiedByResultId.set(card.result_id, sibling);
            if (card.meet_id != null) {
                verifiedByMeetDate.set(`${card.meet_id}|${card.date || ''}`, sibling);
                for (const d of getScorecardCandidateDates(card)) {
                    verifiedByMeetDate.set(`${card.meet_id}|${String(d).trim()}`, sibling);
                }
            }

            if (Number(sibling.lifter_id) === Number(card.lifter_id)) {
                alreadyCorrect++;
            } else {
                reassignments.push({
                    result_id: card.result_id,
                    meet_id: card.meet_id,
                    meet_name: card.meet_name || null,
                    date: card.date || null,
                    weight_class: card.weight_class || null,
                    total: card.total != null ? String(card.total) : null,
                    from_lifter_id: card.lifter_id,
                    to_lifter_id: sibling.lifter_id,
                    to_internal_id: sibling.internal_id,
                    to_membership_number: sibling.membership_number || sibling.scraped_membership_number || null,
                    matched_sport80_row: {
                        name: row.name || null,
                        date: row.date || null,
                        category: row.category || null,
                        total: row.total ?? null
                    }
                });
            }
        } else if (matches.length >= 2) {
            ambiguousScorecards.push({
                result_id: card.result_id,
                meet_id: card.meet_id,
                meet_name: card.meet_name || null,
                date: card.date || null,
                weight_class: card.weight_class || null,
                total: card.total != null ? String(card.total) : null,
                current_lifter_id: card.lifter_id,
                candidate_lifter_ids: matches.map(m => m.sibling.lifter_id),
                candidate_internal_ids: matches.map(m => m.sibling.internal_id)
            });
        } else {
            unmatchedScorecards.push({
                result_id: card.result_id,
                meet_id: card.meet_id,
                meet_name: card.meet_name || null,
                date: card.date || null,
                weight_class: card.weight_class || null,
                total: card.total != null ? String(card.total) : null,
                current_lifter_id: card.lifter_id
            });
        }
    }

    const hasScrapeError = siblingSummaries.some(s => s.scrape_status === 'ERROR');
    const hasMissingInternalId = siblingSummaries.some(s => s.scrape_status === 'MISSING_INTERNAL_ID');

    let status;
    let batchApprovable = false;

    if (hasScrapeError) {
        status = 'SCRAPE_ERROR';
        batchApprovable = false;
    } else if (ambiguousScorecards.length === 0 && unmatchedScorecards.length === 0) {
        status = reassignments.length === 0 ? 'VERIFIED_NO_CHANGES_NEEDED' : 'VERIFIED_COMPLETE';
        batchApprovable = true;
    } else if (hasMissingInternalId) {
        status = 'MISSING_INTERNAL_IDS';
        batchApprovable = false;
    } else {
        status = 'PARTIAL';
        batchApprovable = false;
    }

    // Strip internal _meets array before persisting to JSONB
    const cleanSiblings = siblingSummaries.map(({ _meets, ...rest }) => rest);

    const verification = {
        version: VERIFICATION_VERSION,
        verified_at: verifiedAt,
        status,
        batch_approvable: batchApprovable,
        totals: {
            scorecards_total: scorecards.length,
            unique_matches: uniqueMatches,
            already_correct: alreadyCorrect,
            reassignments_needed: reassignments.length,
            ambiguous: ambiguousScorecards.length,
            unmatched: unmatchedScorecards.length
        },
        siblings: cleanSiblings,
        reassignments,
        ambiguous_scorecards: ambiguousScorecards,
        unmatched_scorecards: unmatchedScorecards
    };

    // Non-destructively annotate existing split_plan so Admin UI renders pre-filled assignments
    const basePlan = existingSplitPlan && typeof existingSplitPlan === 'object'
        ? JSON.parse(JSON.stringify(existingSplitPlan))
        : { action: 'SPLIT_REQUIRED', splits: [], unidentifiedCompetitions: [] };

    if (!Array.isArray(basePlan.splits)) basePlan.splits = [];

    // Ensure every sibling has an entry in split_plan.splits with lifter_id, internal_id, member_url
    const splitIndexByLifterId = new Map();
    basePlan.splits.forEach((sp, idx) => {
        if (sp.lifter_id != null) {
            splitIndexByLifterId.set(Number(sp.lifter_id), idx);
        }
    });

    for (const sib of cleanSiblings) {
        let idx = splitIndexByLifterId.get(Number(sib.lifter_id));
        if (idx === undefined && sib.membership_number) {
            idx = basePlan.splits.findIndex(
                sp => sp.membershipNumber && String(sp.membershipNumber).trim() === sib.membership_number
            );
            if (idx === -1) idx = undefined;
        }
        if (idx === undefined) {
            idx = basePlan.splits.length;
            basePlan.splits.push({
                newAthleteName: `${sib.athlete_name || basePlan.originalAthleteName || 'Athlete'} (Person ${idx + 1})`,
                membershipNumber: sib.membership_number,
                lifter_id: sib.lifter_id,
                internal_id: sib.internal_id,
                member_url: sib.member_url,
                competitionCount: 0,
                competitions: []
            });
        } else {
            basePlan.splits[idx].lifter_id = basePlan.splits[idx].lifter_id || sib.lifter_id;
            if (sib.internal_id != null) basePlan.splits[idx].internal_id = sib.internal_id;
            if (sib.member_url) basePlan.splits[idx].member_url = sib.member_url;
            if (!basePlan.splits[idx].membershipNumber && (sib.membership_number || sib.scraped_membership_number)) {
                basePlan.splits[idx].membershipNumber = sib.membership_number || sib.scraped_membership_number;
            }
        }
        splitIndexByLifterId.set(Number(sib.lifter_id), idx);
    }

    if (Array.isArray(basePlan.unidentifiedCompetitions)) {
        basePlan.unidentifiedCompetitions = basePlan.unidentifiedCompetitions.map(card => {
            if (!card || typeof card !== 'object') return card;
            const matchedSib =
                (card.result_id != null ? verifiedByResultId.get(card.result_id) : null) ||
                (card.meet_id != null ? verifiedByMeetDate.get(`${card.meet_id}|${card.date || ''}`) : null);

            if (!matchedSib) return card;
            const targetIdx = splitIndexByLifterId.get(Number(matchedSib.lifter_id));
            return {
                ...card,
                assigned_to: targetIdx !== undefined ? targetIdx : card.assigned_to,
                assigned_person: targetIdx !== undefined ? targetIdx + 1 : card.assigned_person,
                assigned_lifter_id: matchedSib.lifter_id,
                assigned_membership: matchedSib.membership_number || matchedSib.scraped_membership_number || card.assigned_membership || null,
                sport80_verified: true
            };
        });
    }

    basePlan.verified_reassignments = reassignments;

    return {
        verification,
        updatedSplitPlan: basePlan
    };
}

module.exports = {
    VERIFICATION_VERSION,
    normalizeMeetName,
    stripMeetPunctuation,
    meetNamesMatch,
    parseDateMs,
    datesMatch,
    extractWeightClassToken,
    weightClassesMatch,
    parseNum,
    doesScorecardMatchSport80Row,
    reconcileHomonymTicket
};
