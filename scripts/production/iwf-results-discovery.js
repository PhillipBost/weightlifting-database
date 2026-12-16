'use strict';

const { page, detail, reconcile, eastern } = require('./lib/iwf-publications');
const DOWNLOADS = 'https://iwf.sport/downloads/?category=5';

async function readArchive(client) {
    const rows = [];
    for (;;) {
        let query = client.from('iwf_archive_coverage').select('*').order('db_meet_id').limit(500);
        if (rows.length) query = query.gt('db_meet_id', rows.at(-1).db_meet_id);
        const { data, error } = await query;
        if (error) throw new Error('Archive coverage unavailable: ' + error.message);
        if (!data.length) return rows;
        rows.push(...data);
    }
}

async function fetchPage(url) {
    const target = new URL(url);
    for (let hop = 0; hop < 4; hop++) {
        const u = new URL(url);
        if (u.origin !== 'https://iwf.sport' || u.pathname !== target.pathname ||
            ['event_id', 'event_year', 'category', 'dlpage'].some(k => u.searchParams.get(k) !== target.searchParams.get(k)))
            throw new Error('Unexpected publication redirect');
        const response = await fetch(u, { signal: AbortSignal.timeout(20000), redirect: 'manual' });
        if (response.ok) return response.text();
        if (response.status < 300 || response.status >= 400 || !response.headers.has('location'))
            throw new Error('Source returned ' + response.status);
        url = new URL(response.headers.get('location'), u).href;
    }
    throw new Error('Too many publication redirects');
}

function range(args, year) {
    const options = require('minimist')(args, { string: ['from-year', 'to-year'] });
    const from = Number(options['from-year'] ?? 1998);
    const to = Number(options['to-year'] ?? year);
    if (![from, to].every(Number.isInteger) || from < 1998 || from > to || to > year)
        throw new Error('Invalid archive years');
    return { from, to };
}

async function discover({ endpoints, archive, from, to, read = fetchPage, now = eastern }) {
    const errors = [], docs = [], visited = new Set();
    const issue = (source_url, message) => errors.push({ source_url, message });
    async function scan(url, year, downloads, expected) {
        const queue = [url];
        const documents = new Set();
        while (queue.length) {
            const current = queue.shift();
            if (visited.has(current)) continue;
            visited.add(current);
            try {
                const data = page(await read(current), current, downloads);
                for (const id of data.documents) documents.add(id);
                for (const error of data.errors) issue(current, error);
                for (const p of data.publications) docs.push({ ...p, year });
                queue.push(...data.pages.filter(next => !visited.has(next)));
            } catch (err) { issue(current, err.message); }
        }
        if (expected && documents.size < expected) issue(url, 'Found ' + documents.size + ' of ' + expected + ' listed documents');
    }
    for (const endpoint of endpoints) await scan(endpoint.url, endpoint.year, false);
    try {
        const index = page(await read(DOWNLOADS), DOWNLOADS, true);
        if (!index.categories.length) issue(DOWNLOADS, 'Missing event document year index');
        for (const category of index.categories) {
            if (category.year >= from && category.year <= to) await scan(category.url, category.year, true, category.expected);
        }
    } catch (err) { issue(DOWNLOADS, err.message); }

    const unique = [...new Map(docs.map(p => [JSON.stringify([p.source_url, p.year, p.title, p.competition_date]), p])).values()];
    const pending = unique.filter(p => p.type === 'listing');
    async function inspect() {
        while (pending.length) {
            const p = pending.shift();
            try { Object.assign(p, detail(await read(p.source_url))); }
            catch (err) { issue(p.source_url, err.message); }
        }
    }
    await Promise.all([inspect(), inspect()]);
    const discovered_at = now();
    const findings = reconcile(unique, archive, discovered_at);
    const summary = { new_results: 0, revised_results: 0, previously_imported: 0, start_list_only: 0, unresolved: 0 };
    for (const finding of findings) summary[finding.status]++;
    return { schema_version: 1, discovered_at, from_year: from, to_year: to,
        coverage_complete: !errors.length, summary, findings, source_errors: errors };
}

async function main() {
    const config = require('./iwf-config');
    const years = range(process.argv.slice(2), Number(eastern().slice(0, 4)));
    const result = await discover({ ...years, endpoints: config.getEndpointsToScrape(years.from, years.to),
        archive: await readArchive(config.supabaseIWF) });
    const line = '__IWF_DISCOVERY_SUMMARY_JSON__:' + JSON.stringify(result);
    if (Buffer.byteLength(line) > 3900000) throw new Error('Discovery exceeds worker log capacity. Request fewer years.');
    console.log(line);
}

if (require.main === module) main().catch(err => { console.error(err.message); process.exitCode = 1; });
module.exports = { range, discover, readArchive, fetchPage };
