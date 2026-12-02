#!/usr/bin/env node
/**
 * PRODUCTION: Automated Sport80 Member-Page Verifier for Pending Homonym Splits
 *
 * Audits PENDING `homonym_split` tickets in public.admin_review_queue by visiting
 * each sibling's Sport80 member page once in a single shared Puppeteer browser,
 * reconciling all usaw_meet_results rows across sibling lifter_ids against Sport80
 * meet histories, and annotating public.admin_review_queue.evidence with structured
 * Sport80 verification proof (`evidence.sport80_verification`) for batch approval.
 *
 * Safety Guarantees:
 *   1. Strictly annotate-only: NEVER mutates usaw_meet_results or usaw_lifters.
 *   2. Keeps queue ticket status = 'PENDING' for Admin User Interface approval.
 *   3. Never guesses internal_ids for homonyms missing internal_id.
 *   4. Uses paginated fetchAll() for all database queries.
 *
 * Usage:
 *   node scripts/production/verify-homonym-splits-sport80.js [options]
 *
 * Options:
 *   --dry-run, -d            Scrape and preview without writing to admin_review_queue
 *   --limit=<number>         Maximum pending tickets to process (default: 25)
 *   --queue-id=<id>          Target a single admin_review_queue.id
 *   --athlete-name=<name>    Target tickets matching athlete name (case-insensitive)
 *   --only-status=<status>   Target tickets with existing sport80_verification.status (e.g. PARTIAL)
 *   --re-verify              Re-scrape tickets that already have sport80_verification
 *   --delay=<ms>             Polite delay between member-page navigations (default: 1000)
 *   --verbose, -v            Print per-scorecard matching breakdown
 */

require('dotenv').config();
const fs = require('fs');
const minimist = require('minimist');
const puppeteer = require('puppeteer');
const { createClient } = require('@supabase/supabase-js');
const {
    VERIFICATION_VERSION,
    reconcileHomonymTicket
} = require('./lib/homonym-sport80-matcher');

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;

if (!supabaseUrl || !supabaseKey) {
    console.error('❌ Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY / SUPABASE_SECRET_KEY in environment.');
    process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey);

const MAX_HISTORY_PAGES = 50;

async function fetchAll(table, select, filterFn) {
    const allData = [];
    let page = 0;
    const PAGE_SIZE = 1000;
    while (true) {
        let query = supabase.from(table).select(select).range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);
        if (filterFn) query = filterFn(query);
        const { data, error } = await query;
        if (error) {
            throw new Error(`fetchAll failed on ${table}: ${error.message}`);
        }
        if (!data || data.length === 0) break;
        allData.push(...data);
        if (data.length < PAGE_SIZE) break;
        page++;
    }
    return allData;
}

function sanitizeAthleteName(rawName) {
    if (!rawName) return '';
    return rawName
        .replace(/\s*\(\d+\s+Distinct\s+Athletes\s+Collapsed\)\s*$/i, '')
        .replace(/\s*\(Person\s*\d+\)\s*$/i, '')
        .trim();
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
 * Scrape the complete meet history table from a single Sport80 member page.
 * Paginates through all Vuetify table pages and returns structured rows plus
 * inferred gender and membership number.
 */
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

        // Wait for either table rows or Vuetify's empty-table indicator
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
                scraped_gender: null,
                scraped_membership_number: null
            };
        }

        // Scrape membership number once from page chrome / inputs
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
        let extractedGender = null;
        let currentPage = 1;

        while (currentPage <= MAX_HISTORY_PAGES) {
            const pageExtract = await page.evaluate(() => {
                const thCells = Array.from(
                    document.querySelectorAll('.v-data-table__wrapper table thead th')
                );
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

                if (colMap.snatch === -1) {
                    colMap.snatch = headers.findIndex(h => h.includes('snatch') || h === 'sn');
                }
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

                const tbodyRows = Array.from(
                    document.querySelectorAll('.v-data-table__wrapper table tbody tr')
                );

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

            for (const row of pageExtract.rows) {
                allMeets.push(row);
                if (!extractedGender && row.category) {
                    const cat = row.category.toLowerCase();
                    if (cat.includes("women's") || cat.includes('girls') || cat.includes('female')) {
                        extractedGender = 'F';
                    } else if (cat.includes("men's") || cat.includes('boys') || cat.includes('male')) {
                        extractedGender = 'M';
                    }
                }
            }

            if (isVerbose) {
                console.log(`      📄 Member ${internalId} page ${currentPage}: ${pageExtract.rows.length} row(s) (${pageExtract.paginationText || 'single page'})`);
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

            // Wait for pagination text to advance (guards against stuck Vuetify page loops)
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
            error: null,
            meets: allMeets,
            scraped_gender: extractedGender,
            scraped_membership_number: scrapedMembershipNumber
        };
    } catch (err) {
        return {
            scrape_status: 'ERROR',
            error: err.message,
            meets: [],
            scraped_gender: null,
            scraped_membership_number: null
        };
    } finally {
        if (page) {
            try {
                if (!page.isClosed()) await page.close();
            } catch (_) { /* ignore */ }
        }
    }
}

async function loadSiblingsForTicket(athleteName, existingSplitPlan, primaryEntityId) {
    const byId = new Map();

    // 1. All usaw_lifters rows matching athlete_name (case-insensitive)
    if (athleteName) {
        const nameMatches = await fetchAll(
            'usaw_lifters',
            'lifter_id, athlete_name, membership_number, internal_id',
            q => q.ilike('athlete_name', athleteName)
        );
        for (const r of nameMatches) byId.set(Number(r.lifter_id), r);
    }

    // 2. Also include any lifter_ids explicitly referenced in split_plan or primary_entity_id
    const explicitIds = new Set();
    if (typeof primaryEntityId === 'number' && primaryEntityId > 0) explicitIds.add(primaryEntityId);
    if (Array.isArray(existingSplitPlan?.splits)) {
        for (const sp of existingSplitPlan.splits) {
            if (typeof sp.lifter_id === 'number' && sp.lifter_id > 0) explicitIds.add(sp.lifter_id);
        }
    }
    const missingIds = Array.from(explicitIds).filter(id => !byId.has(id));
    if (missingIds.length > 0) {
        const { data: extraRows } = await supabase
            .from('usaw_lifters')
            .select('lifter_id, athlete_name, membership_number, internal_id')
            .in('lifter_id', missingIds);
        for (const r of extraRows || []) byId.set(Number(r.lifter_id), r);
    }

    return Array.from(byId.values()).sort((a, b) => a.lifter_id - b.lifter_id);
}

async function loadScorecardsForSiblings(siblingIds) {
    if (!siblingIds || siblingIds.length === 0) return [];
    const results = [];

    for (let i = 0; i < siblingIds.length; i += 100) {
        const chunk = siblingIds.slice(i, i + 100);
        const rows = await fetchAll(
            'usaw_meet_results',
            'result_id, lifter_id, meet_id, meet_name, date, weight_class, body_weight_kg, best_snatch, best_cj, total, usaw_meets(meet_id, Meet, Date)',
            q => q.in('lifter_id', chunk)
        );
        for (const r of rows) {
            results.push({
                result_id: r.result_id,
                lifter_id: r.lifter_id,
                meet_id: r.meet_id,
                meet_name: r.usaw_meets?.Meet || r.meet_name || null,
                date: r.date || r.usaw_meets?.Date || null,
                result_date: r.date || null,
                meet_date: r.usaw_meets?.Date || null,
                weight_class: r.weight_class || null,
                body_weight_kg: r.body_weight_kg ?? null,
                best_snatch: r.best_snatch ?? null,
                best_cj: r.best_cj ?? null,
                total: r.total ?? null
            });
        }
    }

    return results.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || a.result_id - b.result_id);
}

async function main() {
    const startTime = Date.now();
    const args = minimist(process.argv.slice(2), {
        boolean: ['dry-run', 're-verify', 'skip-verified', 'verbose'],
        string: ['queue-id', 'athlete-name', 'only-status'],
        alias: { d: 'dry-run', v: 'verbose' },
        default: { limit: 25, delay: 1000, 'skip-verified': true }
    });

    const isDryRun = args['dry-run'] === true;
    const isReVerify = args['re-verify'] === true;
    const isVerbose = args.verbose === true;
    const targetQueueId = args['queue-id'] ? String(args['queue-id']).trim() : null;
    const athleteNameFilter = args['athlete-name'] ? String(args['athlete-name']).trim() : null;
    const onlyStatusFilter = args['only-status'] ? String(args['only-status']).trim().toUpperCase() : null;
    const batchLimit = parseInt(args.limit, 10) || 25;
    const delayMs = parseInt(args.delay, 10) || 1000;
    const skipVerified = !isReVerify && !targetQueueId && !onlyStatusFilter && args['skip-verified'] !== false;

    console.log('\n================================================================');
    console.log(`[HOMONYM SPORT80 VERIFIER] Starting (${VERIFICATION_VERSION})`);
    console.log(`Mode:           ${isDryRun ? 'DRY-RUN (Preview Only)' : 'LIVE (Annotate admin_review_queue Only)'}`);
    console.log(`Batch Limit:    ${batchLimit}`);
    console.log(`Skip Verified:  ${skipVerified}`);
    if (targetQueueId) console.log(`Target Queue:   ${targetQueueId}`);
    if (athleteNameFilter) console.log(`Athlete Filter: "${athleteNameFilter}"`);
    if (onlyStatusFilter) console.log(`Status Filter:  ${onlyStatusFilter}`);
    console.log('================================================================\n');

    // Fetch pending homonym_split tickets (paginated so --skip-verified always fills batchLimit)
    const allPending = await fetchAll(
        'admin_review_queue',
        'id, category, status, title, primary_entity_id, evidence, created_at',
        q => {
            let fq = q.eq('category', 'homonym_split').eq('status', 'PENDING').order('id', { ascending: true });
            if (targetQueueId) fq = fq.eq('id', targetQueueId);
            if (athleteNameFilter) fq = fq.ilike('evidence->>athlete_name', `%${athleteNameFilter}%`);
            return fq;
        }
    );

    const eligible = onlyStatusFilter
        ? allPending.filter(t => String(t.evidence?.sport80_verification?.status || '').toUpperCase() === onlyStatusFilter)
        : (skipVerified
            ? allPending.filter(t => !t.evidence?.sport80_verification)
            : allPending);

    const tickets = targetQueueId ? eligible : eligible.slice(0, batchLimit);

    if (tickets.length === 0) {
        console.log('No eligible PENDING homonym_split tickets found.');
        const emptySummary = {
            version: VERIFICATION_VERSION,
            isDryRun,
            ticketsProcessed: 0,
            verifiedComplete: 0,
            verifiedNoChangesNeeded: 0,
            partial: 0,
            missingInternalIds: 0,
            scrapeErrors: 0,
            totalReassignmentsProposed: 0,
            memberPagesScraped: 0,
            annotationsSaved: 0,
            annotationErrors: 0,
            executionTimeMs: Date.now() - startTime
        };
        console.log('__HOMONYM_VERIFY_SUMMARY_JSON__:' + JSON.stringify(emptySummary));
        process.exit(0);
    }

    console.log(`Found ${allPending.length} PENDING ticket(s); ${eligible.length} eligible; processing ${tickets.length}.\n`);

    const memberHistoryCache = new Map();
    let memberPagesScraped = 0;

    const counts = {
        VERIFIED_COMPLETE: 0,
        VERIFIED_NO_CHANGES_NEEDED: 0,
        PARTIAL: 0,
        MISSING_INTERNAL_IDS: 0,
        SCRAPE_ERROR: 0
    };
    let totalReassignmentsProposed = 0;
    let annotationsSaved = 0;
    let annotationErrors = 0;

    let browser = null;
    try {
        browser = await launchSharedBrowser();

        for (let i = 0; i < tickets.length; i++) {
            const ticket = tickets[i];
            const evidence = ticket.evidence || {};
            const athleteName = sanitizeAthleteName(
                evidence.athlete_name || evidence.split_plan?.originalAthleteName || ticket.title
            );

            console.log(`----------------------------------------------------------------`);
            console.log(`[${i + 1}/${tickets.length}] Queue #${ticket.id}: "${athleteName}"`);

            const siblings = await loadSiblingsForTicket(athleteName, evidence.split_plan, ticket.primary_entity_id);
            const scorecards = await loadScorecardsForSiblings(siblings.map(s => s.lifter_id));

            console.log(`  Siblings in usaw_lifters: ${siblings.length} | Scorecards in usaw_meet_results: ${scorecards.length}`);

            // Scrape each distinct non-null internal_id once (shared cache across the run)
            for (const sib of siblings) {
                if (sib.internal_id == null || String(sib.internal_id).trim() === '') {
                    console.log(`  ⚠️ Lifter #${sib.lifter_id} (Member #${sib.membership_number || 'N/A'}): missing internal_id — skipping Sport80 fetch`);
                    continue;
                }
                const key = String(sib.internal_id);
                if (!memberHistoryCache.has(key)) {
                    if (memberPagesScraped > 0 && delayMs > 0) {
                        await new Promise(resolve => setTimeout(resolve, delayMs));
                    }
                    console.log(`  🌐 Scraping Sport80 member/${key} (Lifter #${sib.lifter_id}, Member #${sib.membership_number || 'N/A'})...`);
                    const scraped = await scrapeSport80MemberHistory(browser, key, { isVerbose });
                    memberHistoryCache.set(key, scraped);
                    memberPagesScraped++;
                    if (scraped.scrape_status === 'OK') {
                        console.log(`     ✓ Extracted ${scraped.meets.length} meet row(s) (Gender: ${scraped.scraped_gender || '?'}, Member #: ${scraped.scraped_membership_number || 'N/A'})`);
                    } else {
                        console.warn(`     ❌ Scrape error: ${scraped.error}`);
                    }
                }
            }

            const { verification, updatedSplitPlan } = reconcileHomonymTicket({
                siblings,
                scorecards,
                sport80HistoriesByInternalId: memberHistoryCache,
                existingSplitPlan: evidence.split_plan
            });

            counts[verification.status] = (counts[verification.status] || 0) + 1;
            totalReassignmentsProposed += verification.totals.reassignments_needed;

            const icon = verification.batch_approvable ? '✅' : (verification.status === 'SCRAPE_ERROR' ? '❌' : '⚠️');
            console.log(`  ${icon} Status: ${verification.status} (batch_approvable: ${verification.batch_approvable})`);
            console.log(`     Scorecards: ${verification.totals.scorecards_total} total | ${verification.totals.unique_matches} unique (${verification.totals.already_correct} correct, ${verification.totals.reassignments_needed} to reassign) | ${verification.totals.ambiguous} ambiguous | ${verification.totals.unmatched} unmatched`);

            if (verification.reassignments.length > 0) {
                for (const mv of verification.reassignments) {
                    console.log(`     ↳ Move Result #${mv.result_id} ("${mv.meet_name}", ${mv.date}, ${mv.weight_class || '?'}, Total ${mv.total || '?'}): Lifter #${mv.from_lifter_id} -> Lifter #${mv.to_lifter_id} (Member #${mv.to_membership_number || 'N/A'})`);
                }
            }
            if (isVerbose && verification.unmatched_scorecards.length > 0) {
                for (const um of verification.unmatched_scorecards) {
                    console.log(`     ? Unmatched Result #${um.result_id} ("${um.meet_name}", ${um.date}, ${um.weight_class || '?'}, Total ${um.total || '?'}, currently Lifter #${um.current_lifter_id})`);
                }
            }
            if (isVerbose && verification.ambiguous_scorecards.length > 0) {
                for (const am of verification.ambiguous_scorecards) {
                    console.log(`     ? Ambiguous Result #${am.result_id} ("${am.meet_name}", ${am.date}): matched lifters [${am.candidate_lifter_ids.join(', ')}]`);
                }
            }

            if (!isDryRun) {
                const updatedEvidence = {
                    ...evidence,
                    distinct_athletes: siblings.length,
                    split_plan: updatedSplitPlan,
                    sport80_verification: verification
                };
                const { error: updErr } = await supabase
                    .from('admin_review_queue')
                    .update({
                        evidence: updatedEvidence
                    })
                    .eq('id', ticket.id);

                if (updErr) {
                    annotationErrors++;
                    console.error(`  ❌ Failed to annotate Queue #${ticket.id}: ${updErr.message}`);
                } else {
                    annotationsSaved++;
                    console.log(`  💾 Annotated Queue #${ticket.id} with sport80_verification proof (status kept PENDING).`);
                }
            }
        }
    } finally {
        if (browser) {
            await browser.close().catch(() => {});
        }
    }

    const summary = {
        version: VERIFICATION_VERSION,
        isDryRun,
        ticketsProcessed: tickets.length,
        verifiedComplete: counts.VERIFIED_COMPLETE,
        verifiedNoChangesNeeded: counts.VERIFIED_NO_CHANGES_NEEDED,
        partial: counts.PARTIAL,
        missingInternalIds: counts.MISSING_INTERNAL_IDS,
        scrapeErrors: counts.SCRAPE_ERROR,
        totalReassignmentsProposed,
        memberPagesScraped,
        annotationsSaved,
        annotationErrors,
        executionTimeMs: Date.now() - startTime
    };

    console.log('\n================================================================');
    console.log('[HOMONYM SPORT80 VERIFIER] Run Complete');
    console.log(`  Tickets Processed:          ${summary.ticketsProcessed}`);
    console.log(`  VERIFIED_COMPLETE:          ${summary.verifiedComplete}`);
    console.log(`  VERIFIED_NO_CHANGES_NEEDED: ${summary.verifiedNoChangesNeeded}`);
    console.log(`  PARTIAL:                    ${summary.partial}`);
    console.log(`  MISSING_INTERNAL_IDS:       ${summary.missingInternalIds}`);
    console.log(`  SCRAPE_ERROR:               ${summary.scrapeErrors}`);
    console.log(`  Reassignments Proposed:     ${summary.totalReassignmentsProposed}`);
    console.log(`  Sport80 Member Pages Scraped: ${summary.memberPagesScraped}`);
    console.log(`  Annotations Saved:          ${summary.annotationsSaved}`);
    console.log(`  Annotation Errors:          ${summary.annotationErrors}`);
    console.log(`  Execution Time:             ${summary.executionTimeMs}ms`);
    console.log('================================================================\n');

    console.log('__HOMONYM_VERIFY_SUMMARY_JSON__:' + JSON.stringify(summary));
    process.exit(annotationErrors > 0 ? 1 : 0);
}

main().catch(err => {
    console.error('Fatal Homonym Verifier Error:', err);
    process.exit(1);
});
