#!/usr/bin/env node
/**
 * PRODUCTION: Programmatic Triage & Consolidation for PENDING duplicate_profile Tickets
 *
 * Processes PENDING `category = 'duplicate_profile'` rows in public.admin_review_queue:
 *   - Bucket A (Trivial Empty Orphans): Same normalized name + same membership_number +
 *     one row has 0 usaw_meet_results + no conflicting internal_id -> auto-consolidate.
 *   - Bucket B (Clean Split Profiles — both rows have results): Same normalized name +
 *     same membership_number + at most one non-null internal_id + no birth-year/gender
 *     conflict + no conflicting non-zero totals -> REQUIRES programmatic Sport80
 *     member-page verification comparing Sport80 history against BOTH OwlAnalytics
 *     profiles prior to merging. Only merges if 100% of scorecards across both profiles
 *     reconcile against Sport80.
 *   - Bucket C (Needs Manual Review): Distinct Sport80 internal_ids, birth-year/gender
 *     conflicts, divergent names, differing/missing membership numbers, or conflicting
 *     non-zero totals -> always skipped and left PENDING for manual review.
 *   - Stale Tickets (optional --include-stale): Closes tickets where one lifter_id was
 *     already deleted and only 1 usaw_lifters row remains for that membership_number.
 *
 * Default mode is DRY-RUN (strictly read-only). Pass --live to execute mutations.
 *
 * Usage:
 *   node scripts/production/consolidate-duplicate-profiles.js [--dry-run] [--live]
 *     [--bucket=all|A|B] [--include-stale] [--ticket-id=<uuid>] [--limit=<n>]
 *     [--delay=<ms>] [--verbose]
 */

require('dotenv').config();
const fs = require('fs');
const minimist = require('minimist');
const puppeteer = require('puppeteer');
const { createClient } = require('@supabase/supabase-js');
const {
    VERIFICATION_VERSION,
    doesScorecardMatchSport80Row
} = require('./lib/homonym-sport80-matcher');
const { enqueueMeetShards } = require('./lib/meet-shard-refresh');

const CONSOLIDATOR_VERSION = 'v1.0-duplicate-profile-consolidator';
const MAX_HISTORY_PAGES = 50;

function normalizeName(s) {
    return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function cleanSingleSpaceName(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
}

function normalizeMem(v) {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s === '' ? null : s;
}

function normalizeInternalId(v) {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function parseNumeric(v) {
    if (v === null || v === undefined || v === '') return 0;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

function setsAreDisjointNonEmpty(setA, setB) {
    if (!setA || !setB || setA.size === 0 || setB.size === 0) return false;
    for (const v of setA) {
        if (setB.has(v)) return false;
    }
    return true;
}

/**
 * Select surviving lifter_id by priority:
 *   (1) has Sport80 internal_id
 *   (2) more usaw_meet_results
 *   (3) lower lifter_id
 */
function selectCanonicalSurvivor(lifterA, lifterB, countA, countB) {
    const aHasInt = normalizeInternalId(lifterA.internal_id) !== null ? 1 : 0;
    const bHasInt = normalizeInternalId(lifterB.internal_id) !== null ? 1 : 0;
    if (aHasInt !== bHasInt) {
        return aHasInt > bHasInt
            ? { survivor: lifterA, donor: lifterB }
            : { survivor: lifterB, donor: lifterA };
    }

    if (countA !== countB) {
        return countA > countB
            ? { survivor: lifterA, donor: lifterB }
            : { survivor: lifterB, donor: lifterA };
    }

    return Number(lifterA.lifter_id) <= Number(lifterB.lifter_id)
        ? { survivor: lifterA, donor: lifterB }
        : { survivor: lifterB, donor: lifterA };
}

function scoreMetadataCompleteness(row) {
    let score = 0;
    if (row.wso && String(row.wso).trim() && String(row.wso).trim() !== '-') score += 2;
    if (row.club_name && String(row.club_name).trim() && String(row.club_name).trim() !== '-') score += 2;
    if (row.birth_year != null) score += 1;
    if (row.gender && String(row.gender).trim()) score += 1;
    if (row.body_weight_kg != null && String(row.body_weight_kg).trim() !== '') score += 1;
    if (row.snatch_lift_1 != null && String(row.snatch_lift_1).trim() !== '') score += 1;
    if (row.cj_lift_1 != null && String(row.cj_lift_1).trim() !== '') score += 1;
    return score;
}

/**
 * Resolve a (meet_id, weight_class) collision between a donor row and a survivor row.
 * Only exact-matching (total, best_snatch, best_cj) duplicates may be deduplicated.
 * Any total = 0 vs. total > 0 or differing non-zero collision is blocked for human review.
 */
function classifyScorecardCollision(donorRow, survivorRow) {
    const dTot = parseNumeric(donorRow.total);
    const sTot = parseNumeric(survivorRow.total);
    const dSn = parseNumeric(donorRow.best_snatch);
    const sSn = parseNumeric(survivorRow.best_snatch);
    const dCj = parseNumeric(donorRow.best_cj);
    const sCj = parseNumeric(survivorRow.best_cj);

    if (dTot > 0 && sTot > 0) {
        if (dTot === sTot && dSn === sSn && dCj === sCj) {
            const dComp = scoreMetadataCompleteness(donorRow);
            const sComp = scoreMetadataCompleteness(survivorRow);
            if (dComp > sComp) {
                return {
                    collisionType: 'identical_nonzero',
                    action: 'REPLACE_SURVIVOR_WITH_DONOR',
                    retainedRow: donorRow,
                    deletedRow: survivorRow
                };
            }
            return {
                collisionType: 'identical_nonzero',
                action: 'KEEP_SURVIVOR_DELETE_DONOR',
                retainedRow: survivorRow,
                deletedRow: donorRow
            };
        }
        return {
            collisionType: 'conflicting_nonzero',
            action: 'BLOCK_CONFLICTING_NONZERO',
            retainedRow: null,
            deletedRow: null
        };
    }

    if ((dTot > 0 && sTot === 0) || (sTot > 0 && dTot === 0)) {
        return {
            collisionType: 'zero_vs_nonzero',
            action: 'BLOCK_MISMATCHED_TOTAL',
            retainedRow: null,
            deletedRow: null
        };
    }

    // Both total === 0
    if (dSn !== sSn || dCj !== sCj) {
        return {
            collisionType: 'conflicting_zero_lifts',
            action: 'BLOCK_MISMATCHED_TOTAL',
            retainedRow: null,
            deletedRow: null
        };
    }
    const dComp = scoreMetadataCompleteness(donorRow);
    const sComp = scoreMetadataCompleteness(survivorRow);
    if (dComp > sComp) {
        return {
            collisionType: 'both_zero',
            action: 'REPLACE_SURVIVOR_WITH_DONOR',
            retainedRow: donorRow,
            deletedRow: survivorRow
        };
    }
    return {
        collisionType: 'both_zero',
        action: 'KEEP_SURVIVOR_DELETE_DONOR',
        retainedRow: survivorRow,
        deletedRow: donorRow
    };
}

/**
 * Pure-logic classification of a PENDING duplicate_profile ticket into
 * STALE_CLEAN, STALE_STILL_DUPLICATED, BUCKET_A, BUCKET_B, or BUCKET_C.
 */
function classifyDuplicateTicket({
    ticket,
    primaryLifter,
    candidateLifter,
    primaryResults = [],
    candidateResults = [],
    membershipGroupLifters = []
}) {
    if (!primaryLifter || !candidateLifter) {
        const survivingCount = membershipGroupLifters.length;
        if (survivingCount <= 1) {
            return {
                bucket: 'STALE_CLEAN',
                reasons: ['missing_lifter_row_single_survivor'],
                survivor: primaryLifter || candidateLifter || null,
                donor: null,
                survivorResults: primaryLifter ? primaryResults : candidateResults,
                donorResults: [],
                collisionPlan: []
            };
        }
        return {
            bucket: 'STALE_STILL_DUPLICATED',
            reasons: ['missing_lifter_row_but_membership_still_has_multiple_rows'],
            survivor: primaryLifter || candidateLifter || null,
            donor: null,
            survivorResults: [],
            donorResults: [],
            collisionPlan: []
        };
    }

    const pMem = normalizeMem(primaryLifter.membership_number);
    const cMem = normalizeMem(candidateLifter.membership_number);
    const sameNonNullMem = Boolean(pMem && cMem && pMem === cMem);

    const pInt = normalizeInternalId(primaryLifter.internal_id);
    const cInt = normalizeInternalId(candidateLifter.internal_id);
    const distinctInternalIds = new Set([pInt, cInt].filter(v => v !== null));
    const conflictingInternalIds = distinctInternalIds.size > 1;

    const sameNormName = normalizeName(primaryLifter.athlete_name) === normalizeName(candidateLifter.athlete_name);

    const pBirths = new Set(primaryResults.map(r => r.birth_year).filter(v => v != null).map(Number));
    const cBirths = new Set(candidateResults.map(r => r.birth_year).filter(v => v != null).map(Number));
    const birthConflict = setsAreDisjointNonEmpty(pBirths, cBirths);

    const pGenders = new Set(
        primaryResults.map(r => r.gender).filter(v => v && String(v).trim()).map(v => String(v).trim().toUpperCase())
    );
    const cGenders = new Set(
        candidateResults.map(r => r.gender).filter(v => v && String(v).trim()).map(v => String(v).trim().toUpperCase())
    );
    const genderConflict = setsAreDisjointNonEmpty(pGenders, cGenders);

    const { survivor, donor } = selectCanonicalSurvivor(
        primaryLifter,
        candidateLifter,
        primaryResults.length,
        candidateResults.length
    );
    const survivorResults = survivor.lifter_id === primaryLifter.lifter_id ? primaryResults : candidateResults;
    const donorResults = donor.lifter_id === primaryLifter.lifter_id ? primaryResults : candidateResults;

    // Detect (meet_id, weight_class) collisions
    const survivorByMW = new Map();
    for (const r of survivorResults) {
        const key = `${r.meet_id}::${String(r.weight_class || '').trim().toLowerCase()}`;
        if (!survivorByMW.has(key)) survivorByMW.set(key, []);
        survivorByMW.get(key).push(r);
    }

    const collisionPlan = [];
    let hasConflictingNonZero = false;
    let hasMismatchedTotal = false;
    for (const dr of donorResults) {
        const key = `${dr.meet_id}::${String(dr.weight_class || '').trim().toLowerCase()}`;
        const matches = survivorByMW.get(key);
        if (matches && matches.length > 0) {
            for (const sr of matches) {
                const resolution = classifyScorecardCollision(dr, sr);
                if (resolution.action === 'BLOCK_CONFLICTING_NONZERO') {
                    hasConflictingNonZero = true;
                } else if (resolution.action === 'BLOCK_MISMATCHED_TOTAL') {
                    hasMismatchedTotal = true;
                }
                collisionPlan.push({
                    meet_id: dr.meet_id,
                    weight_class: dr.weight_class,
                    donorRow: dr,
                    survivorRow: sr,
                    ...resolution
                });
            }
        }
    }

    const cReasons = [];
    if (!sameNonNullMem) {
        if (!pMem && !cMem) cReasons.push('both_null_membership');
        else if (!pMem || !cMem) cReasons.push('one_null_membership');
        else cReasons.push('different_membership_numbers');
    }
    if (!sameNormName) cReasons.push('divergent_name');
    if (conflictingInternalIds) cReasons.push('distinct_internal_ids');
    if (birthConflict) cReasons.push('birth_year_conflict');
    if (genderConflict) cReasons.push('gender_conflict');
    if (hasConflictingNonZero) cReasons.push('conflicting_nonzero_total_same_meet');
    if (hasMismatchedTotal) cReasons.push('mismatched_zero_vs_nonzero_same_meet');

    if (cReasons.length > 0) {
        return {
            bucket: 'BUCKET_C',
            reasons: cReasons,
            survivor,
            donor,
            survivorResults,
            donorResults,
            collisionPlan
        };
    }

    if (primaryResults.length === 0 || candidateResults.length === 0) {
        return {
            bucket: 'BUCKET_A',
            reasons: ['empty_orphan_profile'],
            survivor,
            donor,
            survivorResults,
            donorResults,
            collisionPlan: []
        };
    }

    return {
        bucket: 'BUCKET_B',
        reasons: ['clean_split_profile_requires_sport80_verification'],
        survivor,
        donor,
        survivorResults,
        donorResults,
        collisionPlan
    };
}

/**
 * Pure-logic Sport80 verification for Bucket B tickets where BOTH profiles hold results.
 * Compares Sport80 member-page history against EVERY scorecard on BOTH OwlAnalytics profiles.
 * Auto-merge is allowed ONLY when:
 *   1. Survivor has a Sport80 internal_id and scrape_status === 'OK'
 *   2. Scraped membership number (if present on page) does not conflict with survivor's membership_number
 *   3. 100% of survivor scorecards AND 100% of donor scorecards match Sport80 directly.
 */
function verifyBucketBAgainstSport80({
    survivor,
    donor,
    survivorResults,
    donorResults,
    sport80History,
    meetDateById = new Map()
}) {
    const internalId = normalizeInternalId(survivor.internal_id) ?? normalizeInternalId(donor.internal_id);
    if (internalId === null) {
        return {
            status: 'MISSING_INTERNAL_ID',
            eligibleToMerge: false,
            internal_id: null,
            reason: 'Neither profile has a Sport80 internal_id; cannot verify scorecards against Sport80.',
            survivor_checked: survivorResults.length,
            survivor_matched: 0,
            donor_checked: donorResults.length,
            donor_matched: 0,
            unmatched_survivor_results: survivorResults.map(r => summarizeScorecard(r)),
            unmatched_donor_results: donorResults.map(r => summarizeScorecard(r))
        };
    }

    if (!sport80History || sport80History.scrape_status !== 'OK') {
        return {
            status: 'SCRAPE_ERROR',
            eligibleToMerge: false,
            internal_id: internalId,
            reason: sport80History?.error || 'Sport80 member page scrape failed.',
            survivor_checked: survivorResults.length,
            survivor_matched: 0,
            donor_checked: donorResults.length,
            donor_matched: 0,
            unmatched_survivor_results: [],
            unmatched_donor_results: []
        };
    }

    const survivorMem = normalizeMem(survivor.membership_number);
    const scrapedMem = normalizeMem(sport80History.scraped_membership_number);
    if (survivorMem && scrapedMem && survivorMem !== scrapedMem) {
        return {
            status: 'MEMBERSHIP_MISMATCH_ON_SPORT80',
            eligibleToMerge: false,
            internal_id: internalId,
            scraped_membership_number: scrapedMem,
            reason: `Sport80 member/${internalId} reports membership #${scrapedMem}, which differs from database membership #${survivorMem}.`,
            survivor_checked: survivorResults.length,
            survivor_matched: 0,
            donor_checked: donorResults.length,
            donor_matched: 0,
            unmatched_survivor_results: [],
            unmatched_donor_results: []
        };
    }

    const sport80Meets = Array.isArray(sport80History.meets) ? sport80History.meets : [];

    const toMatcherCard = (r) => ({
        result_id: r.result_id,
        meet_id: r.meet_id,
        meet_name: r.meet_name,
        date: r.date,
        result_date: r.date,
        meet_date: meetDateById.get(r.meet_id) || null,
        weight_class: r.weight_class,
        body_weight_kg: r.body_weight_kg,
        best_snatch: r.best_snatch,
        best_cj: r.best_cj,
        total: r.total
    });

    const verifiedSurvivorResultIds = new Set();
    const unmatchedSurvivor = [];
    for (const r of survivorResults) {
        const card = toMatcherCard(r);
        const matched = sport80Meets.some(m => doesScorecardMatchSport80Row(card, m));
        if (matched) {
            verifiedSurvivorResultIds.add(r.result_id);
        } else {
            unmatchedSurvivor.push(summarizeScorecard(r));
        }
    }

    const unmatchedDonor = [];
    let donorMatchedDirect = 0;
    for (const r of donorResults) {
        const card = toMatcherCard(r);
        const matchedDirect = sport80Meets.some(m => doesScorecardMatchSport80Row(card, m));
        if (matchedDirect) {
            donorMatchedDirect++;
        } else {
            unmatchedDonor.push(summarizeScorecard(r));
        }
    }

    const allVerified = unmatchedSurvivor.length === 0 && unmatchedDonor.length === 0;

    return {
        version: VERIFICATION_VERSION,
        status: allVerified ? 'VERIFIED_BOTH_PROFILES' : 'UNMATCHED_SCORECARDS',
        eligibleToMerge: allVerified,
        internal_id: internalId,
        member_url: `https://usaweightlifting.sport80.com/public/rankings/member/${internalId}`,
        scraped_membership_number: scrapedMem,
        sport80_meet_count: sport80Meets.length,
        survivor_checked: survivorResults.length,
        survivor_matched: verifiedSurvivorResultIds.size,
        donor_checked: donorResults.length,
        donor_matched_direct: donorMatchedDirect,
        unmatched_survivor_results: unmatchedSurvivor,
        unmatched_donor_results: unmatchedDonor,
        reason: allVerified
            ? '100% of scorecards across both OwlAnalytics profiles directly verified against Sport80 member history.'
            : `${unmatchedSurvivor.length} survivor and ${unmatchedDonor.length} donor scorecard(s) did not match Sport80 member/${internalId}.`
    };
}

function summarizeScorecard(r) {
    return {
        result_id: r.result_id,
        meet_id: r.meet_id,
        meet_name: r.meet_name || null,
        date: r.date || null,
        weight_class: r.weight_class || null,
        best_snatch: r.best_snatch ?? null,
        best_cj: r.best_cj ?? null,
        total: r.total ?? null
    };
}

function buildDeletedRowSnapshot(row) {
    return {
        result_id: row.result_id,
        lifter_id: row.lifter_id,
        meet_id: row.meet_id,
        meet_name: row.meet_name ?? null,
        date: row.date ?? null,
        weight_class: row.weight_class ?? null,
        body_weight_kg: row.body_weight_kg ?? null,
        best_snatch: row.best_snatch ?? null,
        best_cj: row.best_cj ?? null,
        total: row.total ?? null
    };
}

async function launchSharedBrowser() {
    const defaultWindowsChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH ||
        (fs.existsSync(defaultWindowsChrome) ? defaultWindowsChrome : undefined);

    return await puppeteer.launch({
        headless: true,
        executablePath,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            '--no-first-run',
            '--disable-extensions'
        ]
    });
}

async function scrapeSport80MemberHistory(browser, internalId, { isVerbose = false } = {}) {
    const memberUrl = `https://usaweightlifting.sport80.com/public/rankings/member/${internalId}`;
    let page = null;

    try {
        page = await browser.newPage();
        await page.setViewport({ width: 1500, height: 1000 });
        await page.setUserAgent(
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
        );

        await page.goto(memberUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 30000
        });

        try {
            await page.waitForFunction(() => {
                const rows = document.querySelectorAll('.v-data-table__wrapper table tbody tr');
                if (rows.length > 0) return true;
                const text = (document.body?.innerText || '').toLowerCase();
                return text.includes('no data available') || text.includes('no matching records');
            }, { timeout: 15000 });
            await new Promise(resolve => setTimeout(resolve, 1800));
        } catch (waitErr) {
            return {
                scrape_status: 'ERROR',
                error: `Table render timeout for member ${internalId}: ${waitErr.message}`,
                meets: [],
                scraped_membership_number: null
            };
        }

        const scrapedMembershipNumber = await page.evaluate(() => {
            const text = document.body ? document.body.innerText : '';
            const patterns = [
                /Membership\s*#\.?\s*(\d+)/i,
                /Member\s*ID\.?\s*(\d+)/i,
                /Member\s*Number\.?\s*(\d+)/i,
                /USA\s*Weightlifting\s*#\s*:?\s*(\d+)/i
            ];
            for (const p of patterns) {
                const m = text.match(p);
                if (m) return m[1];
            }
            const inputs = Array.from(document.querySelectorAll('input'));
            for (const input of inputs) {
                const label = (input.name || input.id || input.getAttribute('aria-label') || '').toLowerCase();
                if ((label.includes('member') || label.includes('number')) && /^\d{4,}$/.test((input.value || '').trim())) {
                    return input.value.trim();
                }
            }
            return null;
        });

        const allMeets = [];
        let currentPage = 1;

        while (currentPage <= MAX_HISTORY_PAGES) {
            const pageExtract = await page.evaluate(() => {
                const thCells = Array.from(document.querySelectorAll('.v-data-table__wrapper table thead th'));
                const headers = thCells.map(th => th.textContent.trim().toLowerCase());

                const colMap = {
                    meet: headers.findIndex(h => h.includes('event') || h.includes('meet') || h.includes('competition')),
                    date: headers.findIndex(h => h.includes('date')),
                    category: headers.findIndex(h => h.includes('category') || h.includes('division') || h.includes('group') || h.includes('cat')),
                    bodyweight: headers.findIndex(h => h.includes('body') || h.includes('bw') || h.includes('wt') || h === 'bw'),
                    snatch: headers.indexOf('best snatch'),
                    cj: headers.indexOf('best c&j'),
                    total: headers.findIndex(h => h.includes('total'))
                };

                if (colMap.snatch === -1) colMap.snatch = headers.findIndex(h => h.includes('snatch') || h === 'sn');
                if (colMap.cj === -1) {
                    const bestCleanIdx = headers.indexOf('best clean & jerk');
                    colMap.cj = bestCleanIdx !== -1
                        ? bestCleanIdx
                        : headers.findIndex(h => h.includes('clean') || h.includes('jerk') || h.includes('c&j') || h === 'cj');
                }

                if (colMap.meet === -1) colMap.meet = 0;
                if (colMap.date === -1) colMap.date = 1;
                if (colMap.category === -1) colMap.category = 2;
                if (colMap.bodyweight === -1) colMap.bodyweight = 3;
                if (colMap.snatch === -1) colMap.snatch = 4;
                if (colMap.cj === -1) colMap.cj = 5;
                if (colMap.total === -1) colMap.total = 6;

                const tbodyRows = Array.from(document.querySelectorAll('.v-data-table__wrapper table tbody tr'));
                const parseNumLocal = (str) => {
                    if (!str) return null;
                    const trimmed = str.trim();
                    if (!trimmed || trimmed === '---' || trimmed === '-') return null;
                    const n = parseFloat(trimmed);
                    return Number.isFinite(n) ? n : null;
                };

                const rows = tbodyRows.map(tr => {
                    const cells = Array.from(tr.querySelectorAll('td'));
                    if (cells.length < 2) return null;
                    const meetName = cells[colMap.meet]?.textContent?.trim() || null;
                    if (!meetName || /^no data available$/i.test(meetName) || /^no matching records/i.test(meetName)) {
                        return null;
                    }
                    return {
                        name: meetName,
                        date: cells[colMap.date]?.textContent?.trim() || null,
                        category: cells[colMap.category]?.textContent?.trim() || null,
                        bodyweight: parseNumLocal(cells[colMap.bodyweight]?.textContent),
                        snatch: parseNumLocal(cells[colMap.snatch]?.textContent),
                        cj: parseNumLocal(cells[colMap.cj]?.textContent),
                        total: parseNumLocal(cells[colMap.total]?.textContent)
                    };
                }).filter(Boolean);

                const paginationEl = document.querySelector('.v-data-footer__pagination');
                const paginationText = paginationEl ? paginationEl.textContent.trim() : null;
                return { rows, paginationText };
            });

            allMeets.push(...pageExtract.rows);
            if (isVerbose) {
                console.log(`      📄 Sport80 member/${internalId} page ${currentPage}: ${pageExtract.rows.length} row(s) (${pageExtract.paginationText || 'single page'})`);
            }

            const prevPagination = pageExtract.paginationText;
            const clickedNext = await page.evaluate(() => {
                const nextBtn = document.querySelector('.v-data-footer__icons-after button:not([disabled])');
                if (nextBtn && !nextBtn.disabled) {
                    nextBtn.click();
                    return true;
                }
                return false;
            });

            if (!clickedNext) break;

            let advanced = false;
            try {
                await page.waitForFunction((prev) => {
                    const el = document.querySelector('.v-data-footer__pagination');
                    const curr = el ? el.textContent.trim() : null;
                    return curr && prev && curr !== prev;
                }, { timeout: 8000 }, prevPagination);
                await new Promise(resolve => setTimeout(resolve, 800));
                advanced = true;
            } catch (_) {
                advanced = false;
            }

            if (!advanced) break;
            currentPage++;
        }

        return {
            scrape_status: 'OK',
            meets: allMeets,
            scraped_membership_number: scrapedMembershipNumber
        };
    } catch (err) {
        return {
            scrape_status: 'ERROR',
            error: err.message,
            meets: [],
            scraped_membership_number: null
        };
    } finally {
        if (page) {
            await page.close().catch(() => {});
        }
    }
}

async function fetchAll(db, table, selectCols, applyFilter, orderCol = 'id') {
    const out = [];
    const PAGE = 1000;
    let offset = 0;
    while (true) {
        let q = db.from(table).select(selectCols).order(orderCol, { ascending: true }).range(offset, offset + PAGE - 1);
        if (applyFilter) q = applyFilter(q);
        const { data, error } = await q;
        if (error) throw new Error(`Query ${table} failed: ${error.message}`);
        if (!data || data.length === 0) break;
        out.push(...data);
        if (data.length < PAGE) break;
        offset += PAGE;
    }
    return out;
}

async function fetchByIds(db, table, idCol, ids, selectCols, orderCol) {
    const out = [];
    const uniqueIds = Array.from(new Set(ids.filter(v => v !== null && v !== undefined)));
    const CHUNK = 200;
    const PAGE = 1000;
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
        const chunk = uniqueIds.slice(i, i + CHUNK);
        let offset = 0;
        while (true) {
            let q = db.from(table).select(selectCols).in(idCol, chunk).range(offset, offset + PAGE - 1);
            if (orderCol) q = q.order(orderCol, { ascending: true });
            const { data, error } = await q;
            if (error) throw new Error(`Query ${table} by ${idCol} failed: ${error.message}`);
            if (!data || data.length === 0) break;
            out.push(...data);
            if (data.length < PAGE) break;
            offset += PAGE;
        }
    }
    return out;
}

/**
 * Execute a single verified duplicate_profile consolidation (Bucket A or Sport80-verified Bucket B).
 */
async function executeMerge(db, {
    ticket,
    survivor,
    donor,
    donorResults,
    collisionPlan,
    sport80Verification = null,
    bucket
}) {
    const executedAt = new Date().toISOString();
    const survivorCleanName = cleanSingleSpaceName(survivor.athlete_name);
    const affectedMeetIds = new Set();
    const movedResultIds = [];
    const deletedDuplicateResults = [];
    const movedAliasIds = [];
    let transferredInternalId = null;

    // 1. Preserve internal_id and clean name on survivor
    const survivorUpdates = {};
    const donorInt = normalizeInternalId(donor.internal_id);
    const survivorInt = normalizeInternalId(survivor.internal_id);
    if (survivorInt === null && donorInt !== null) {
        survivorUpdates.internal_id = donorInt;
        transferredInternalId = donorInt;
    }
    if (survivor.athlete_name !== survivorCleanName) {
        survivorUpdates.athlete_name = survivorCleanName;
    }
    if (Object.keys(survivorUpdates).length > 0) {
        const { error: survUpdErr } = await db
            .from('usaw_lifters')
            .update(survivorUpdates)
            .eq('lifter_id', survivor.lifter_id);
        if (survUpdErr) {
            throw new Error(`Failed to update survivor usaw_lifters.lifter_id=${survivor.lifter_id}: ${survUpdErr.message}`);
        }
    }

    // 2. Resolve (meet_id, weight_class) collisions first
    const handledDonorResultIds = new Set();
    for (const col of collisionPlan) {
        if (col.action === 'BLOCK_CONFLICTING_NONZERO' || col.action === 'BLOCK_MISMATCHED_TOTAL') {
            throw new Error(`Refusing merge: mismatched scorecard collision (${col.collisionType}) on meet_id=${col.meet_id}, weight_class=${col.weight_class}`);
        }
        affectedMeetIds.add(col.meet_id);

        if (col.action === 'KEEP_SURVIVOR_DELETE_DONOR') {
            const { error: delErr } = await db
                .from('usaw_meet_results')
                .delete()
                .eq('result_id', col.donorRow.result_id)
                .eq('lifter_id', donor.lifter_id);
            if (delErr) {
                throw new Error(`Failed to delete colliding donor result_id=${col.donorRow.result_id}: ${delErr.message}`);
            }
            deletedDuplicateResults.push({
                ...buildDeletedRowSnapshot(col.donorRow),
                reason: `collision_${col.collisionType}_kept_survivor_${col.survivorRow.result_id}`
            });
            handledDonorResultIds.add(col.donorRow.result_id);
        } else if (col.action === 'REPLACE_SURVIVOR_WITH_DONOR') {
            const { error: delSurvErr } = await db
                .from('usaw_meet_results')
                .delete()
                .eq('result_id', col.survivorRow.result_id)
                .eq('lifter_id', survivor.lifter_id);
            if (delSurvErr) {
                throw new Error(`Failed to delete superseded survivor result_id=${col.survivorRow.result_id}: ${delSurvErr.message}`);
            }
            deletedDuplicateResults.push({
                ...buildDeletedRowSnapshot(col.survivorRow),
                reason: `collision_${col.collisionType}_replaced_by_donor_${col.donorRow.result_id}`
            });
            // Donor row remains in donorResults and will be reassigned in Step 3
        }
    }

    // 3. Reassign remaining donor usaw_meet_results -> survivor.lifter_id
    for (const dr of donorResults) {
        if (handledDonorResultIds.has(dr.result_id)) continue;
        affectedMeetIds.add(dr.meet_id);

        const updatePayload = { lifter_id: survivor.lifter_id };
        if (normalizeName(dr.lifter_name) === normalizeName(survivorCleanName) && dr.lifter_name !== survivorCleanName) {
            updatePayload.lifter_name = survivorCleanName;
        }

        const { error: moveErr } = await db
            .from('usaw_meet_results')
            .update(updatePayload)
            .eq('result_id', dr.result_id)
            .eq('lifter_id', donor.lifter_id);
        if (moveErr) {
            throw new Error(`Failed to move result_id=${dr.result_id} from lifter_id=${donor.lifter_id} to ${survivor.lifter_id}: ${moveErr.message}`);
        }
        movedResultIds.push(dr.result_id);
    }

    // 4. Migrate public.athlete_aliases from donor -> survivor (deduplicating collisions)
    const { data: donorAliases, error: aliasFetchErr } = await db
        .from('athlete_aliases')
        .select('id, usaw_lifter_id, iwf_db_lifter_id, owlcms_lifter_id')
        .eq('usaw_lifter_id', donor.lifter_id);
    if (aliasFetchErr) {
        throw new Error(`Failed to query athlete_aliases for lifter_id=${donor.lifter_id}: ${aliasFetchErr.message}`);
    }

    for (const alias of (donorAliases || [])) {
        const { error: updAliasErr } = await db
            .from('athlete_aliases')
            .update({ usaw_lifter_id: survivor.lifter_id })
            .eq('id', alias.id);
        if (updAliasErr) {
            if (updAliasErr.code === '23505' || /unique|duplicate/i.test(updAliasErr.message || '')) {
                const { error: delAliasErr } = await db.from('athlete_aliases').delete().eq('id', alias.id);
                if (delAliasErr) {
                    throw new Error(`Failed to delete colliding athlete_aliases.id=${alias.id}: ${delAliasErr.message}`);
                }
            } else {
                throw new Error(`Failed to migrate athlete_aliases.id=${alias.id}: ${updAliasErr.message}`);
            }
        } else {
            movedAliasIds.push(alias.id);
        }
    }

    // 5. Confirm 0 remaining results on donor, then delete donor usaw_lifters row
    const { count: remainingCount, error: remErr } = await db
        .from('usaw_meet_results')
        .select('*', { count: 'exact', head: true })
        .eq('lifter_id', donor.lifter_id);
    if (remErr) {
        throw new Error(`Failed to verify remaining results on donor lifter_id=${donor.lifter_id}: ${remErr.message}`);
    }
    if (remainingCount && remainingCount > 0) {
        throw new Error(`Aborting donor deletion: lifter_id=${donor.lifter_id} still has ${remainingCount} remaining result(s).`);
    }

    const { error: delLifterErr } = await db
        .from('usaw_lifters')
        .delete()
        .eq('lifter_id', donor.lifter_id);
    if (delLifterErr) {
        throw new Error(`Failed to delete donor usaw_lifters.lifter_id=${donor.lifter_id}: ${delLifterErr.message}`);
    }

    // 6. Persist merge_backup (matching Admin UI schema) and mark ticket RESOLVED
    const directionReversed = Number(ticket.candidate_entity_id) !== Number(survivor.lifter_id);
    const mergeBackup = {
        executed_at: executedAt,
        primary_lifter: donor,
        moved_alias_ids: movedAliasIds,
        moved_result_ids: movedResultIds,
        source_lifter_id: donor.lifter_id,
        target_lifter_id: survivor.lifter_id,
        direction_reversed: directionReversed,
        kept_secondary_lifter: false,
        transferred_internal_id: transferredInternalId,
        deleted_duplicate_results: deletedDuplicateResults
    };

    const updatedEvidence = {
        ...(ticket.evidence || {}),
        source_lifter_id: donor.lifter_id,
        target_lifter_id: survivor.lifter_id,
        canonical_name: survivorCleanName,
        former_name: donor.athlete_name,
        merge_backup: mergeBackup,
        ...(sport80Verification ? { sport80_verification: sport80Verification } : {}),
        auto_consolidation: {
            version: CONSOLIDATOR_VERSION,
            bucket,
            executed_at: executedAt
        }
    };

    const { error: qUpdErr } = await db
        .from('admin_review_queue')
        .update({
            status: 'RESOLVED',
            resolved_at: executedAt,
            evidence: updatedEvidence
        })
        .eq('id', ticket.id);
    if (qUpdErr) {
        throw new Error(`Failed to resolve admin_review_queue.id=${ticket.id}: ${qUpdErr.message}`);
    }

    // 7. Enqueue affected athlete and meet shards
    const shardRows = [
        { federation: 'usaw', entity_id: String(survivor.lifter_id), enqueued_at: executedAt },
        { federation: 'usaw', entity_id: String(donor.lifter_id), enqueued_at: executedAt }
    ];
    const { error: shardErr } = await db
        .from('athlete_shard_queue')
        .upsert(shardRows, { onConflict: 'federation,entity_id' });
    if (shardErr) {
        console.warn(`  ⚠️ Failed to enqueue athlete_shard_queue for lifters [${survivor.lifter_id}, ${donor.lifter_id}]: ${shardErr.message}`);
    }

    if (affectedMeetIds.size > 0) {
        await enqueueMeetShards(db, 'usaw', Array.from(affectedMeetIds));
    }

    return {
        ticket_id: ticket.id,
        bucket,
        survivor_id: survivor.lifter_id,
        donor_id: donor.lifter_id,
        moved_results: movedResultIds.length,
        deleted_collisions: deletedDuplicateResults.length,
        moved_aliases: movedAliasIds.length,
        meets_enqueued: affectedMeetIds.size
    };
}

async function main() {
    const startTime = Date.now();
    const args = minimist(process.argv.slice(2), {
        boolean: ['dry-run', 'live', 'include-stale', 'repoint-stale', 'skip-sport80', 'verbose'],
        string: ['bucket', 'ticket-id'],
        alias: { d: 'dry-run', v: 'verbose' },
        default: {
            bucket: 'all',
            delay: 1000
        }
    });

    const isLive = args.live === true && args['dry-run'] !== true;
    const isDryRun = !isLive;
    const includeStale = args['include-stale'] === true;
    const repointStale = args['repoint-stale'] === true;
    const bucketFilter = String(args.bucket || 'all').toUpperCase();
    const targetTicketId = args['ticket-id'] ? String(args['ticket-id']).trim() : null;
    const limit = args.limit ? parseInt(args.limit, 10) : null;
    const delayMs = Math.max(0, parseInt(args.delay, 10) || 1000);
    const skipSport80 = args['skip-sport80'] === true;
    const isVerbose = args.verbose === true;

    if (isLive && skipSport80 && (bucketFilter === 'ALL' || bucketFilter === 'B')) {
        console.error('❌ Refusing to run --live with --skip-sport80 for Bucket B. Bucket B merges require live Sport80 verification.');
        process.exit(1);
    }

    const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
    if (!supabaseUrl || !supabaseKey) {
        console.error('❌ Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY / SUPABASE_SECRET_KEY in environment.');
        process.exit(1);
    }
    const supabase = createClient(supabaseUrl, supabaseKey);

    console.log('================================================================');
    console.log(`[DUPLICATE PROFILE CONSOLIDATOR] Mode: ${isDryRun ? 'DRY-RUN (read-only)' : 'LIVE'}`);
    console.log(`  Bucket Filter: ${bucketFilter} | Include Stale: ${includeStale} | Repoint Stale: ${repointStale} | Sport80 Verify: ${!skipSport80}`);
    console.log('================================================================\n');

    // 1. Fetch PENDING duplicate_profile tickets
    let tickets = await fetchAll(
        supabase,
        'admin_review_queue',
        'id, category, status, title, primary_entity_type, primary_entity_id, candidate_entity_type, candidate_entity_id, confidence_score, evidence, created_at',
        q => {
            let filtered = q.eq('category', 'duplicate_profile').eq('status', 'PENDING');
            if (targetTicketId) filtered = filtered.eq('id', targetTicketId);
            return filtered;
        },
        'id'
    );

    if (limit && limit > 0) {
        tickets = tickets.slice(0, limit);
    }

    console.log(`📋 Loaded ${tickets.length} PENDING duplicate_profile ticket(s).`);
    if (tickets.length === 0) {
        process.exit(0);
    }

    // 2. Bulk-load lifters, membership groups, results, and meet dates
    const lifterIds = [];
    const memNums = new Set();
    for (const t of tickets) {
        if (t.primary_entity_id != null) lifterIds.push(Number(t.primary_entity_id));
        if (t.candidate_entity_id != null) lifterIds.push(Number(t.candidate_entity_id));
        const evMem = normalizeMem(t.evidence?.membership_number);
        if (evMem) memNums.add(evMem);
    }

    const lifters = await fetchByIds(
        supabase,
        'usaw_lifters',
        'lifter_id',
        lifterIds,
        'lifter_id, athlete_name, membership_number, internal_id, wso, club_name',
        'lifter_id'
    );
    const lifterMap = new Map(lifters.map(l => [Number(l.lifter_id), l]));
    for (const l of lifters) {
        const m = normalizeMem(l.membership_number);
        if (m) memNums.add(m);
    }

    const groupLifters = await fetchByIds(
        supabase,
        'usaw_lifters',
        'membership_number',
        Array.from(memNums),
        'lifter_id, athlete_name, membership_number, internal_id, wso, club_name',
        'lifter_id'
    );
    const liftersByMem = new Map();
    for (const l of groupLifters) {
        const m = normalizeMem(l.membership_number);
        if (!m) continue;
        if (!liftersByMem.has(m)) liftersByMem.set(m, []);
        liftersByMem.get(m).push(l);
        if (repointStale) {
            lifterIds.push(Number(l.lifter_id));
            if (!lifterMap.has(Number(l.lifter_id))) {
                lifterMap.set(Number(l.lifter_id), l);
            }
        }
    }

    const allResults = await fetchByIds(
        supabase,
        'usaw_meet_results',
        'lifter_id',
        lifterIds,
        'result_id, lifter_id, meet_id, meet_name, date, age_category, weight_class, body_weight_kg, birth_year, gender, wso, club_name, snatch_lift_1, best_snatch, cj_lift_1, best_cj, total, lifter_name',
        'result_id'
    );
    const resultsByLifter = new Map();
    const meetIds = new Set();
    for (const r of allResults) {
        const lid = Number(r.lifter_id);
        if (!resultsByLifter.has(lid)) resultsByLifter.set(lid, []);
        resultsByLifter.get(lid).push(r);
        if (r.meet_id != null) meetIds.add(Number(r.meet_id));
    }

    const meets = await fetchByIds(
        supabase,
        'usaw_meets',
        'meet_id',
        Array.from(meetIds),
        'meet_id, Date',
        'meet_id'
    );
    const meetDateById = new Map(meets.map(m => [Number(m.meet_id), m.Date || null]));

    // 3. Classify all tickets (optionally re-pointing STALE_STILL_DUPLICATED pairs with 2 live rows)
    let staleRepointed = 0;
    const classified = [];
    for (const ticket of tickets) {
        const pLifter = lifterMap.get(Number(ticket.primary_entity_id)) || null;
        const cLifter = lifterMap.get(Number(ticket.candidate_entity_id)) || null;
        const mem = normalizeMem(pLifter?.membership_number) ||
            normalizeMem(cLifter?.membership_number) ||
            normalizeMem(ticket.evidence?.membership_number);
        const memGroup = mem ? (liftersByMem.get(mem) || []) : [];

        let plan = classifyDuplicateTicket({
            ticket,
            primaryLifter: pLifter,
            candidateLifter: cLifter,
            primaryResults: resultsByLifter.get(Number(ticket.primary_entity_id)) || [],
            candidateResults: resultsByLifter.get(Number(ticket.candidate_entity_id)) || [],
            membershipGroupLifters: memGroup
        });

        if (repointStale && plan.bucket === 'STALE_STILL_DUPLICATED' && memGroup.length === 2) {
            const [liveA, liveB] = memGroup;
            const livePlan = classifyDuplicateTicket({
                ticket: { ...ticket, primary_entity_id: liveA.lifter_id, candidate_entity_id: liveB.lifter_id },
                primaryLifter: liveA,
                candidateLifter: liveB,
                primaryResults: resultsByLifter.get(Number(liveA.lifter_id)) || [],
                candidateResults: resultsByLifter.get(Number(liveB.lifter_id)) || [],
                membershipGroupLifters: memGroup
            });

            const repointedAt = new Date().toISOString();
            const repointedEvidence = {
                ...(ticket.evidence || {}),
                primary_name: livePlan.donor.athlete_name,
                candidate_name: livePlan.survivor.athlete_name,
                repointed_from_stale: {
                    old_primary_entity_id: ticket.primary_entity_id,
                    old_candidate_entity_id: ticket.candidate_entity_id,
                    new_primary_entity_id: livePlan.donor.lifter_id,
                    new_candidate_entity_id: livePlan.survivor.lifter_id,
                    repointed_at: repointedAt
                }
            };

            if (isLive) {
                const { error: repointErr } = await supabase
                    .from('admin_review_queue')
                    .update({
                        primary_entity_id: livePlan.donor.lifter_id,
                        candidate_entity_id: livePlan.survivor.lifter_id,
                        evidence: repointedEvidence
                    })
                    .eq('id', ticket.id);
                if (repointErr) {
                    console.error(`  ❌ Failed to re-point STALE_STILL_DUPLICATED ticket ${ticket.id}: ${repointErr.message}`);
                } else {
                    ticket.primary_entity_id = livePlan.donor.lifter_id;
                    ticket.candidate_entity_id = livePlan.survivor.lifter_id;
                    ticket.evidence = repointedEvidence;
                    plan = livePlan;
                    staleRepointed++;
                    console.log(`  🔄 Re-pointed stale ticket ${ticket.id} (${livePlan.survivor.athlete_name} #${mem}) -> donor=${livePlan.donor.lifter_id}, survivor=${livePlan.survivor.lifter_id} (${livePlan.bucket})`);
                }
            } else {
                ticket.primary_entity_id = livePlan.donor.lifter_id;
                ticket.candidate_entity_id = livePlan.survivor.lifter_id;
                ticket.evidence = repointedEvidence;
                plan = livePlan;
                staleRepointed++;
                if (isVerbose) {
                    console.log(`  [DRY RUN] Would re-point stale ticket ${ticket.id} (${livePlan.survivor.athlete_name} #${mem}) -> donor=${livePlan.donor.lifter_id}, survivor=${livePlan.survivor.lifter_id} (${livePlan.bucket})`);
                }
            }
        }

        classified.push({ ticket, plan });
    }

    const summary = {
        version: CONSOLIDATOR_VERSION,
        isDryRun,
        ticketsScanned: tickets.length,
        countsByBucket: {
            STALE_CLEAN: 0,
            STALE_STILL_DUPLICATED: 0,
            BUCKET_A: 0,
            BUCKET_B: 0,
            BUCKET_C: 0
        },
        staleClosed: 0,
        staleRepointed,
        bucketAMerged: 0,
        bucketBVerifiedAndMerged: 0,
        bucketBHeldForManualReview: 0,
        bucketCSkipped: 0,
        errors: 0,
        sport80MemberPagesScraped: 0,
        bucketBDetails: [],
        executionTimeMs: 0
    };

    for (const item of classified) {
        summary.countsByBucket[item.plan.bucket]++;
    }

    console.log('\n📊 Classification Breakdown:');
    console.log(`  Bucket A (Trivial Empty Orphans):           ${summary.countsByBucket.BUCKET_A}`);
    console.log(`  Bucket B (Split Profiles — Sport80 Verify): ${summary.countsByBucket.BUCKET_B}`);
    console.log(`  Bucket C (Manual Review — Always Skipped):  ${summary.countsByBucket.BUCKET_C}`);
    console.log(`  Stale Clean (1 Survivor Left):              ${summary.countsByBucket.STALE_CLEAN}`);
    console.log(`  Stale Still Duplicated (Needs Re-Stage):    ${summary.countsByBucket.STALE_STILL_DUPLICATED}\n`);

    // 4. Process Stale Clean tickets (if --include-stale)
    if (includeStale) {
        for (const { ticket, plan } of classified) {
            if (plan.bucket !== 'STALE_CLEAN') continue;
            if (isDryRun) {
                summary.staleClosed++;
                if (isVerbose) {
                    console.log(`  [DRY RUN] Would resolve STALE_CLEAN ticket ${ticket.id} (${ticket.title})`);
                }
            } else {
                const resolvedAt = new Date().toISOString();
                const updatedEvidence = {
                    ...(ticket.evidence || {}),
                    auto_consolidation: {
                        version: CONSOLIDATOR_VERSION,
                        bucket: 'STALE_CLEAN',
                        note: 'Duplicate usaw_lifters row was already removed; single surviving profile remains.',
                        surviving_lifter_id: plan.survivor?.lifter_id ?? null,
                        executed_at: resolvedAt
                    }
                };
                const { error } = await supabase
                    .from('admin_review_queue')
                    .update({ status: 'RESOLVED', resolved_at: resolvedAt, evidence: updatedEvidence })
                    .eq('id', ticket.id);
                if (error) {
                    summary.errors++;
                    console.error(`  ❌ Failed to close STALE_CLEAN ticket ${ticket.id}: ${error.message}`);
                } else {
                    summary.staleClosed++;
                }
            }
        }
    }

    // 5. Process Bucket A (Trivial Empty Orphans)
    if (bucketFilter === 'ALL' || bucketFilter === 'A') {
        for (const { ticket, plan } of classified) {
            if (plan.bucket !== 'BUCKET_A') continue;
            if (isDryRun) {
                summary.bucketAMerged++;
                if (isVerbose) {
                    console.log(`  [DRY RUN] Bucket A: Would merge empty orphan lifter_id=${plan.donor.lifter_id} -> survivor lifter_id=${plan.survivor.lifter_id} (${plan.survivor.athlete_name}, #${plan.survivor.membership_number})`);
                }
            } else {
                try {
                    const res = await executeMerge(supabase, {
                        ticket,
                        survivor: plan.survivor,
                        donor: plan.donor,
                        donorResults: plan.donorResults,
                        collisionPlan: plan.collisionPlan,
                        bucket: 'BUCKET_A'
                    });
                    summary.bucketAMerged++;
                    console.log(`  ✅ Bucket A merged: ${plan.survivor.athlete_name} (#${plan.survivor.membership_number}) donor=${res.donor_id} -> survivor=${res.survivor_id}`);
                } catch (err) {
                    summary.errors++;
                    console.error(`  ❌ Bucket A failed on ticket ${ticket.id}: ${err.message}`);
                }
            }
        }
    }

    // 6. Process Bucket B (Mandatory Sport80 Member-Page Verification for BOTH Profiles)
    const bucketBItems = (bucketFilter === 'ALL' || bucketFilter === 'B')
        ? classified.filter(item => item.plan.bucket === 'BUCKET_B')
        : [];

    if (bucketBItems.length > 0) {
        let browser = null;
        const sport80Cache = new Map();

        try {
            if (!skipSport80) {
                const needsBrowser = bucketBItems.some(item =>
                    (normalizeInternalId(item.plan.survivor.internal_id) ?? normalizeInternalId(item.plan.donor.internal_id)) !== null
                );
                if (needsBrowser) {
                    console.log(`🌐 Launching shared Puppeteer browser to verify ${bucketBItems.length} Bucket B ticket(s) against Sport80...`);
                    browser = await launchSharedBrowser();
                }
            }

            for (const { ticket, plan } of bucketBItems) {
                const internalId = normalizeInternalId(plan.survivor.internal_id) ?? normalizeInternalId(plan.donor.internal_id);
                let sport80History = null;

                if (internalId !== null && !skipSport80) {
                    if (sport80Cache.has(internalId)) {
                        sport80History = sport80Cache.get(internalId);
                    } else {
                        console.log(`  🔎 Scraping Sport80 member/${internalId} for ${plan.survivor.athlete_name} (#${plan.survivor.membership_number})...`);
                        sport80History = await scrapeSport80MemberHistory(browser, internalId, { isVerbose });
                        sport80Cache.set(internalId, sport80History);
                        summary.sport80MemberPagesScraped++;
                        if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
                    }
                }

                const verification = skipSport80
                    ? {
                        status: 'SKIPPED_DRY_RUN',
                        eligibleToMerge: false,
                        internal_id: internalId,
                        reason: 'Sport80 verification skipped via --skip-sport80 (dry-run only).'
                    }
                    : verifyBucketBAgainstSport80({
                        survivor: plan.survivor,
                        donor: plan.donor,
                        survivorResults: plan.survivorResults,
                        donorResults: plan.donorResults,
                        collisionPlan: plan.collisionPlan,
                        sport80History,
                        meetDateById
                    });

                const detail = {
                    ticket_id: ticket.id,
                    athlete_name: plan.survivor.athlete_name,
                    membership_number: plan.survivor.membership_number,
                    survivor_id: plan.survivor.lifter_id,
                    donor_id: plan.donor.lifter_id,
                    internal_id: internalId,
                    survivor_results: plan.survivorResults.length,
                    donor_results: plan.donorResults.length,
                    collisions: plan.collisionPlan.map(c => ({
                        meet_id: c.meet_id,
                        weight_class: c.weight_class,
                        type: c.collisionType,
                        action: c.action
                    })),
                    verification_status: verification.status,
                    eligible_to_merge: verification.eligibleToMerge,
                    reason: verification.reason
                };
                summary.bucketBDetails.push(detail);

                if (verification.eligibleToMerge) {
                    if (isDryRun) {
                        summary.bucketBVerifiedAndMerged++;
                        console.log(`  ✅ [DRY RUN] Bucket B VERIFIED: ${plan.survivor.athlete_name} (#${plan.survivor.membership_number}) donor=${plan.donor.lifter_id} (${plan.donorResults.length} res) -> survivor=${plan.survivor.lifter_id} (${plan.survivorResults.length} res, internal_id=${internalId})`);
                    } else {
                        try {
                            const res = await executeMerge(supabase, {
                                ticket,
                                survivor: plan.survivor,
                                donor: plan.donor,
                                donorResults: plan.donorResults,
                                collisionPlan: plan.collisionPlan,
                                sport80Verification: verification,
                                bucket: 'BUCKET_B'
                            });
                            summary.bucketBVerifiedAndMerged++;
                            console.log(`  ✅ Bucket B VERIFIED & MERGED: ${plan.survivor.athlete_name} (#${plan.survivor.membership_number}) donor=${res.donor_id} -> survivor=${res.survivor_id} (moved=${res.moved_results}, collisions_deleted=${res.deleted_collisions})`);
                        } catch (err) {
                            summary.errors++;
                            console.error(`  ❌ Bucket B merge failed on ticket ${ticket.id}: ${err.message}`);
                        }
                    }
                } else {
                    summary.bucketBHeldForManualReview++;
                    console.log(`  ⚠️ Bucket B HELD (${verification.status}): ${plan.survivor.athlete_name} (#${plan.survivor.membership_number}) — ${verification.reason}`);
                    if (isLive && !skipSport80) {
                        const updatedEvidence = {
                            ...(ticket.evidence || {}),
                            sport80_verification: verification
                        };
                        await supabase
                            .from('admin_review_queue')
                            .update({ evidence: updatedEvidence })
                            .eq('id', ticket.id);
                    }
                }
            }
        } finally {
            if (browser) {
                await browser.close().catch(() => {});
            }
        }
    }

    summary.bucketCSkipped = summary.countsByBucket.BUCKET_C;
    summary.executionTimeMs = Date.now() - startTime;

    console.log('\n================================================================');
    console.log(`[DUPLICATE PROFILE CONSOLIDATOR] ${isDryRun ? 'Dry-Run' : 'Live'} Complete`);
    console.log(`  Bucket A ${isDryRun ? 'Would Merge' : 'Merged'}:                ${summary.bucketAMerged}`);
    console.log(`  Bucket B Verified & ${isDryRun ? 'Would Merge' : 'Merged'}:     ${summary.bucketBVerifiedAndMerged}`);
    console.log(`  Bucket B Held for Manual Review:     ${summary.bucketBHeldForManualReview}`);
    console.log(`  Bucket C Skipped (Manual Review):    ${summary.bucketCSkipped}`);
    console.log(`  Stale Clean ${isDryRun ? 'Would Close' : 'Closed'}:             ${summary.staleClosed}`);
    console.log(`  Sport80 Member Pages Scraped:        ${summary.sport80MemberPagesScraped}`);
    console.log(`  Errors:                              ${summary.errors}`);
    console.log(`  Execution Time:                      ${summary.executionTimeMs}ms`);
    console.log('================================================================\n');

    console.log('__DUPLICATE_CONSOLIDATOR_SUMMARY_JSON__:' + JSON.stringify(summary));
    process.exit(summary.errors > 0 ? 1 : 0);
}

if (require.main === module) {
    main().catch(err => {
        console.error('Fatal Consolidator Error:', err);
        process.exit(1);
    });
}

module.exports = {
    CONSOLIDATOR_VERSION,
    selectCanonicalSurvivor,
    classifyScorecardCollision,
    classifyDuplicateTicket,
    verifyBucketBAgainstSport80,
    executeMerge
};
