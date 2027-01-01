'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const script = require.resolve('../scripts/geographic/meet-geography-reconciler');
const { reconcile, preview, readSnapshot, readDatabase, cleanPlan, executeClean, parseOptions,
    createMeetIngestion, reconcileRecentImports, geocodePatch, enrichListing, listingGeography } = require(script);
const { parseLocation, matchEvent } = require('../scripts/geographic/lib/meet-geography-normalizer');

const base = { meet_id: 7537, Meet: '2026 Carolina WSO Championship', Date: '2026-10-11', Level: 'Local' };
const meet = Object.freeze({
    ...base, address: '624 Anderson St, Charlotte, North Carolina, United States of America, 28205',
    location_text: 'Charlotte, North Carolina', city: null, state: null,
    latitude: '35.248923', longitude: '-80.7962059', elevation_meters: 226,
    geocode_precision_score: 6, geocode_success: true, geocode_strategy_used: 'sport80_google_maps_iframe_src'
});
const listing = Object.freeze({
    meet_id: 7537, listing_id: 1, meet_name: base.Meet, start_date: base.Date,
    meet_match_status: 'matched', city: 'CHARLOTTE', state: 'NC'
});

test('7537 has exactly five proposed fields and no further changes on replay', () => {
    const { changes, reasons } = reconcile(meet);
    assert.deepEqual(reasons, []);
    const patch = Object.fromEntries(Object.entries(changes).map(([field, change]) => [field, change.after]));
    assert.deepEqual(patch, {
        street_address: '624 Anderson St', city: 'Charlotte', state: 'North Carolina',
        country: 'United States of America', zip_code: '28205'
    });
    assert.equal(changes.city.source, 'meet.address');
    assert.deepEqual(reconcile({ ...meet, ...patch }).changes, {});
});

test('normalizes state codes while retaining postal zeros and mixed case', () => {
    assert.deepEqual(parseLocation('10 Main St, McLean, VA 01234-5678, USA'), {
        street_address: '10 Main St', city: 'McLean', state: 'Virginia',
        zip_code: '01234-5678', country: 'United States of America'
    });
    assert.equal(reconcile(meet, [listing]).changes.city.after, 'Charlotte');
    assert.equal(reconcile({ ...base, location_text: ' ST. LOUIS , mo ' }).changes.city.after, 'St. Louis');
});

test('retains existing values and flags potential corrections', () => {
    const partial = reconcile({ ...meet, city: 'CHARLOTTE', state: 'NC', zip_code: ' ' });
    assert.equal(partial.changes.city, undefined);
    assert.equal(partial.changes.state, undefined);
    assert.equal(partial.changes.zip_code.before, ' ');
    for (const override of [{ manual_correction: true }, { geocode_strategy_used: 'manual' },
        { city: 'Concord' }, { state: 'South Carolina' }, { country: 'Canada' },
        { location_text: 'Raleigh, NC' }, { Meet: 'Virtual Championship' }]) {
        assert.deepEqual(reconcile({ ...meet, ...override }).changes, {});
    }
});

test('ambiguous, missing and foreign locations cannot supply a host', () => {
    for (const address of [null, 'Charlotte', 'Unknown, NC', 'Virtual, NC', 'Toronto, Ontario, Canada',
        'Charlotte, NC, Raleigh, NC', '624 Anderson St, NC', 'Multiple Cities, NC',
        'Downtown Barbell Club, NC', 'To be determined, NC']) {
        assert.deepEqual(reconcile({ ...base, address }).changes, {});
    }
});

test('a single explicit locality can supply city and state without inventing address detail', () => {
    const result = reconcile({ ...base, location_text: 'Charlotte, NC' });
    assert.deepEqual(Object.keys(result.changes), ['city', 'state']);
    assert.ok(result.reasons.includes('missing_address'));
    assert.ok(result.missing.includes('street_address'));
    assert.ok(result.missing.includes('zip_code'));
    assert.ok(result.missing.includes('country'));
});

test('7606 and 7571 separate a venue from the numbered street without editing source text', () => {
    for (const [meet_id, venue, street, locality, postal] of [
        [7606, 'Alameda County Fairgrounds', '4501 Pleasanton Ave', 'Pleasanton, California', '94566'],
        [7571, 'Torque Sports Performance', '1480 Weir Drive Suite 300', 'Woodbury, Minnesota', '55125'],
        [7601, 'South High School', '1840 15th Ave S', 'Fargo, North Dakota', '58103-3899']
    ]) {
        const address = [venue, street, locality, 'United States of America', postal].join(', ');
        const result = reconcile(Object.freeze({ meet_id, address, location_text: locality }));
        assert.equal(result.changes.street_address.after, street);
        assert.equal(result.changes.zip_code.after, postal);
        assert.equal(result.changes.city.after, locality.split(',')[0]);
        assert.equal(result.changes.address, undefined);
    }
});

test('7612 and suite variants preserve the exact unit as part of the street', () => {
    for (const suffix of ['A1/A2', 'STE 1a', 'Suite 7-101', 'Lower Level', 'Unit #3', 'Building B']) {
        const street = '16520 S Harbor Blvd, ' + suffix;
        const address = street + ', Fountain Valley, California, United States of America, 92704';
        const result = reconcile({ meet_id: 7612, address });
        assert.equal(result.changes.street_address.after, street);
        assert.equal(result.changes.city.after, 'Fountain Valley');
    }
    assert.equal(parseLocation('100 Main St, Lower Level, NC'), null);
});

test('7611 preserves city and leading postal zero while street detail differs', () => {
    const result = reconcile({ meet_id: 7611, address: '19 High St, Westerly, Rhode Island, United States of America, 02891' },
        [{ meet_id: 7611, listing_id: 2, address: '19 High St., Lower Level, Westerly, Rhode Island, 02891' }]);
    assert.equal(result.changes.city.after, 'Westerly');
    assert.equal(result.changes.zip_code.after, '02891');
    assert.equal(result.changes.street_address, undefined);
    assert.ok(result.reasons.includes('conflicting_street_address'));
});

test('7602 consolidates duplicate localities only when city, state and postal code agree', () => {
    const address = '661 Jackson Way, Panama City, FL 32405, Panama City, Florida, United States of America, 32405';
    const result = reconcile({ meet_id: 7602, address });
    assert.equal(result.changes.street_address.after, '661 Jackson Way');
    assert.equal(result.changes.city.after, 'Panama City');
    for (const other of ['GA 32405', 'FL 32406']) {
        const blocked = reconcile({ address: address.replace('FL 32405', other), location_text: 'Panama City, FL' });
        assert.deepEqual(blocked.changes, {});
        assert.equal(blocked.primaryReason, 'contradictory_embedded_locality');
    }
});

test('7591 holds both Hawaii names for review even when location text agrees with one', () => {
    const result = reconcile({ meet_id: 7591, location_text: 'Waimea, Hawaii',
        address: '65-1230 Mamalahoa Hwy, Kamuela, HI 96743, Waimea, Hawaii, United States of America, 96743' });
    assert.deepEqual(result.changes, {});
    assert.equal(result.primaryReason, 'contradictory_embedded_locality');
    assert.deepEqual(result.parsingIssues[0].localities.map(place => place.city), ['Kamuela', 'Waimea']);
});

test('7568 distinguishes a country-only source from a date and never invents a host', () => {
    const result = reconcile({ meet_id: 7568, address: 'United States of America', location_text: 'November 1st 2026' });
    assert.deepEqual(result.changes, {});
    assert.deepEqual(result.parsingIssues.map(item => item.reason), ['country_only_address', 'date_as_location']);
});

test('malformed street requires separate evidence and retains readable contradictions', () => {
    const address = '10 Main St, unspecified wing, Charlotte, NC';
    assert.deepEqual(reconcile({ address }).changes, {});
    const fallback = reconcile({ address, location_text: 'Charlotte, North Carolina' });
    assert.equal(fallback.classification, 'B');
    assert.deepEqual(Object.keys(fallback.changes), ['city', 'state']);
    assert.equal(fallback.primaryReason, 'unrecognized_street_structure');
    assert.deepEqual(reconcile({ address, location_text: 'Concord, NC' }).changes, {});
    const report = preview([meet], [{ ...listing, address: 'invalid', location_text: 'Charlotte, ZZ' }]);
    assert.equal(report.recovered.meet.city, 1);
    assert.equal(report.reasons.malformed_listing_with_meet_location, 1);
    assert.equal(report.parsingIssuesBySource['listing.address'].missing_municipality, 1);
    assert.equal(report.parsingIssuesBySource['listing.location_text'].unrecognized_state, 1);
    assert.equal(report.records[0].parsingIssues[0].source, 'listing.1.address');
});

test('single exact listing needs review and duplicated rows cannot create consensus', () => {
    const result = reconcile(base, [listing, listing]);
    assert.deepEqual(result.changes, {});
    assert.ok(result.reasons.includes('listing_only_requires_review'));
    assert.equal(result.reviewLocation.city, 'Charlotte');
    assert.equal(result.reviewLocation.state, 'North Carolina');
});

test('structured-only listings remain class D even when repeated across distinct records', () => {
    const second = { ...listing, listing_id: 2, state: 'North Carolina' };
    const result = reconcile(base, [listing, second]);
    assert.equal(result.classification, 'D');
    assert.deepEqual(result.changes, {});
});

const fullListing = { ...listing, address: meet.address };

test('one exact listing with a consistent address supplies class C and replay is stable', () => {
    const result = reconcile(base, [fullListing]);
    assert.equal(result.classification, 'C');
    assert.equal(result.changes.city.source, 'listing.1.address');
    assert.equal(result.changes.city.after, 'Charlotte');
    assert.equal(result.changes.state.after, 'North Carolina');
    assert.equal(result.changes.zip_code.after, '28205');
    const patch = Object.fromEntries(Object.entries(result.changes).map(([k, v]) => [k, v.after]));
    assert.deepEqual(reconcile({ ...base, ...patch }, [fullListing]).changes, {});
    assert.deepEqual(reconcile({ ...base, manual_correction: true }, [fullListing]).changes, {});
});

test('weak links, inconsistent addresses and evidence split across listings cannot qualify', () => {
    for (const override of [{ meet_id: 7538 }, { meet_match_status: 'unmatched' },
        { start_date: '2026-10-10' }, { meet_name: 'Different competition' },
        { address: 'Concord, NC' }, { address: 'Charlotte, SC' }, { city: null }, { state: null },
        { address: null, location_text: 'Charlotte, NC' }, { meet_type: 'Virtual' }]) {
        assert.deepEqual(reconcile(base, [listing, { ...fullListing, listing_id: 2, ...override }]).changes, {});
    }
});

test('street and postal conflicts withhold only affected fields and preserve incoming spellings', () => {
    const same = reconcile(meet, [{ ...listing, street_address: '624 Anderson Street' }]);
    assert.deepEqual(same.conflicts, {});
    assert.equal(same.changes.street_address.after, '624 Anderson St');
    const other = reconcile(meet, [{ ...listing, street_address: '624 Anderson Rd.', zip_code: '28206' }]);
    assert.equal(other.changes.street_address, undefined);
    assert.equal(other.changes.zip_code, undefined);
    assert.equal(other.changes.city.after, 'Charlotte');
    assert.equal(other.changes.state.after, 'North Carolina');
    assert.equal(other.conflicts.street_address.length, 2);
    assert.equal(other.conflicts.zip_code.length, 2);
    assert.equal(other.classification, 'A');
    const existing = reconcile({ ...base, street_address: '100 Main St', state: 'NC' }, [fullListing]);
    assert.equal(existing.changes.street_address, undefined);
    assert.equal(existing.changes.state, undefined);
    assert.equal(existing.changes.city.after, 'Charlotte');
});

test('class totals, mixed field provenance and primary exclusions reconcile with coverage', () => {
    const rows = [meet, { ...base, meet_id: 2, location_text: 'Charlotte, NC' },
        { ...base, meet_id: 3 }, { ...base, meet_id: 4 }, { ...base, meet_id: 5, manual_correction: true },
        { ...base, meet_id: 6 }];
    const report = preview(rows, [{ ...fullListing, meet_id: 2 }, { ...fullListing, meet_id: 3, listing_id: 2 },
        { ...listing, meet_id: 4, listing_id: 3 }]);
    assert.deepEqual(report.classifications, { A: 1, B: 1, C: 1, D: 1, E: 1, F: 1 });
    assert.equal(report.recovered.meet.city, 2);
    assert.equal(report.recovered.listing.city, 1);
    assert.equal(report.recovered.listing.zip_code, 2);
    assert.deepEqual(report.unresolved.city, {
        listing_only_requires_review: 1, manual_review: 1, no_usable_source: 1
    });
    for (const [field, total] of Object.entries(report.recovered.total)) {
        assert.equal(total, report.recovered.meet[field] + report.recovered.listing[field]);
        assert.equal(total, report.coverage[field].projected - report.coverage[field].before);
        assert.equal(report.groups.year['2026'].projected[field], report.coverage[field].projected);
        assert.equal(report.groups.level.Local.projected[field], report.coverage[field].projected);
    }
});

test('same-state spelling variants are reported without automatic replacements', () => {
    const report = preview([{ ...base, meet_id: 22 }, { ...base, meet_id: 26, city: 'Cheektowaga', state: 'NY' },
        { ...base, meet_id: 30, city: 'Cheektowaga', state: 'NJ' }],
    [{ ...listing, meet_id: 22, city: 'Cheekotowaga', state: 'NY', address: 'Cheekotowaga, New York' }]);
    assert.equal(report.spellingWarnings.length, 1);
    assert.deepEqual(report.spellingWarnings[0].variants.map(row => row.meetIds), [[22], [26]]);
    assert.equal(report.records[0].changes.city.after, 'Cheekotowaga');
    assert.equal(report.records[1].changes.city, undefined);
});

test('conflicting linked records expose both sources and block changes', () => {
    const result = reconcile(meet, [listing, { ...listing, listing_id: 2, state: 'SC' }]);
    assert.deepEqual(result.changes, {});
    assert.ok(result.reasons.includes('conflicting_state'));
    assert.deepEqual(result.conflicts.state.at(-1), { source: 'listing.2', value: 'SC' });
});

test('coverage counts each meet once and keeps coordinates unchanged', () => {
    const report = preview([meet, { ...base, meet_id: 123, latitude: '91' }], [listing]);
    assert.deepEqual(report.coverage.city, { before: 0, projected: 1 });
    assert.deepEqual(report.coverage.latitude, { before: 2, projected: 2 });
    assert.equal(report.unchanged, 1);
    assert.equal(report.groups.year['2026'].cityAdded, 1);
    assert.equal(report.groups.level.Local.cityUnresolved, 1);
    assert.equal(report.groups.strategy[meet.geocode_strategy_used].proposed, 1);
    assert.equal(report.reasons.invalid_latitude, 1);
    assert.equal(report.reasons.no_usable_source, 1);
});

test('simulated snapshot uses a read-only transaction and always rolls back', async () => {
    for (const fail of [false, true]) {
        const commands = [];
        const client = { async query(statement) {
            commands.push(statement.trim());
            if (fail && commands.length === 3) throw new Error('simulated failure');
            return { rows: commands.length === 2 ? [meet] : [listing] };
        } };
        if (fail) await assert.rejects(readSnapshot(client), /simulated failure/);
        else assert.deepEqual(await readSnapshot(client), { meets: [meet], listings: [listing] });
        assert.equal(commands[0], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        assert.deepEqual(commands.map(query => query.split(' ')[0]), ['BEGIN', 'SELECT', 'SELECT', 'ROLLBACK']);
    }
});

test('offline command previews synthetic input and rejects write options', () => {
    const run = (...args) => spawnSync(process.execPath, [script, ...args], {
        input: JSON.stringify({ meets: [meet], listings: [] }), encoding: 'utf8'
    });
    const result = run('--stdin');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).proposedMeets, 1);
    for (const args of [[], ['--database', '--execute'], ['--apply']]) {
        assert.match(run(...args).stderr, /read-only preview/);
    }
});

const fakeEnv = { SUPABASE_URL: 'https://preview.invalid', SUPABASE_SECRET_KEY: 'synthetic-secret' };

test('the write switch requires the database and clean-only flags and rejects extra options', () => {
    for (const args of [['--execute'], ['--execute', '--clean-only'], ['--stdin', '--execute', '--clean-only'],
        ['--database', '--execute'], ['--database', '--execute', '--clean-only', '--all'],
        ['--database', '--execute', '--clean-only', '--stdin'], ['--database', '--database']]) {
        assert.throws(() => parseOptions(args), /read-only preview/);
    }
    assert.equal(parseOptions(['--database']).execute, false);
    assert.equal(parseOptions(['--database', '--clean-only']).execute, false);
    assert.equal(parseOptions(['--database', '--clean-only', '--execute']).execute, true);
});

test('clean preview excludes both spellings, partial conflicts, parse failures and manual records', () => {
    const meets = [meet, { meet_id: 22, address: 'Cheekotowaga, NY' },
        { meet_id: 26, address: 'Cheektowaga, NY' }, { ...meet, meet_id: 4, street_address: '10 Main St' },
        { ...meet, meet_id: 5, location_text: 'bad' }, { ...meet, meet_id: 6, manual_correction: true },
        { meet_id: 7, location_text: 'Austin, TX' }, { ...base, meet_id: 8 }];
    const listings = [{ ...fullListing, meet_id: 8 }];
    const { summary } = cleanPlan({ meets, listings });
    assert.equal(summary.eligibleMeets, 3);
    assert.equal(summary.deferredMeets, 4);
    assert.equal(summary.eligibleFields, 12);
    assert.equal(summary.meet7537.length, 5);
    assert.deepEqual(summary.audit.filter(row => row.field === 'city').map(row => row.classification), ['A', 'B', 'C']);
    assert.equal(summary.projected.city, 3);
    assert.equal(summary.audit.at(-1).source, 'listing.1.address');
    const cmd = spawnSync(process.execPath, [script, '--stdin', '--clean-only'], {
        input: JSON.stringify({ meets, listings }), encoding: 'utf8'
    });
    assert.equal(cmd.status, 0, cmd.stderr);
    assert.deepEqual(JSON.parse(cmd.stdout), { mode: 'clean_preview', ...summary });
});

// In-memory transaction double. Never opens a connection or loads credentials.
function simulatedWriter(hook = () => {}) {
    const committed = { meets: [meet, { ...base, meet_id: 8, city: 'CHARLOTTE', state: ' ' }],
        listings: [{ ...fullListing, meet_id: 8 }] };
    let working;
    const calls = [];
    return { committed, calls, async query(sql, params) {
        const statement = sql.trim();
        const command = statement.split(' ')[0];
        calls.push(command);
        if (command === 'BEGIN') working = structuredClone(committed);
        hook(command, working, calls, statement);
        if (command === 'SELECT') {
            const rows = statement.includes('FROM public.usaw_meets ') ? working.meets : working.listings;
            return { rows: structuredClone(rows) };
        }
        if (command === 'LOCK') assert.match(statement, /usaw_meets, public.usaw_meet_listings IN SHARE ROW EXCLUSIVE MODE NOWAIT/);
        if (command === 'UPDATE') {
            assert.ok(calls.includes('LOCK'));
            assert.match(statement, /^UPDATE public\.usaw_meets AS m SET /);
            assert.match(statement, /WHERE m\.meet_id = p\.meet_id/);
            assert.ok(!statement.includes('Charlotte'));
            const patches = JSON.parse(params[0]);
            for (const patch of patches) {
                const row = working.meets.find(item => item.meet_id === patch.meet_id);
                for (const field of Object.keys(patch).filter(key => key !== 'meet_id')) {
                    assert.ok(['city', 'state', 'street_address', 'zip_code', 'country'].includes(field));
                    assert.ok(statement.includes(field + ' = p.' + field));
                    assert.ok(statement.includes('m.' + field + ' IS NULL'));
                    assert.equal(String(row[field] ?? '').trim(), '');
                }
                Object.assign(row, patch);
            }
            return { rowCount: patches.length };
        }
        if (command === 'COMMIT') Object.assign(committed, working);
        return { command };
    } };
}

test('verified write audits each field, preserves unrelated values and reruns without writes', async () => {
    const client = simulatedWriter();
    const report = await executeClean(client);
    assert.equal(report.mode, 'committed');
    assert.equal(report.audit.length, 9);
    assert.deepEqual(report.after, report.projected);
    assert.equal(report.before.city, 1);
    assert.equal(report.after.city, 2);
    assert.deepEqual(report.audit.find(item => item.meet_id === 8 && item.field === 'state'), {
        meet_id: 8, field: 'state', before: ' ', after: 'North Carolina', classification: 'C', source: 'listing.1.address'
    });
    assert.equal(client.committed.meets[1].city, 'CHARLOTTE');
    for (const key of ['latitude', 'longitude', 'elevation_meters', 'address', 'geocode_precision_score']) {
        assert.equal(client.committed.meets[0][key], meet[key]);
    }
    assert.equal(client.calls.at(-1), 'COMMIT');
    client.calls.length = 0;
    assert.equal((await executeClean(client)).mode, 'no_changes');
    assert.ok(!client.calls.includes('UPDATE'));
});

test('concurrent target, listing and population changes abort before the first update', async () => {
    for (const edit of [data => { data.meets[0].city = 'Correction'; },
        data => { data.listings[0].address = 'Raleigh, NC'; },
        data => { data.meets.push({ meet_id: 9, city: 'Charlott', state: 'NC' }); }]) {
        const client = simulatedWriter((command, data) => { if (command === 'LOCK') edit(data); });
        await assert.rejects(executeClean(client), /evidence changed/);
        assert.equal(client.calls.at(-1), 'ROLLBACK');
        assert.ok(!client.calls.includes('UPDATE'));
    }
});

test('lock failure, later batch failure and failed verification roll back everything', async () => {
    for (const failure of ['LOCK', 'UPDATE', 'SELECT']) {
        const client = simulatedWriter((command, data, calls) => {
            if (command !== failure) return;
            if (command === 'LOCK') throw new Error('lock unavailable');
            if (command === 'UPDATE' && calls.filter(c => c === 'UPDATE').length === 2) throw new Error('write failed');
            if (command === 'SELECT' && calls.includes('UPDATE')) data.meets[0].city = 'unexpected';
        });
        await assert.rejects(executeClean(client), /lock unavailable|write failed|verification failed/);
        assert.equal(client.calls.at(-1), 'ROLLBACK');
        assert.equal(client.committed.meets[0].city, null);
        assert.ok(!client.calls.includes('COMMIT'));
    }
});

test('short update and uncertain commit never produce a successful audit', async () => {
    for (const failure of ['UPDATE', 'COMMIT']) {
        const client = simulatedWriter();
        const query = client.query;
        client.query = async (...args) => {
            const result = await query(...args);
            if (client.calls.at(-1) === failure) return { rowCount: 0 };
            return result;
        };
        await assert.rejects(executeClean(client), failure === 'UPDATE' ? /row count/ : /Commit unconfirmed/);
        if (failure === 'UPDATE') assert.equal(client.calls.at(-1), 'ROLLBACK');
    }
});

function page(rows, count, offset = 0) {
    const range = rows.length ? `${offset}-${offset + rows.length - 1}` : '*';
    return Response.json(rows, { headers: { 'Content-Range': `${range}/${count}` } });
}

// Exercise the installed Supabase client with an in-memory request transport.
function ingestionFixture(rows, links = []) {
    const state = { rows: structuredClone(rows), links: structuredClone(links), writes: [], logs: [] };
    const { createClient } = require('@supabase/supabase-js');
    const fetch = async (url, options) => {
        const { pathname, searchParams } = new URL(url);
        const table = pathname.split('/').pop();
        const records = table === 'usaw_meets' ? state.rows : state.links;
        const filters = [...searchParams].filter(([key]) =>
            !['select', 'offset', 'limit', 'order'].includes(key));
        if (options.method === 'PATCH') state.beforeWrite?.(records);
        else state.beforeRead?.(table, searchParams);
        const selected = records.filter(row => filters.every(([key, test]) => {
            if (test === 'is.null') return row[key] == null;
            if (test === 'not.is.null') return row[key] != null;
            if (test === 'like.manual_verified_venue_%') return row[key]?.startsWith('manual_verified_venue_');
            if (test.startsWith('gte.')) return row[key] >= test.slice(4);
            assert.ok(test.startsWith('eq.'), test);
            return String(row[key]) === test.slice(3);
        }));
        if (options.method === 'PATCH') {
            const patch = JSON.parse(options.body);
            for (const row of selected) Object.assign(row, patch);
            if (selected.length) state.writes.push({ table, patch });
            return Response.json(selected);
        }
        assert.equal(options.method, 'GET');
        const order = searchParams.get('order')?.split('.')[0];
        if (order) selected.sort((a, b) => Number(a[order]) - Number(b[order]));
        if (new Headers(options.headers).get('accept')?.includes('pgrst.object')) {
            return Response.json(selected[0]);
        }
        const offset = Number(searchParams.get('offset'));
        return page(selected.slice(offset, offset + 1000), selected.length, offset);
    };
    state.client = createClient(fakeEnv.SUPABASE_URL, fakeEnv.SUPABASE_SECRET_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }, global: { fetch }
    });
    state.ingest = createMeetIngestion(state.client, message => state.logs.push(message));
    return state;
}

test('Sport80 writes raw address, five fields and direct coordinates together, then does nothing on replay', async () => {
    const db = ingestionFixture([{ ...base, city: null, address: null }]);
    const input = { address: meet.address, location: meet.location_text, date_range: 'October 11th 2026' };
    const coords = { latitude: 35.248923, longitude: -80.7962059, strategy: meet.geocode_strategy_used,
        source_url: 'https://example.invalid/?key=never-store' };
    assert.equal(await db.ingest(7537, input, coords), true);
    const saved = db.writes[0].patch;
    assert.equal(saved.geocode_precision_score, 6);
    assert.equal(saved.state, 'North Carolina');
    assert.equal(saved.city, 'Charlotte');
    assert.equal(saved.zip_code, '28205');
    assert.equal(saved.street_address, '624 Anderson St');
    assert.equal(saved.country, 'United States of America');
    assert.doesNotMatch(JSON.stringify(saved), /never-store/);
    assert.equal(await db.ingest(7537, input, coords), false);
    assert.equal(db.writes.length, 1);
});

test('recent-import reconciliation ignores precision, preserves coordinates and excludes unrelated history', async () => {
    const db = ingestionFixture([{ ...meet, scraped_date: '2026-12-31' },
        { ...meet, meet_id: 22, scraped_date: '2015-01-01' }]);
    await reconcileRecentImports(db.client, db.ingest, '2026-12-25');
    assert.equal(db.rows[0].city, 'Charlotte');
    assert.equal(db.rows[1].city, null);
    assert.equal(db.writes.length, 1);
    assert.deepEqual(Object.keys(db.writes[0].patch).sort(),
        ['city', 'country', 'state', 'street_address', 'zip_code']);
});

test('location-only collection recovers a city without a map or fabricated street fields', async () => {
    const db = ingestionFixture([base]);
    await db.ingest(7537, { location: 'Charlotte, NC' });
    assert.deepEqual(db.writes[0].patch, { location_text: 'Charlotte, NC', city: 'Charlotte', state: 'North Carolina' });
});

test('an address change cannot mix different venues or replace existing coordinates', async () => {
    const db = ingestionFixture([meet]);
    await db.ingest(7537, { address: '100 Another Street, Concord, NC' }, { latitude: 30, longitude: -79 });
    assert.equal(db.writes.length, 0);
    assert.match(db.logs[0], /review/);
    await db.ingest(7537, { address: meet.address }, { latitude: 30, longitude: -79 });
    assert.equal(db.rows[0].latitude, meet.latitude);
    assert.equal(db.rows[0].longitude, meet.longitude);
    assert.equal(db.rows[0].elevation_meters, 226);
});

test('newly linked meet requires matching name, date, and structured listing evidence', async () => {
    const db = ingestionFixture([base], [fullListing]);
    assert.equal(await db.ingest(base.meet_id), true);
    assert.equal(db.rows[0].city, 'Charlotte');
    for (const mismatch of [{ start_date: null }, { meet_name: 'Other' }, { state: 'SC' }]) {
        const other = ingestionFixture([base], [{ ...fullListing, ...mismatch }]);
        assert.equal(await other.ingest(base.meet_id), false);
        assert.equal(other.writes.length, 0);
    }
});

test('manual fields, spelling warnings and conflicting linked evidence stay protected', async () => {
    for (const db of [
        ingestionFixture([{ ...meet, manual_correction: true }]),
        ingestionFixture([meet, { meet_id: 80, city: 'Charlote', state: 'NC' }]),
        ingestionFixture([meet], [{ ...listing, city: 'Concord' }])
    ]) {
        assert.equal(await db.ingest(7537), false);
        assert.equal(db.writes.length, 0);
        assert.ok(db.logs.length);
    }
});

test('concurrent target and listing edits cancel stale proposals', async () => {
    const target = ingestionFixture([meet]);
    target.beforeWrite = rows => { rows[0].city = 'Manual edit'; };
    await assert.rejects(target.ingest(7537), /changed/);
    assert.equal(target.rows[0].city, 'Manual edit');
    const source = ingestionFixture([base], [fullListing]);
    let reads = 0;
    source.beforeRead = (table, params) => {
        if (table === 'usaw_meet_listings' && params.get('meet_id') === 'eq.7537' && ++reads === 2) {
            source.links[0].city = 'Concord';
        }
    };
    await assert.rejects(source.ingest(7537), /Linked geography changed/);
    assert.equal(source.writes.length, 0);
});

test('listing enrichment preserves existing coordinates and propagates consistent structured fields', async () => {
    const row = { ...fullListing, state: null, city: null, latitude: 35, longitude: -80 };
    const db = ingestionFixture([base], [row]);
    await enrichListing(db.client, row, { latitude: null, longitude: null, state: 'SC' }, db.ingest);
    assert.equal(db.links[0].latitude, 35);
    assert.equal(db.links[0].state, 'North Carolina');
    assert.equal(db.rows[0].city, 'Charlotte');
    assert.deepEqual(listingGeography({ ...row, city: 'Raleigh' }), {});
    assert.deepEqual(listingGeography({ ...row, manual_correction: true }), {});
});

test('only a changed coordinate pair invalidates an existing derived elevation', () => {
    const failure = { latitude: null, longitude: null, city: '', state: 'SC', elevation_meters: null,
        geocode_success: false, geocode_error: 'unavailable' };
    assert.deepEqual(geocodePatch(meet, failure), {});
    assert.deepEqual(geocodePatch(base, failure), { geocode_success: false, geocode_error: 'unavailable' });
    assert.deepEqual(geocodePatch(meet, { elevation_meters: 1, elevation_source: 'new' }), {});
    const improved = { latitude: 35, longitude: -80, geocode_success: true, geocode_precision_score: 5 };
    assert.deepEqual(geocodePatch(meet, improved, true), {});
    const low = { ...meet, geocode_precision_score: 2 };
    assert.deepEqual(geocodePatch(low, improved, true), { ...improved,
        elevation_meters: null, elevation_source: null, elevation_fetched_at: null });
    assert.deepEqual(geocodePatch(low, { ...improved, elevation_meters: 30 }, true),
        { ...improved, elevation_meters: 30 });
    assert.deepEqual(geocodePatch({ ...low, elevation_source: 'manual' }, improved, true), {});
    assert.equal(geocodePatch(low, { ...improved, latitude: meet.latitude,
        longitude: meet.longitude, elevation_meters: 30 }, true).elevation_meters, undefined);
});

const { pointIssue, dateIssue, geocoderIssue, evidenceIssue } =
    require('../scripts/geographic/lib/meet-geography-validation');

test('calendar validation rejects rollover dates, wrong years and stale listing ranges', async () => {
    for (const date_range of ['October 11th 2013', 'February 30th 2026',
        'October 12th 2026 - October 10th 2026', '2026-10-11 - unknown']) {
        const db = ingestionFixture([base]);
        assert.equal(await db.ingest(7537, { date_range, address: meet.address }), false);
        assert.equal(db.writes.length, 0);
    }
    assert.equal(dateIssue({ ...listing, event_date: 'October 11th 2013' }), 'listing_date_mismatch');
    assert.equal(dateIssue({ Date: '2017-10-14', date_range: 'October 19th 2013' }), 'event_date_mismatch');
    assert.equal(dateIssue({ Date: '2012-02-18', date_range: 'November 14th 2026' }), 'event_date_mismatch');
    assert.equal(dateIssue({ Date: '2026-10-11', date_range:
        'October 10th 2026 8:00 AM (MST) - October 11th 2026 8:00 PM (MST)' }), null);
    const db = ingestionFixture([base]);
    assert.equal(await db.ingest(7537, { address: meet.address, meet_name: 'Changed title' }), false);
});

test('Sport80 and listing imports hold the Talon Cup and ambiguous Dallas assignments', async () => {
    for (const [address, latitude, longitude] of [
        ['4500 West Tropicana Ave, Las Vebas, Utah, 89103', 36.1050446, -115.2022549],
        ['745 Main St, Dallas, Oregon, 97388', 32.7766642, -96.7969879]
    ]) {
        const db = ingestionFixture([base]);
        await db.ingest(7537, { address }, { latitude, longitude, strategy: 'sport80_google_maps_iframe_src' });
        assert.equal(db.writes.length, 0);
        assert.match(db.logs[0], /point_state_mismatch/);
        const source = { ...listing, address, city: null, state: null, latitude, longitude };
        assert.deepEqual(listingGeography(source), {});
        const linked = ingestionFixture([base], [source]);
        await linked.ingest(7537);
        assert.equal(linked.writes.length, 0);
    }
    assert.equal(pointIssue({ address: '4500 West Tropicana Ave, Las Vegas, Nevada, 89103' },
        { latitude: 36.1050446, longitude: -115.2022549 }), null);
});

test('city-only corrections for Cary and Moore cannot receive venue coordinates or elevations', async () => {
    for (const [address, latitude, longitude] of [
        ['Cary, North Carolina, United States of America', 35.7882893, -78.7812081],
        ['Moore, Oklahoma', 35.34, -97.49]
    ]) {
        const row = { ...base, address };
        const values = { latitude, longitude, geocode_success: true, geocode_precision_score: 6 };
        assert.deepEqual(geocodePatch(row, values), {});
        assert.deepEqual(geocodePatch({ ...row, latitude, longitude }, { elevation_meters: 12 }), {});
        const db = ingestionFixture([row]);
        await db.ingest(7537, { address }, values);
        assert.equal(db.writes.length, 0);
    }
});

test('postal, locality, low precision and returned street disagreements stop geocoding', () => {
    const details = { house_number: '624', road: 'Anderson Street', city: 'Charlotte',
        state: 'North Carolina', postcode: '28205-1212' };
    const point = { success: true, precision_score: 6, latitude: 35.248923, longitude: -80.7962059 };
    assert.equal(geocoderIssue(meet, { ...point, address_details: details }), null);
    for (const diff of [{ postcode: '28201' }, { city: 'Raleigh' }, { state: 'South Carolina' },
        { house_number: '642' }, { road: null }]) {
        assert.ok(geocoderIssue(meet, { ...point, address_details: { ...details, ...diff } }));
    }
    assert.equal(evidenceIssue({ ...meet, zip_code: '28201' }), 'conflicting_zip_code');
    assert.equal(geocoderIssue(meet, { ...point, precision_score: 2 }), 'low_precision');
    assert.ok(pointIssue(meet, { latitude: 0, longitude: 0 }));
    assert.ok(pointIssue(meet, { latitude: 35, longitude: null }));
});

test('verified Oregon coordinates allow only a missing elevation to be filled', async () => {
    const row = { ...base, address: '745 Main St, Dallas, Oregon, 97338',
        latitude: 44.9220878, longitude: -123.3168331, elevation_meters: null,
        geocode_strategy_used: 'manual_verified_venue_6649' };
    const fill = { elevation_meters: 101, elevation_source: 'open-meteo' };
    assert.deepEqual(geocodePatch(row, fill), fill);
    for (const change of [{ manual_correction: true }, { elevation_meters: 100 },
        { elevation_source: 'Manual' }, { geocode_strategy_used: 'manual' }]) {
        assert.deepEqual(geocodePatch({ ...row, ...change }, fill), {});
    }
    assert.deepEqual(geocodePatch(row, { ...fill, latitude: 40 }), {});
    const db = ingestionFixture([row]);
    const { updateCurrentMeet } = require(script);
    assert.equal(await updateCurrentMeet(db.client, row, fill), true);
    assert.equal(db.rows[0].latitude, row.latitude);
    assert.equal(db.rows[0].elevation_meters, 101);
    const concurrent = ingestionFixture([row]);
    concurrent.beforeWrite = rows => { rows[0].longitude = -123; };
    await assert.rejects(updateCurrentMeet(concurrent.client, row, fill), /changed/);
});

test('verified Oregon venue holds conflicting postal codes without supplying missing values', async () => {
    const venue = { ...base, meet_id: 7596, Date: '2026-11-22', date_range: 'November 22nd 2026',
        address: '745 Main St, Dallas, Oregon, 97338', city: 'Dallas', state: 'Oregon',
        latitude: 44.9220878, longitude: -123.3168331, geocode_strategy_used: 'manual_verified_venue_6649' };
    const db = ingestionFixture([base, venue]);
    const { postalConflict } = require(script);
    const address = '745 Main Street, Dallas, OR, 97351';
    assert.equal(await postalConflict(db.client, { address }), true);
    assert.equal(await postalConflict(db.client, { address: '745 Main St, Dallas, Texas, 75201' }), false);
    assert.equal(await db.ingest(base.meet_id, { address }), false);
    assert.equal(db.writes.length, 0);
    await db.ingest(base.meet_id, { address: '745 Main St, Dallas, OR' });
    assert.equal(db.rows[0].city, 'Dallas');
    assert.equal(db.rows[0].zip_code, undefined);
    assert.equal(db.rows[0].latitude, undefined);
});

test('same-state listing coordinates far from a proposed venue block the write', async () => {
    const db = ingestionFixture([base], [{ ...fullListing, latitude: 34.241029, longitude: -77.950257 }]);
    assert.equal(await db.ingest(base.meet_id, { address: meet.address },
        { latitude: 35.248923, longitude: -80.7962059 }), false);
    assert.match(db.logs[0], /linked_point_mismatch/);
    assert.equal(db.writes.length, 0);
});

test('Sport80 event matching requires a unique name in the calendar range', () => {
    const event = { meet_name: base.Meet, date_range: 'October 10th 2026 - October 11th 2026' };
    assert.equal(matchEvent([base, { ...base, Date: '2025-10-11' }], event), base);
    assert.equal(matchEvent([base, { ...base, Date: '2026-10-10' }], event), null);
    assert.equal(matchEvent([base], { ...event, date_range: '' }), null);
    assert.equal(matchEvent([base], { ...event, date_range: '2026-10-11' }), base);
});

test('Supabase client reads both tables through a simulated transport with reduced page sizes', async () => {
    const calls = [];
    const snapshot = await readDatabase(fakeEnv, async (url, options) => {
        const { pathname, searchParams } = new URL(url);
        const table = pathname.split('/').pop();
        const offset = Number(searchParams.get('offset'));
        const headers = new Headers(options.headers);
        calls.push([table, offset, options.method, searchParams.get('order'), searchParams.get('meet_id'),
            headers.get('prefer'), headers.get('apikey')]);
        if (table === 'usaw_meets') return page([offset ? { ...base, meet_id: 7538 } : meet], 2, offset);
        return page([{ ...listing, listing_id: offset + 1 }], 2, offset);
    });
    assert.deepEqual(calls, ['usaw_meets', 'usaw_meet_listings'].flatMap(table => [0, 1].map(offset => [
        table, offset, 'GET', table === 'usaw_meets' ? 'meet_id.asc' : 'listing_id.asc',
        table === 'usaw_meets' ? null : 'not.is.null', 'count=exact', 'synthetic-secret'
    ])));
    assert.equal(snapshot.meets.length, 2);
    assert.equal(snapshot.listings.length, 2);
    assert.equal(preview(snapshot.meets, snapshot.listings).coverage.city.projected, 1);
});

test('service role key works without a secret key and missing configuration fails closed', async () => {
    const env = { SUPABASE_URL: fakeEnv.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'synthetic-role' };
    const result = await readDatabase(env, async (url, options) => {
        assert.equal(new Headers(options.headers).get('apikey'), 'synthetic-role');
        return String(url).includes('usaw_meets') ? page([meet], 1) : page([], 0);
    });
    assert.deepEqual(result.listings, []);
    await assert.rejects(readDatabase({}), /SUPABASE_SECRET_KEY/);
});

test('Supabase failures, missing counts, inconsistent pages and broken links abort the preview', async () => {
    for (const [responses, message] of [
        [[page([], 0)], /No completed meets/],
        [[Response.json([meet])], /Incomplete/],
        [[page([meet], 2), page([], 2)], /Incomplete/],
        [[page([meet], 2), page([meet], 3)], /changing result/],
        [[page([meet], 2), page([meet], 2)], /repeated meet_id/],
        [[page([meet], 1), page([{ ...listing, meet_id: 99 }], 1)], /outside/],
        [[page([meet], 1), Response.json({ message: 'denied' }, { status: 403 })], /usaw_meet_listings.*denied/]
    ]) {
        await assert.rejects(readDatabase(fakeEnv, async () => responses.shift()), message);
    }
});
