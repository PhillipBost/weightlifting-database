'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { range, discover, readArchive } = require('../scripts/production/iwf-results-discovery');
const { dateOf, eastern, detail, reconcile, page } = require('../scripts/production/lib/iwf-publications');
const { snapshot, fingerprint } = require('../scripts/production/lib/iwf-results-fingerprint');
const worker = require('../scripts/production/lib/admin-script-worker');

const timestamp = '2026-12-16T10:00:00-05:00';
const base = 'https://iwf.sport/results/results-by-events/';
const source = base + '?event_id=700';
const listing = base + '?event_year=2026';
const downloads = 'https://iwf.sport/downloads/?category=';
const doc = { type: 'results', title: '2026 World Championships', competition_name: '2026 World Championships',
    competition_date: '2026-10-27', year: 2026, city: 'Ningbo', iwf_event_id: '700', source_url: source, hash: 'abc' };
const row = { db_meet_id: 12, iwf_event_id: '700', has_results: true, baseline_url: source,
    competition_name: doc.title, competition_date: doc.competition_date, results_hash: 'abc', hash_version: 1 };
const classify = (p, rows) => reconcile([p], rows, timestamp)[0];

test('Eastern date boundaries and official date ranges', () => {
    assert.equal(eastern(new Date('2026-07-02T03:59:59Z')), '2026-07-01T23:59:59-04:00');
    assert.equal(eastern(new Date('2026-12-02T05:00:00Z')), '2026-12-02T00:00:00-05:00');
    assert.equal(dateOf('Oct 27 - Nov 04, 2026'), '2026-10-27');
    assert.equal(dateOf('2025-02-29'), null);
    assert.deepEqual(range([], 2026), { from: 1998, to: 2026 });
    assert.throws(() => range(['--from-year=2024', '--to-year=2023'], 2026));
});

test('new, empty, ambiguous, future and start-only publications', () => {
    assert.equal(classify(doc, []).status, 'new_results');
    assert.equal(classify(doc, [{ ...row, has_results: false }]).status, 'new_results');
    assert.equal(classify(doc, [{ ...row, iwf_event_id: null }]).status, 'unresolved');
    assert.equal(classify(doc, [row, row]).import_supported, false);
    assert.equal(classify({ ...doc, competition_date: '2026-12-31' }, []).status, 'unresolved');
    assert.equal(classify({ ...doc, type: 'start_list' }, []).status, 'start_list_only');
    assert.equal(classify({ ...doc, type: 'results_book', iwf_event_id: null }, []).import_parameters, null);
});

test('only comparable normalized results can confirm a revision', () => {
    assert.equal(classify(doc, [row]).revision_status, 'unchanged');
    for (const change of [{ hash_version: 2 }, { results_hash: null }, { baseline_url: 'other' }]) {
        const result = classify({ ...doc, version: 'v2' }, [{ ...row, ...change }]);
        assert.equal(result.status, 'previously_imported');
        assert.equal(result.revision_status, 'unknown');
    }
    const revision = classify({ ...doc, hash: 'def' }, [row]);
    assert.equal(revision.status, 'revised_results');
    assert.equal(revision.revision_status, 'confirmed');
    assert.deepEqual(revision.import_parameters, { event_id: '700', date: '2026-10-27', year: 2026, url: source, force: true });
});

const athlete = { name: 'Jane', nation: 'CAN', birth_year: 2000, snatch_1: -82, snatch_2: 84, snatch_3: 86,
    cj_1: 100, cj_2: 102, cj_3: 104, best_snatch: 86, best_cj: 104, total: 190 };
const section = { total_athletes: 1, weight_classes: [{ weight_class: '60 kg', athletes: [athlete] }] };
const result = { mens_tab_success: true, womens_tab_success: true, mens_weight_classes: section, womens_weight_classes: section };
const stats = { successful: 2, totalAthletes: 2, errors: 0 };
const meet = { db_meet_id: 12, iwf_meet_id: '700', Meet: doc.title };

function scorecards() {
    function cards(name, values) {
        return '<div class="results__title"><p>' + name + '</p></div><div class="cards"><div class="card">' +
            '<div class="col-7 not__cell__767"><p>Jane</p></div><div class="col-3 not__cell__767"><p>CAN</p></div>' +
            '<div class="col-5 not__cell__767"><p>Born: 2000</p></div><div class="col-md-3">' +
            values.map(v => '<div class="col-3 not__cell__767"><strong>' + v + '</strong></div>').join('') +
            '</div></div></div>';
    }
    return ['men', 'women'].map(g => '<div id="' + g + '_total"><div class="cards"><div class="card"></div></div></div>' +
        '<div id="' + g + '_snatchjerk"><div class="results__title"><h2>60 kg</h2></div>' +
        cards('Snatch', ['<strike>82</strike>', 84, 86, 86]) + cards('Clean and Jerk', [100,102,104,104]) + '</div>').join('');
}

test('published and imported scorecards agree and incomplete sections cannot confirm revisions', () => {
    const html = scorecards();
    const baseline = snapshot(result, stats, {}, meet, source);
    assert.ok(baseline.results_hash);
    assert.equal(detail(html).hash, baseline.results_hash);
    assert.notEqual(detail(html.replace('82', '83')).hash, fingerprint(result));
    assert.equal(detail(html.replace('women_snatchjerk', 'missing')).hash, null);
    assert.throws(() => detail('<section>Schedule</section>'));
    assert.equal(detail('<section>Start list</section>').type, 'start_list');
});

test('partial, simulated, failed and local file imports never establish a baseline', () => {
    for (const flag of ['limit','athleteName','syncNames','dryRun','htmlFile','rawHtml']) {
        assert.equal(snapshot(result, stats, { [flag]: true }, meet, source), null);
    }
    assert.equal(snapshot(result, { ...stats, errors: 1 }, {}, meet, source), null);
    assert.equal(snapshot(result, { ...stats, successful: 1 }, {}, meet, source), null);
    assert.equal(snapshot(result, stats, {}, meet, source + '1'), null);
});

const pages = {
    [listing]: '<a href="?event_id=700"><p class="title"><span class="text">2026 World Championships</span></p>' +
        '<p class="normal__text">Oct 27, 2026</p><p class="normal__text">Ningbo, CHN</p></a>',
    [source]: scorecards(),
    [downloads + '5']: '<a href="?category=335">2026 (2)</a>',
    [downloads + '335']: '<a href="?did=901">START BOOK v1.2,, (World Championships, Ningbo, CHN)</a>' +
        '<a href="?category=335&dlpage=2">Next</a>',
    [downloads + '335&dlpage=2']: '<a href="?did=902">RESULTS BOOK,, (World Championships, Ningbo, CHN)</a>'
};
const scan = read => discover({ read, from: 2026, to: 2026, now: () => timestamp, archive: [],
    endpoints: [{ url: listing, year: 2026 }] });

test('paginated documents merge with event and preserve separate identifiers', async () => {
    const output = await scan(async url => pages[url]);
    assert.deepEqual(output.source_errors, []);
    assert.equal(output.summary.new_results, 1);
    assert.equal(output.findings.length, 1);
    const finding = output.findings[0];
    assert.equal(finding.iwf_event_id, '700');
    assert.equal(finding.publications.length, 3);
    assert.equal(finding.publications[1].version, 'v1.2');
    assert.match(finding.publications[2].source_url, /did=902$/);
    const marker = worker.SCRIPT_REGISTRY.iwf_results_discovery.summaryMarker;
    assert.deepEqual(worker.parseSummaryJsonByMarker(marker + JSON.stringify(output), marker), output);
});

test('source failure is visible and does not authorize import', async () => {
    const output = await scan(async url => {
        if (url === source) throw new Error('Unavailable');
        return pages[url];
    });
    assert.equal(output.coverage_complete, false);
    assert.equal(output.source_errors[0].source_url, source);
    assert.equal(output.findings[0].import_supported, false);
    assert.ok(page('blocked', listing).errors.length);
});

test('a missing download page cannot silently report complete coverage', async () => {
    const output = await scan(async url => url === downloads + '335' ? pages[url].split('Next')[0].split('<a href="?category')[0] : pages[url]);
    assert.equal(output.coverage_complete, false);
    assert.match(output.source_errors[0].message, /1 of 2/);
});

test('worker separates discovery flags from direct event imports', () => {
    assert.ok(worker.validateScriptArgs('iwf_results_discovery', ['--from-year', '2025']).ok);
    assert.equal(worker.validateScriptArgs('iwf_results_discovery', ['--force']).ok, false);
    assert.ok(worker.validateScriptArgs('iwf_scraper', ['--event-id','700','--date','2026-10-27',
        '--year','2026','--url', source,'--dry-run','--force']).ok);
});

test('direct import flags bypass yearly files and preserve simulation and force settings', () => {
    const path = resolve(__dirname, '../scripts/production/iwf-main.js');
    const src = readFileSync(path, 'utf8').replace(/^#!.*\n/, '');
    const stub = { exports: {} };
    const dependencies = {
        './iwf-config': { LOGGING: {}, TIMING: {} },
        './iwf-logger': { log() {} },
        './lib/iwf-results-fingerprint': require('../scripts/production/lib/iwf-results-fingerprint'),
        './lib/iwf-publications': require('../scripts/production/lib/iwf-publications'),
        minimist: require('minimist')
    };
    require('node:vm').runInNewContext(src, { module: stub, require: name => dependencies[name] || {} });
    const { parseArguments, getEventsToProcess } = stub.exports;
    const input = ['--event-id','700','--year','2026','--date','2026-10-27','--url',source];
    for (const flags of [['--force','--dry-run'], ['-d','-f']]) {
        const parsed = parseArguments([...input, ...flags]);
        assert.equal(parsed.dryRun, true);
        assert.equal(parsed.force, true);
        assert.equal(getEventsToProcess(parsed)[0].date, '2026-10-27');
    }
    assert.throws(() => parseArguments([...input.slice(0,-1), source + '1']));
    assert.throws(() => parseArguments([...input, '--limit','0']));
});

test('split-year archives retain their original event routes', async () => {
    const historical = base + 'results-by-events-2025-2026/';
    const olderListing = historical + '?event_year=2026';
    const data = { ...pages, [olderListing]: pages[listing].replace('700','660')
        .replace('Oct 27','May 15').replace('World Championships','Cup'),
        [historical + '?event_id=660']: scorecards() };
    const output = await discover({ read: async url => data[url], from: 2026, to: 2026,
        now: () => timestamp, archive: [], endpoints: [olderListing, listing].map(url => ({ url, year: 2026 })) });
    assert.equal(output.coverage_complete, true);
    assert.equal(output.summary.new_results, 2);
    assert.equal(output.findings[0].import_parameters.url, historical + '?event_id=660');
});

test('archive keyset pagination continues below requested page size and fails closed', async () => {
    const client = { from() { return this; }, select() { return this; }, order() { return this; },
        limit() { return this; }, gt(_, id) { this.after = id; return this; },
        then(done) { done({ data: this.after ? [] : [row] }); } };
    assert.deepEqual(await readArchive(client), [row]);
    await assert.rejects(readArchive({ ...client, then(done) { done({error:{message:'offline'}}); } }), /offline/);
});

test('migration uses canonical date, real attempts, and no run history', () => {
    const sql = readFileSync(resolve(__dirname, '../migrations/add_iwf_results_discovery.sql'), 'utf8');
    assert.match(sql, /m\.date_iso as competition_date/);
    assert.match(sql, /has_results and competition_date <= .*America\/New_York/);
    assert.match(sql, /order by competition_date desc, db_meet_id desc limit 1/);
    assert.match(sql, /r\.snatch_lift_1/);
    assert.doesNotMatch(sql, /pipeline_runs|admin_script_runs/);
});
