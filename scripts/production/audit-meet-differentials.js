#!/usr/bin/env node
/**
 * PRODUCTION: Read-Only Meet Differential Auditor (Database vs. Sport80)
 *
 * Scans one or more USA Weightlifting (USAW) meets and compares public.usaw_meet_results
 * against live Sport80 meet result pages (https://usaweightlifting.sport80.com/public/rankings/results/<id>).
 *
 * Two-stage shared-browser engine:
 *   - Stage 1 (Fast Count Check): Reads Sport80 pagination total and compares against DB count.
 *   - Stage 2 (Row-Level Differential): On any mismatched meet (unless --counts-only), paginates
 *     Sport80's full results table and computes exact missing_from_db, extra_in_db,
 *     sport80_duplicate_rows, and scorecard_mismatches arrays.
 *
 * Strictly read-only: NEVER mutates PostgreSQL or static shards.
 *
 * Usage:
 *   node scripts/production/audit-meet-differentials.js --meet-ids=7237
 *   node scripts/production/audit-meet-differentials.js --year=2026 --only-mismatches
 *   node scripts/production/audit-meet-differentials.js --start-date=2025-01-01 --end-date=2026-12-31 --limit=100 --offset=0
 *   node scripts/production/audit-meet-differentials.js --all --counts-only --only-mismatches
 */

require('dotenv').config();
const fs = require('fs');
const minimist = require('minimist');
const puppeteer = require('puppeteer');
const { createClient } = require('@supabase/supabase-js');
const { parseAgeAndWeightCategory } = require('../../utils/data_utils');

const AUDITOR_VERSION = 'v1.0-meet-differential-auditor';
const MAX_TABLE_PAGES = 100;

function normalizeName(name) {
    return String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function normalizeWeightClass(wc) {
    if (!wc) return '';
    const s = String(wc).toLowerCase().replace(/\s+/g, '');
    const m = s.match(/(\d+(?:\.\d+)?\+?)kg/);
    if (m) return `${m[1]}kg`;
    const m2 = s.match(/(\+?\d+(?:\.\d+)?\+?)/);
    return m2 ? m2[1] : s;
}

function parseNumeric(val) {
    if (val === null || val === undefined || val === '') return 0;
    const s = String(val).trim();
    if (!s || s === '-' || s === '---') return 0;
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : 0;
}

function parseSport80PaginationTotal(paginationText, fallbackRowCount = 0) {
    if (paginationText && typeof paginationText === 'string') {
        const match = paginationText.match(/of\s+(\d+)/i);
        if (match) {
            return parseInt(match[1], 10);
        }
    }
    return Number.isFinite(fallbackRowCount) ? fallbackRowCount : 0;
}

function hasNonEmptyValue(v) {
    return v !== null && v !== undefined && String(v).trim() !== '';
}

function getLifterMeta(row) {
    const joined = Array.isArray(row.usaw_lifters) ? row.usaw_lifters[0] : row.usaw_lifters;
    const internalId = row.internal_id ?? joined?.internal_id ?? null;
    const membershipNumber = row.membership_number ?? joined?.membership_number ?? null;
    return {
        internal_id: hasNonEmptyValue(internalId) ? Number(internalId) : null,
        membership_number: hasNonEmptyValue(membershipNumber) ? membershipNumber : null
    };
}

/**
 * Pure-logic row-level differential between DB usaw_meet_results rows and scraped Sport80 rows.
 * Prefers matching Sport80-verified DB profiles (internal_id, membership_number) first so
 * exact-duplicate extra rows always point at the unverified orphan profile.
 */
function diffMeetRows(dbRows = [], sport80Rows = []) {
    const dbNorm = dbRows.map((r, idx) => {
        const meta = getLifterMeta(r);
        return {
            idx,
            raw: r,
            internal_id: meta.internal_id,
            membership_number: meta.membership_number,
            name: normalizeName(r.lifter_name),
            wc: normalizeWeightClass(r.weight_class),
            total: parseNumeric(r.total),
            snatch: parseNumeric(r.best_snatch),
            cj: parseNumeric(r.best_cj),
            matched: false
        };
    });

    // Sort verified profiles ahead of unverified orphans so Sport80 matches anchor to the verified row
    dbNorm.sort((a, b) => {
        const aInt = a.internal_id !== null ? 1 : 0;
        const bInt = b.internal_id !== null ? 1 : 0;
        if (aInt !== bInt) return bInt - aInt;

        const aMem = a.membership_number !== null ? 1 : 0;
        const bMem = b.membership_number !== null ? 1 : 0;
        if (aMem !== bMem) return bMem - aMem;

        return Number(a.raw.lifter_id || 0) - Number(b.raw.lifter_id || 0);
    });

    const s80Norm = sport80Rows.map((r, idx) => ({
        idx,
        raw: r,
        name: normalizeName(r.lifter_name),
        wc: normalizeWeightClass(r.weight_class),
        total: parseNumeric(r.total),
        snatch: parseNumeric(r.best_snatch),
        cj: parseNumeric(r.best_cj),
        matched: false
    }));

    const matchedKeys = new Set();
    const matchedDbByKey = new Map();
    const scorecardMismatches = [];

    function runMatchPass(predicate, recordScorecardDiff = false) {
        for (const s of s80Norm) {
            if (s.matched) continue;
            const found = dbNorm.find(d => !d.matched && predicate(d, s));
            if (found) {
                s.matched = true;
                found.matched = true;
                const key = `${s.name}|${s.wc}|${s.total}`;
                matchedKeys.add(key);
                if (!matchedDbByKey.has(key)) {
                    matchedDbByKey.set(key, found);
                }
                if (recordScorecardDiff && (found.total !== s.total || found.snatch !== s.snatch || found.cj !== s.cj)) {
                    scorecardMismatches.push({
                        result_id: found.raw.result_id,
                        lifter_id: found.raw.lifter_id,
                        lifter_name: found.raw.lifter_name,
                        weight_class: found.raw.weight_class,
                        db: { best_snatch: found.snatch, best_cj: found.cj, total: found.total },
                        sport80: { best_snatch: s.snatch, best_cj: s.cj, total: s.total }
                    });
                }
            }
        }
    }

    // Pass 1: exact (name, weight_class, total, snatch, cj)
    runMatchPass((d, s) => d.name === s.name && d.wc === s.wc && d.total === s.total && d.snatch === s.snatch && d.cj === s.cj);
    // Pass 2: (name, weight_class, total)
    runMatchPass((d, s) => d.name === s.name && d.wc === s.wc && d.total === s.total);
    // Pass 3: (name, total) even if weight_class formatting differs
    runMatchPass((d, s) => d.name === s.name && d.total === s.total);
    // Pass 4: (name, weight_class) — athlete present in both, but lifts/total differ
    runMatchPass((d, s) => d.name === s.name && d.wc === s.wc, true);

    const missingFromDb = [];
    const sport80DuplicateRows = [];
    for (const s of s80Norm) {
        if (s.matched) continue;
        const key = `${s.name}|${s.wc}|${s.total}`;
        const summary = {
            lifter_name: s.raw.lifter_name,
            age_category: s.raw.age_category || null,
            weight_class: s.raw.weight_class || null,
            body_weight_kg: s.raw.body_weight_kg ?? null,
            best_snatch: s.raw.best_snatch ?? null,
            best_cj: s.raw.best_cj ?? null,
            total: s.raw.total ?? null,
            internal_id: s.raw.internal_id ?? null
        };
        if (matchedKeys.has(key)) {
            sport80DuplicateRows.push(summary);
        } else {
            missingFromDb.push(summary);
        }
    }

    const extraInDb = dbNorm
        .filter(d => !d.matched)
        .map(d => {
            const dupMatch = matchedDbByKey.get(`${d.name}|${d.wc}|${d.total}`) || null;
            return {
                result_id: d.raw.result_id,
                lifter_id: d.raw.lifter_id,
                internal_id: d.internal_id,
                membership_number: d.membership_number,
                lifter_name: d.raw.lifter_name,
                age_category: d.raw.age_category || null,
                weight_class: d.raw.weight_class || null,
                body_weight_kg: d.raw.body_weight_kg ?? null,
                best_snatch: d.raw.best_snatch ?? null,
                best_cj: d.raw.best_cj ?? null,
                total: d.raw.total ?? null,
                date: d.raw.date || null,
                duplicate_of_result: dupMatch ? {
                    result_id: dupMatch.raw.result_id,
                    lifter_id: dupMatch.raw.lifter_id,
                    internal_id: dupMatch.internal_id,
                    membership_number: dupMatch.membership_number
                } : null
            };
        });

    return {
        missing_from_db: missingFromDb,
        extra_in_db: extraInDb,
        sport80_duplicate_rows: sport80DuplicateRows,
        scorecard_mismatches: scorecardMismatches
    };
}

function classifyMeetStatus(dbCount, sport80Count, diffResult = null) {
    if (diffResult) {
        const hasMissing = diffResult.missing_from_db.length > 0;
        const hasExtra = diffResult.extra_in_db.length > 0;
        if (hasMissing && hasExtra) return 'BOTH_MISSING_AND_EXTRA';
        if (hasMissing) return 'MISSING_IN_DB';
        if (hasExtra) return 'EXTRA_IN_DB';
        if (diffResult.sport80_duplicate_rows.length > 0 && sport80Count > dbCount) return 'SPORT80_DUPLICATES_ONLY';
        if (diffResult.scorecard_mismatches.length > 0) return 'SCORECARD_MISMATCH';
        if (dbCount === sport80Count) return 'MATCH';
    }
    if (dbCount === sport80Count) return 'MATCH';
    return sport80Count > dbCount ? 'MISSING_IN_DB' : 'EXTRA_IN_DB';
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

/**
 * Extract the current Vuetify table page rows from a Sport80 meet results page.
 */
async function extractMeetTablePage(page) {
    const raw = await page.evaluate(() => {
        const thCells = Array.from(document.querySelectorAll('.v-data-table__wrapper table thead th'));
        const headers = thCells.map(th => th.textContent.trim().toLowerCase());

        const colMap = {
            lifter: headers.findIndex(h => h === 'lifter' || h.includes('athlete') || h.includes('lifter name')),
            category: headers.findIndex(h => h.includes('category') || h.includes('division') || h === 'age category'),
            bodyweight: headers.findIndex(h => h.includes('body weight') || h.includes('bodyweight') || h === 'bw'),
            bestSnatch: headers.findIndex(h => h.includes('best snatch')),
            bestCj: headers.findIndex(h => h.includes('best c&j') || h.includes('best clean')),
            total: headers.findIndex(h => h === 'total' || h.includes('total'))
        };

        // Fallback column positions matching standard Sport80 meet results table
        if (colMap.category === -1) colMap.category = 2;
        if (colMap.lifter === -1) colMap.lifter = 3;
        if (colMap.bodyweight === -1) colMap.bodyweight = 4;
        if (colMap.bestSnatch === -1) colMap.bestSnatch = 8;
        if (colMap.bestCj === -1) colMap.bestCj = 12;
        if (colMap.total === -1) colMap.total = 13;

        const tbodyRows = Array.from(document.querySelectorAll('.v-data-table__wrapper table tbody tr'));
        const rows = [];

        for (const tr of tbodyRows) {
            const cells = Array.from(tr.querySelectorAll('td'));
            if (cells.length < 4) continue;
            const texts = cells.map(td => td.textContent.replace(/\s+/g, ' ').trim());
            const firstText = texts[0] || '';
            if (/^no data available$/i.test(firstText) || /^no matching records/i.test(firstText)) continue;
            if (texts[6] === 'Snatch Lift 1') continue;

            // Try to extract Sport80 member internal_id if linked
            let internalId = null;
            const memberLink = tr.querySelector('a[href*="/member/"]');
            if (memberLink && memberLink.href) {
                const m = memberLink.href.match(/\/member\/(\d+)/);
                if (m) internalId = parseInt(m[1], 10);
            }

            rows.push({
                rawCategory: texts[colMap.category] || '',
                lifter_name: texts[colMap.lifter] || '',
                body_weight_kg: texts[colMap.bodyweight] || null,
                best_snatch: texts[colMap.bestSnatch] || null,
                best_cj: texts[colMap.bestCj] || null,
                total: texts[colMap.total] || null,
                internal_id: internalId
            });
        }

        const paginationEl = document.querySelector('.v-data-footer__pagination');
        const paginationText = paginationEl ? paginationEl.textContent.trim() : null;
        return { rows, paginationText };
    });

    const parsedRows = raw.rows.map(r => {
        const parsed = parseAgeAndWeightCategory(r.rawCategory || '');
        return {
            lifter_name: r.lifter_name,
            age_category: parsed?.ageCategory || r.rawCategory || null,
            weight_class: parsed?.weightClass || null,
            body_weight_kg: r.body_weight_kg ? parseNumeric(r.body_weight_kg) : null,
            best_snatch: r.best_snatch !== null ? parseNumeric(r.best_snatch) : null,
            best_cj: r.best_cj !== null ? parseNumeric(r.best_cj) : null,
            total: r.total !== null ? parseNumeric(r.total) : null,
            internal_id: r.internal_id
        };
    });

    return {
        rows: parsedRows,
        paginationText: raw.paginationText
    };
}

/**
 * Inspect a single Sport80 meet page:
 *   Stage 1: read total count from pagination footer.
 *   Stage 2: if needFullRows is true, paginate and collect all rows.
 */
async function inspectSport80Meet(browser, sport80Id, { needFullRows = false, isVerbose = false } = {}) {
    const url = `https://usaweightlifting.sport80.com/public/rankings/results/${sport80Id}`;
    let page = null;

    try {
        page = await browser.newPage();
        await page.setViewport({ width: 1500, height: 1000 });
        await page.setUserAgent(
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
        );

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

        await page.waitForFunction(() => {
            const rows = document.querySelectorAll('.v-data-table__wrapper table tbody tr');
            if (rows.length > 0) return true;
            const text = (document.body?.innerText || '').toLowerCase();
            return text.includes('no data available') || text.includes('no matching records');
        }, { timeout: 20000 });
        await new Promise(resolve => setTimeout(resolve, 1500));

        const firstPage = await extractMeetTablePage(page);
        const totalCount = parseSport80PaginationTotal(firstPage.paginationText, firstPage.rows.length);

        if (!needFullRows) {
            return {
                ok: true,
                url,
                sport80_count: totalCount,
                rows: null,
                page: null
            };
        }

        const allRows = [...firstPage.rows];
        let prevPagination = firstPage.paginationText;
        let pageNum = 1;

        while (pageNum < MAX_TABLE_PAGES) {
            if (isVerbose) {
                console.log(`      📄 Sport80 meet ${sport80Id} page ${pageNum}: ${allRows.length}/${totalCount} rows (${prevPagination || 'single page'})`);
            }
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
                }, { timeout: 10000 }, prevPagination);
                await new Promise(resolve => setTimeout(resolve, 700));
                advanced = true;
            } catch (_) {
                advanced = false;
            }
            if (!advanced) break;

            const nextPage = await extractMeetTablePage(page);
            allRows.push(...nextPage.rows);
            prevPagination = nextPage.paginationText;
            pageNum++;
        }

        return {
            ok: true,
            url,
            sport80_count: totalCount,
            rows: allRows
        };
    } catch (err) {
        return {
            ok: false,
            url,
            sport80_count: null,
            rows: null,
            error: err.message
        };
    } finally {
        if (page) {
            await page.close().catch(() => {});
        }
    }
}

async function fetchCandidateMeets(db, { meetIds, startDate, endDate, limit, offset }) {
    const out = [];
    const PAGE = 1000;
    let currentOffset = offset || 0;

    while (true) {
        const remaining = limit ? (limit - out.length) : PAGE;
        if (remaining <= 0) break;
        const pageSize = Math.min(PAGE, remaining);

        let q = db
            .from('usaw_meets')
            .select('meet_id, Meet, Date, meet_internal_id')
            .not('meet_internal_id', 'is', null)
            .order('Date', { ascending: false })
            .order('meet_id', { ascending: false })
            .range(currentOffset, currentOffset + pageSize - 1);

        if (meetIds && meetIds.length > 0) q = q.in('meet_id', meetIds);
        if (startDate) q = q.gte('Date', startDate);
        if (endDate) q = q.lte('Date', endDate);

        const { data, error } = await q;
        if (error) throw new Error(`Failed to query public.usaw_meets: ${error.message}`);
        if (!data || data.length === 0) break;

        out.push(...data);
        if (data.length < pageSize) break;
        currentOffset += data.length;
    }

    return out;
}

async function fetchMeetResultsFromDb(db, meetId) {
    const out = [];
    const PAGE = 1000;
    let offset = 0;
    while (true) {
        const { data, error } = await db
            .from('usaw_meet_results')
            .select('result_id, lifter_id, lifter_name, age_category, weight_class, body_weight_kg, best_snatch, best_cj, total, date, usaw_lifters (internal_id, membership_number)')
            .eq('meet_id', meetId)
            .order('result_id', { ascending: true })
            .range(offset, offset + PAGE - 1);
        if (error) throw new Error(`Failed to query usaw_meet_results for meet ${meetId}: ${error.message}`);
        if (!data || data.length === 0) break;
        out.push(...data);
        if (data.length < PAGE) break;
        offset += PAGE;
    }
    return out;
}

function buildDuplicateReviewPayload(meetRecord, extraRow) {
    if (!extraRow || !extraRow.duplicate_of_result) return null;
    if (Number(extraRow.lifter_id) === Number(extraRow.duplicate_of_result.lifter_id)) return null;

    const dup = extraRow.duplicate_of_result;
    const memDisplay = dup.membership_number || extraRow.membership_number || 'N/A';
    const internalIds = [dup.internal_id, extraRow.internal_id].filter(v => v !== null && v !== undefined);

    return {
        category: 'duplicate_profile',
        status: 'PENDING',
        title: `Duplicate Profile Records: ${extraRow.lifter_name} (Member #${memDisplay})`,
        primary_entity_type: 'usaw_lifters',
        primary_entity_id: extraRow.lifter_id,
        candidate_entity_type: 'usaw_lifters',
        candidate_entity_id: dup.lifter_id,
        confidence_score: 90,
        evidence: {
            source: 'meet_differential_auditor',
            issue_type: 'duplicate_profile',
            display_former_name: false,
            primary_name: extraRow.lifter_name,
            candidate_name: extraRow.lifter_name,
            membership_number: dup.membership_number ?? extraRow.membership_number ?? null,
            internal_ids: internalIds,
            meet_id: meetRecord.meet_id,
            meet_name: meetRecord.meet_name,
            meet_date: meetRecord.date,
            sport80_url: meetRecord.sport80_url,
            extra_result_id: extraRow.result_id,
            verified_result_id: dup.result_id,
            scorecard: {
                weight_class: extraRow.weight_class,
                best_snatch: extraRow.best_snatch,
                best_cj: extraRow.best_cj,
                total: extraRow.total
            },
            note: `Exact duplicate scorecard detected on Meet #${meetRecord.meet_id} (${meetRecord.meet_name}): unverified result_id=${extraRow.result_id} (lifter_id=${extraRow.lifter_id}) duplicates verified result_id=${dup.result_id} (lifter_id=${dup.lifter_id}).`,
            detected_at: new Date().toISOString()
        }
    };
}

async function stageOrphanDuplicateForReview(db, meetRecord, extraRow) {
    const payload = buildDuplicateReviewPayload(meetRecord, extraRow);
    if (!payload) return { action: 'not_eligible' };

    const pId = payload.primary_entity_id;
    const cId = payload.candidate_entity_id;

    const { data: existing, error: checkErr } = await db
        .from('admin_review_queue')
        .select('id')
        .eq('category', 'duplicate_profile')
        .eq('status', 'PENDING')
        .or(`and(primary_entity_id.eq.${pId},candidate_entity_id.eq.${cId}),and(primary_entity_id.eq.${cId},candidate_entity_id.eq.${pId})`);

    if (checkErr) {
        throw new Error(`Failed to check existing admin_review_queue tickets: ${checkErr.message}`);
    }
    if (existing && existing.length > 0) {
        return { action: 'skipped_existing', ticket_id: existing[0].id };
    }

    const { data: inserted, error: insErr } = await db
        .from('admin_review_queue')
        .insert(payload)
        .select('id')
        .single();

    if (insErr) {
        throw new Error(`Failed to stage admin_review_queue ticket: ${insErr.message}`);
    }

    return { action: 'staged', ticket_id: inserted?.id || null };
}

async function main() {
    const startTime = Date.now();
    const args = minimist(process.argv.slice(2), {
        boolean: ['all', 'counts-only', 'only-mismatches', 'stage-review', 'verbose'],
        string: ['meet-ids', 'year', 'start-date', 'end-date'],
        alias: { v: 'verbose' },
        default: { delay: 500 }
    });

    const meetIds = args['meet-ids']
        ? String(args['meet-ids']).split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isFinite)
        : null;
    const year = args.year ? parseInt(String(args.year).trim(), 10) : null;
    const startDate = args['start-date'] || (year ? `${year}-01-01` : null);
    const endDate = args['end-date'] || (year ? `${year}-12-31` : null);
    const scanAll = args.all === true;
    const limit = args.limit ? parseInt(args.limit, 10) : null;
    const offset = args.offset ? parseInt(args.offset, 10) : 0;
    const countsOnly = args['counts-only'] === true;
    const onlyMismatches = args['only-mismatches'] === true;
    const stageReview = args['stage-review'] === true;
    const delayMs = Math.max(0, parseInt(args.delay, 10) || 500);
    const isVerbose = args.verbose === true;

    if (!meetIds && !startDate && !endDate && !scanAll) {
        console.error('❌ Specify a scope: --meet-ids=<ids>, --year=<YYYY>, --start-date/--end-date, or --all');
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
    console.log(`[MEET DIFFERENTIAL AUDITOR] ${stageReview ? 'Audit + Stage Orphan Duplicates to Review Queue' : 'Read-Only Scan'}`);
    console.log(`  Scope: meetIds=${meetIds ? meetIds.join(',') : 'none'} | startDate=${startDate || 'any'} | endDate=${endDate || 'any'} | all=${scanAll} | limit=${limit || 'none'} | countsOnly=${countsOnly} | stageReview=${stageReview}`);
    console.log('================================================================\n');

    const candidateMeets = await fetchCandidateMeets(supabase, { meetIds, startDate, endDate, limit, offset });
    console.log(`📋 Loaded ${candidateMeets.length} meet(s) to audit.\n`);

    const summary = {
        version: AUDITOR_VERSION,
        scope: { meetIds, year, startDate, endDate, all: scanAll, limit, offset, countsOnly, onlyMismatches, stageReview },
        meetsScanned: 0,
        matched: 0,
        missingInDbCount: 0,
        extraInDbCount: 0,
        bothMissingAndExtraCount: 0,
        sport80DuplicatesOnlyCount: 0,
        stagedForReview: 0,
        stagedSkippedExisting: 0,
        scrapeErrors: 0,
        durationMs: 0,
        meets: []
    };

    if (candidateMeets.length === 0) {
        summary.durationMs = Date.now() - startTime;
        console.log('__MEET_DIFF_SUMMARY_JSON__:' + JSON.stringify(summary));
        process.exit(0);
    }

    let browser = null;
    try {
        browser = await launchSharedBrowser();

        for (let i = 0; i < candidateMeets.length; i++) {
            const meet = candidateMeets[i];
            const meetId = meet.meet_id;
            const sport80Id = meet.meet_internal_id;

            const { count: dbCount, error: cntErr } = await supabase
                .from('usaw_meet_results')
                .select('*', { count: 'exact', head: true })
                .eq('meet_id', meetId);
            if (cntErr) {
                summary.scrapeErrors++;
                console.error(`  ❌ [${i + 1}/${candidateMeets.length}] Meet ${meetId}: DB count error: ${cntErr.message}`);
                continue;
            }

            // Stage 1: fast count check (or immediate full scrape if single-meet explicit diff)
            const stage1 = await inspectSport80Meet(browser, sport80Id, { needFullRows: false, isVerbose });
            summary.meetsScanned++;

            if (!stage1.ok) {
                summary.scrapeErrors++;
                console.error(`  ❌ [${i + 1}/${candidateMeets.length}] Meet ${meetId} (${meet.Meet}): Sport80 error: ${stage1.error}`);
                summary.meets.push({
                    meet_id: meetId,
                    meet_name: meet.Meet,
                    date: meet.Date,
                    sport80_id: sport80Id,
                    sport80_url: stage1.url,
                    db_count: dbCount || 0,
                    sport80_count: null,
                    delta: null,
                    status: 'SCRAPE_ERROR',
                    error: stage1.error,
                    missing_from_db: [],
                    extra_in_db: [],
                    sport80_duplicate_rows: [],
                    scorecard_mismatches: []
                });
                continue;
            }

            const safeDbCount = dbCount || 0;
            const s80Count = stage1.sport80_count;
            const delta = s80Count - safeDbCount;

            let diffResult = null;
            if (delta !== 0 && !countsOnly) {
                const stage2 = await inspectSport80Meet(browser, sport80Id, { needFullRows: true, isVerbose });
                if (stage2.ok && Array.isArray(stage2.rows)) {
                    const dbRows = await fetchMeetResultsFromDb(supabase, meetId);
                    diffResult = diffMeetRows(dbRows, stage2.rows);
                }
            }

            const status = classifyMeetStatus(safeDbCount, s80Count, diffResult);
            if (status === 'MATCH') summary.matched++;
            else if (status === 'MISSING_IN_DB') summary.missingInDbCount++;
            else if (status === 'EXTRA_IN_DB') summary.extraInDbCount++;
            else if (status === 'BOTH_MISSING_AND_EXTRA') summary.bothMissingAndExtraCount++;
            else if (status === 'SPORT80_DUPLICATES_ONLY') summary.sport80DuplicatesOnlyCount++;

            const record = {
                meet_id: meetId,
                meet_name: meet.Meet,
                date: meet.Date,
                sport80_id: sport80Id,
                sport80_url: stage1.url,
                db_count: safeDbCount,
                sport80_count: s80Count,
                delta,
                status,
                missing_from_db: diffResult ? diffResult.missing_from_db : [],
                extra_in_db: diffResult ? diffResult.extra_in_db : [],
                sport80_duplicate_rows: diffResult ? diffResult.sport80_duplicate_rows : [],
                scorecard_mismatches: diffResult ? diffResult.scorecard_mismatches : []
            };

            if (!onlyMismatches || status !== 'MATCH') {
                summary.meets.push(record);
            }

            const icon = status === 'MATCH' ? '✅' : '⚠️';
            const deltaStr = delta > 0 ? `+${delta}` : `${delta}`;
            console.log(`  ${icon} [${i + 1}/${candidateMeets.length}] Meet ${meetId} (${meet.Date || 'n/a'}) "${meet.Meet}": DB=${safeDbCount}, Sport80=${s80Count} (delta=${deltaStr}, status=${status})`);
            if (diffResult) {
                for (const m of diffResult.missing_from_db) {
                    console.log(`      ➕ MISSING IN DB: ${m.lifter_name} (${m.weight_class || 'n/a'}, Sn=${m.best_snatch}, CJ=${m.best_cj}, Tot=${m.total})`);
                }
                for (const e of diffResult.extra_in_db) {
                    const dupNote = e.duplicate_of_result
                        ? ` [duplicate of result_id=${e.duplicate_of_result.result_id}, lifter_id=${e.duplicate_of_result.lifter_id}, internal_id=${e.duplicate_of_result.internal_id ?? 'null'}]`
                        : '';
                    console.log(`      ➖ EXTRA IN DB:   result_id=${e.result_id}, lifter_id=${e.lifter_id} (internal_id=${e.internal_id ?? 'null'}, mem=${e.membership_number ?? 'null'}), ${e.lifter_name} (${e.weight_class || 'n/a'}, Sn=${e.best_snatch}, CJ=${e.best_cj}, Tot=${e.total})${dupNote}`);

                    if (stageReview && e.duplicate_of_result) {
                        const stageOutcome = await stageOrphanDuplicateForReview(supabase, record, e);
                        if (stageOutcome.action === 'staged') {
                            summary.stagedForReview++;
                            e.staged_ticket_id = stageOutcome.ticket_id;
                            console.log(`         📋 Staged duplicate_profile review ticket #${stageOutcome.ticket_id} (${e.lifter_id} -> ${e.duplicate_of_result.lifter_id})`);
                        } else if (stageOutcome.action === 'skipped_existing') {
                            summary.stagedSkippedExisting++;
                            e.staged_ticket_id = stageOutcome.ticket_id;
                            console.log(`         ⏭️ Existing PENDING duplicate_profile ticket #${stageOutcome.ticket_id} already covers (${e.lifter_id}, ${e.duplicate_of_result.lifter_id})`);
                        }
                    }
                }
                for (const dup of diffResult.sport80_duplicate_rows) {
                    console.log(`      🔁 SPORT80 DUP:   ${dup.lifter_name} (${dup.weight_class || 'n/a'}, Tot=${dup.total})`);
                }
            }

            if (delayMs > 0 && i < candidateMeets.length - 1) {
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        }
    } finally {
        if (browser) {
            await browser.close().catch(() => {});
        }
    }

    summary.durationMs = Date.now() - startTime;

    console.log('\n================================================================');
    console.log('[MEET DIFFERENTIAL AUDITOR] Complete');
    console.log(`  Meets Scanned:            ${summary.meetsScanned}`);
    console.log(`  Matched:                  ${summary.matched}`);
    console.log(`  Missing in DB:            ${summary.missingInDbCount}`);
    console.log(`  Extra in DB:              ${summary.extraInDbCount}`);
    console.log(`  Both Missing & Extra:     ${summary.bothMissingAndExtraCount}`);
    console.log(`  Sport80 Duplicates Only:  ${summary.sport80DuplicatesOnlyCount}`);
    console.log(`  Scrape Errors:            ${summary.scrapeErrors}`);
    console.log(`  Execution Time:           ${summary.durationMs}ms`);
    console.log('================================================================\n');

    console.log('__MEET_DIFF_SUMMARY_JSON__:' + JSON.stringify(summary));
    process.exit(0);
}

if (require.main === module) {
    main().catch(err => {
        console.error('Fatal Meet Differential Auditor Error:', err);
        process.exit(1);
    });
}

module.exports = {
    AUDITOR_VERSION,
    parseSport80PaginationTotal,
    normalizeWeightClass,
    diffMeetRows,
    classifyMeetStatus,
    buildDuplicateReviewPayload
};
