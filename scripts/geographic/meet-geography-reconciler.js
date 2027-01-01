'use strict';

const { isDeepStrictEqual } = require('node:util');
const { clean, fold, stateName, cityName, domestic, virtual, inspectLocation, comparisonKey, spellingWarnings } =
    require('./lib/meet-geography-normalizer');

const { dateIssue, evidenceIssue, pointIssue, linkedVenueIssue, venue } = require('./lib/meet-geography-validation');
const structured = ['city', 'state', 'street_address', 'zip_code', 'country'];
const audited = [...structured, 'address', 'location_text', 'latitude', 'longitude'];
const present = value => clean(value) !== '';
const manualFields = row => /manual/i.test(clean(row.elevation_source)) || ['true','1'].includes(fold(row.manual_correction));
const protectedMeet = row => /manual/i.test(clean(row.geocode_strategy_used)) || manualFields(row);
const elevationKeys = ['elevation_meters', 'elevation_source', 'elevation_fetched_at'];
function canFillElevation(row) {
    return !manualFields(row) && (!protectedMeet(row) || verifiedVenue(row)) &&
        !present(row.elevation_meters) && !dateIssue(row) && !pointIssue(row);
}
function elevationOnly(row, patch) {
    return present(patch.elevation_meters) && Object.keys(patch).every(k => elevationKeys.includes(k)) &&
        canFillElevation(row);
}
function clearOldElevation(row, patch) {
    if (present(patch.latitude) && !present(patch.elevation_meters) && elevationKeys.some(k => present(row[k])) &&
        (Number(patch.latitude) !== Number(row.latitude) || Number(patch.longitude) !== Number(row.longitude))) {
        for (const key of elevationKeys) patch[key] = null;
    }
}

function reconcile(meet, listings = []) {
    const reasons = new Set();
    const evidence = [];
    const parsingIssues = [];
    const candidates = [];
    const changes = {};
    const linked = listings.filter(row => present(row.meet_id) && String(row.meet_id) === String(meet.meet_id));

    function inspect(row, source) {
        const parsedFields = {};
        evidence.push({ source, fields: row });
        if (present(row.country) && !domestic(row.country)) reasons.add('unsupported_country');
        if (present(row.state) && !stateName(row.state)) reasons.add('unknown_state');
        if (present(row.city) && !cityName(row.city)) reasons.add('invalid_city');
        for (const key of ['address', 'location_text']) {
            if (!present(row[key])) continue;
            const origin = source + '.' + key;
            const parsed = inspectLocation(row[key]);
            if (parsed.issue) {
                parsingIssues.push({ source: origin, reason: parsed.issue, localities: parsed.localities });
                reasons.add(parsed.issue);
                if (parsed.evidence) evidence.push({ source: origin, fields: parsed.evidence });
                continue;
            }
            const item = { source: origin, fields: parsed.fields };
            parsedFields[key] = item;
            evidence.push(item);
        }
        return parsedFields;
    }

    const local = inspect(meet, 'meet');
    if (local.address) candidates.push({ ...local.address, classification: 'A' });
    if (local.location_text) candidates.push({ ...local.location_text, classification: 'B' });
    if ([meet.Meet, meet.Level, meet.address, meet.location_text].some(virtual)) reasons.add('virtual_event');
    if (protectedMeet(meet)) {
        reasons.add('manual_review');
    }
    const exact = new Set();
    let reviewLocation = null;
    for (const row of linked) {
        const source = 'listing.' + row.listing_id;
        const verified = present(row.listing_id) && present(meet.Meet) && fold(row.meet_name) === fold(meet.Meet) &&
            /^\d{4}-\d{2}-\d{2}$/.test(clean(meet.Date)) && clean(row.start_date) === clean(meet.Date) &&
            fold(row.meet_match_status) === 'matched';
        const parsed = inspect(row, source);
        if (!verified) continue;
        if ([row.meet_type, row.meet_name, row.address, row.location_text].some(virtual)) reasons.add('virtual_event');
        const city = cityName(row.city);
        const state = stateName(row.state);
        if (city && state) {
            exact.add(String(row.listing_id));
            // The address and structured fields must come from the same listing.
            // Conflicts across all sources are checked below.
            if (parsed.address && fold(parsed.address.fields.city) === fold(city) &&
                parsed.address.fields.state === state) {
                candidates.push({ ...parsed.address, classification: 'C' });
            } else {
                reviewLocation ??= { city, state, source };
            }
        } else if (parsed.address || parsed.location_text) {
            const item = parsed.address || parsed.location_text;
            reviewLocation ??= { city: item.fields.city, state: item.fields.state, source: item.source };
        }
    }

    // Include weaker associations as contradiction checks, never as sources.
    const conflicts = {};
    for (const field of structured) {
        const values = evidence.filter(item => present(item.fields[field]))
            .map(item => ({ source: item.source, value: item.fields[field] }));
        if (new Set(values.map(item => comparisonKey(field, item.value))).size > 1) {
            reasons.add('conflicting_' + field);
            conflicts[field] = values;
        }
    }
    const blocker = ['manual_review', 'virtual_event', 'unsupported_country', 'conflicting_country',
        'contradictory_embedded_locality', 'conflicting_state', 'conflicting_city', 'unknown_state',
        'invalid_city'].find(reason => reasons.has(reason));
    if (!blocker) {
        for (const field of structured) {
            if (present(meet[field]) || conflicts[field]) continue;
            const item = candidates.find(candidate => present(candidate.fields[field]));
            if (item) changes[field] = {
                before: meet[field] ?? null, after: item.fields[field],
                source: item.source, classification: item.classification
            };
        }
    }
    if (Object.values(changes).some(change => change.source.startsWith('meet.')) &&
        parsingIssues.some(item => item.source.startsWith('listing.'))) {
        reasons.add('malformed_listing_with_meet_location');
    }

    const missing = audited.filter(field => !present(meet[field]) && !changes[field]);
    const missingLocality = missing.includes('city') || missing.includes('state');
    let primaryReason = null;
    if (missing.some(field => structured.includes(field))) {
        primaryReason = blocker;
        if (!primaryReason && missingLocality) {
            primaryReason = parsingIssues[0]?.reason ?? (reviewLocation ? 'listing_only_requires_review' :
                linked.length ? 'no_verified_location' : 'no_usable_source');
        }
        primaryReason ??= [...reasons].find(reason => reason.startsWith('conflicting_')) ||
            parsingIssues[0]?.reason || 'insufficient_detail';
        reasons.add(primaryReason);
    }
    let classification = Object.values(changes)[0]?.classification;
    if (!classification) {
        if (blocker || Object.keys(conflicts).length) classification = 'E';
        else if (!missingLocality) classification = 'existing';
        else classification = reviewLocation ? 'D' : 'F';
    }
    for (const field of ['address', 'location_text']) {
        if (missing.includes(field)) reasons.add('missing_' + field);
    }
    const coordinateIssues = [];
    for (const [field, limit] of [['latitude', 90], ['longitude', 180]]) {
        if (!present(meet[field])) coordinateIssues.push('missing_' + field);
        else if (!Number.isFinite(Number(meet[field])) || Math.abs(Number(meet[field])) > limit) {
            coordinateIssues.push('invalid_' + field);
        }
    }
    return {
        meet_id: meet.meet_id, changes, conflicts, missing, coordinateIssues, parsingIssues, reasons: [...reasons],
        linkedListings: linked.length, exactStructuredListings: exact.size,
        classification, primaryReason, reviewLocation: classification === 'D' ? reviewLocation : null
    };
}

function preview(meets, listings) {
    const byMeet = new Map();
    for (const row of listings) {
        const key = String(row.meet_id);
        if (!byMeet.has(key)) byMeet.set(key, []);
        byMeet.get(key).push(row);
    }
    const coverage = Object.fromEntries(audited.map(field => [field, { before: 0, projected: 0 }]));
    const groups = { year: new Map(), level: new Map(), strategy: new Map() };
    const reasons = new Map();
    const parsingIssuesBySource = {};
    const unresolved = { city: {}, anyStructuredField: {} };
    const classifications = {};
    const emptyFields = () => Object.fromEntries(structured.map(field => [field, 0]));
    const recovered = { total: emptyFields(), meet: emptyFields(), listing: emptyFields() };
    const locations = [];
    const increment = (counts, key) => { counts[key] = (counts[key] || 0) + 1; };
    const records = [];
    let proposedMeets = 0;
    for (const meet of meets) {
        const result = reconcile(meet, byMeet.get(String(meet.meet_id)));
        for (const issue of result.parsingIssues) {
            const key = issue.source.replace(/^listing\.[^.]+\./, 'listing.');
            parsingIssuesBySource[key] ??= {};
            increment(parsingIssuesBySource[key], issue.reason);
        }
        const changed = Object.keys(result.changes).length > 0;
        if (changed) proposedMeets++;
        increment(classifications, result.classification);
        if (result.primaryReason) increment(unresolved.anyStructuredField, result.primaryReason);
        if (result.missing.includes('city')) increment(unresolved.city, result.primaryReason);
        for (const [field, change] of Object.entries(result.changes)) {
            recovered.total[field]++;
            recovered[change.classification === 'C' ? 'listing' : 'meet'][field]++;
        }
        locations.push({
            meet_id: meet.meet_id, city: result.changes.city?.after ?? meet.city,
            state: result.changes.state?.after ?? meet.state
        });
        for (const field of audited) {
            if (present(meet[field])) coverage[field].before++;
            if (present(meet[field]) || result.changes[field]) coverage[field].projected++;
        }
        for (const [group, value] of [
            [groups.year, clean(meet.Date).slice(0, 4)], [groups.level, meet.Level],
            [groups.strategy, meet.geocode_strategy_used]
        ]) {
            const key = clean(value) || '(none)';
            if (!group.has(key)) group.set(key, {
                total: 0, proposed: 0, cityAdded: 0, cityUnresolved: 0, projected: emptyFields()
            });
            const counts = group.get(key);
            counts.total++;
            for (const field of structured) {
                if (present(meet[field]) || result.changes[field]) counts.projected[field]++;
            }
            if (changed) counts.proposed++;
            if (result.changes.city) counts.cityAdded++;
            if (result.missing.includes('city')) counts.cityUnresolved++;
        }
        for (const reason of [...result.reasons, ...result.coordinateIssues]) {
            reasons.set(reason, (reasons.get(reason) || 0) + 1);
        }
        if (changed || result.reasons.length || result.missing.length || result.coordinateIssues.length) records.push(result);
    }
    return {
        mode: 'preview', total: meets.length, proposedMeets, unchanged: meets.length - proposedMeets,
        classifications, recovered, unresolved, parsingIssuesBySource, spellingWarnings: spellingWarnings(locations),
        coverage, reasons: Object.fromEntries(reasons),
        groups: Object.fromEntries(Object.entries(groups).map(([key, counts]) => [key, Object.fromEntries(counts)])),
        records
    };
}

// Keep the same ordering and evidence for preview, revalidation and verification.
async function readTables(client) {
    const meets = await client.query(`
        SELECT meet_id, "Meet", to_char("Date"::date, 'YYYY-MM-DD') AS "Date", "Level",
               address, location_text, city, state, street_address, zip_code, country,
               latitude, longitude, geocode_strategy_used,
               COALESCE(to_jsonb(m)->>'manual_correction', 'false') <> 'false' AS manual_correction
        FROM public.usaw_meets m ORDER BY meet_id`);
    const listings = await client.query(`
        SELECT listing_id, meet_id, meet_name, to_char(start_date, 'YYYY-MM-DD') AS start_date,
               meet_match_status, meet_type,
               address, location_text, city, state, street_address, zip_code, country
        FROM public.usaw_meet_listings WHERE meet_id IS NOT NULL ORDER BY listing_id`);
    return { meets: meets.rows, listings: listings.rows };
}

async function readSnapshot(client) {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
        return await readTables(client);
    } finally {
        await client.query('ROLLBACK');
    }
}

function observedCoverage(meets) {
    return Object.fromEntries(audited.map(field => [field, meets.filter(row => present(row[field])).length]));
}

function cleanPlan(snapshot) {
    const { meets, listings } = snapshot;
    const report = preview(meets, listings);
    const flagged = new Set(report.spellingWarnings.flatMap(pair =>
        pair.variants.flatMap(variant => variant.meetIds.map(String))));
    const rows = report.records.filter(row =>
        ['A', 'B', 'C'].includes(row.classification) && !flagged.has(String(row.meet_id)) &&
        !Object.keys(row.conflicts).length && !row.parsingIssues.length);
    const audit = [];
    const batches = new Map();
    const expected = new Map(meets.map(meet => [String(meet.meet_id), { ...meet }]));
    if (expected.size !== meets.length) throw new Error('Duplicate meet identifier');
    for (const { meet_id, changes } of rows) {
        const target = expected.get(String(meet_id));
        const fields = structured.filter(field => Object.hasOwn(changes, field));
        if (!fields.length || fields.length !== Object.keys(changes).length) throw new Error('Unexpected change set');
        const patch = { meet_id };
        for (const field of fields) {
            const change = changes[field];
            if (present(target[field]) || !present(change.after) || (target[field] ?? null) !== change.before) {
                throw new Error(`Unsafe change on meet ${meet_id} field ${field}`);
            }
            audit.push({ meet_id, field, ...change });
            patch[field] = target[field] = change.after;
        }
        const key = fields.join(',');
        if (!batches.has(key)) batches.set(key, { fields, patches: [] });
        batches.get(key).patches.push(patch);
    }
    const expectedMeets = [...expected.values()];
    const summary = {
        total: meets.length, eligibleMeets: rows.length, deferredMeets: report.proposedMeets - rows.length,
        eligibleFields: audit.length, before: observedCoverage(meets),
        projected: observedCoverage(expectedMeets),
        meet7537: audit.filter(entry => String(entry.meet_id) === '7537'), audit
    };
    return { summary, batches, expectedMeets };
}

// Only fixed allowlisted column names enter the statement. Group rows with
// identical field sets to avoid targeting unchanged columns or firing their triggers.
async function updateBatch(client, { fields, patches }) {
    const assignments = fields.map(field => field + ' = p.' + field).join(', ');
    const guards = fields.map(field => `(m.${field} IS NULL OR m.${field}::text ~ '^[[:space:]]*$')`);
    const result = await client.query(`
        UPDATE public.usaw_meets AS m SET ${assignments}
        FROM jsonb_populate_recordset(NULL::public.usaw_meets, $1::jsonb) AS p
        WHERE m.meet_id = p.meet_id AND ${guards.join(' AND ')}
        RETURNING m.meet_id`, [JSON.stringify(patches)]);
    if (result.rowCount !== patches.length) throw new Error('Unexpected updated row count for ' + fields.join(', '));
}

async function executeClean(client) {
    const snapshot = await readSnapshot(client);
    if (!snapshot.meets.length) throw new Error('No completed meets visible');
    const { summary, batches, expectedMeets } = cleanPlan(snapshot);
    if (!batches.size) return { mode: 'no_changes', ...summary, after: summary.before };

    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    try {
        // Reject policy-filtered reads instead of making a global spelling
        // decision on a partial population. This grants no additional access.
        await client.query('SET LOCAL row_security = off');
        // Spelling eligibility depends on the entire population. Row locks alone
        // would allow new listing links or new spelling variants during a run.
        await client.query('LOCK TABLE public.usaw_meets, public.usaw_meet_listings IN SHARE ROW EXCLUSIVE MODE NOWAIT');
        if (!isDeepStrictEqual(await readTables(client), snapshot)) {
            throw new Error('Meet or listing evidence changed since preflight');
        }
        for (const batch of batches.values()) await updateBatch(client, batch);
        const verified = await readTables(client);
        if (!isDeepStrictEqual(verified.meets, expectedMeets) || !isDeepStrictEqual(verified.listings, snapshot.listings)) {
            throw new Error('Post-write verification failed');
        }
        summary.after = observedCoverage(verified.meets);
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    }
    try {
        const result = await client.query('COMMIT');
        if (result.command !== 'COMMIT') throw new Error('Unexpected transaction status');
    } catch (error) {
        throw new Error('Commit unconfirmed. Verify database state before retrying. ' + error.message);
    }
    return { mode: 'committed', ...summary };
}

// Each page is a separate request. Check counts and key order so a truncated
// response or shifting offsets cannot silently produce a partial report.
async function readPages(client, table, key, columns, filter = query => query) {
    const rows = [];
    let total;
    let previous = -Infinity;
    do {
        const query = filter(client.from(table).select(columns, { count: 'exact' }));
        const { data, count, error } = await query.order(key, { ascending: true })
            .range(rows.length, rows.length + 999);
        if (error) throw new Error(`Failed reading ${table} at row ${rows.length}: ${error.message}`);
        if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(data) ||
            (total !== undefined && total !== count) || rows.length + data.length > count ||
            (!data.length && rows.length < count)) {
            throw new Error(`Incomplete or changing result for ${table} at row ${rows.length}`);
        }
        total = count;
        for (const row of data) {
            const id = Number(row?.[key]);
            if (!present(row?.[key]) || !Number.isSafeInteger(id) || id <= previous) {
                throw new Error(`Invalid or repeated ${key} in ${table}`);
            }
            previous = id;
            rows.push(row);
        }
    } while (rows.length < total);
    return rows;
}

// Live ingestion is scoped to a single affected meet. The owner-only historical
// writer above is never invoked by scheduled jobs.
const listingColumns = 'listing_id,meet_id,meet_name,start_date,meet_match_status,meet_type,' +
    'address,location_text,city,state,street_address,zip_code,country';

function linkedEvidence(client, meetId) {
    return readPages(client, 'usaw_meet_listings', 'listing_id',
        listingColumns + ',event_date,end_date,latitude,longitude', query => query.eq('meet_id', meetId));
}

const verifiedVenue = row => /^manual_verified_venue_[1-9]\d*$/.test(row.geocode_strategy_used);
const postalReferences = new WeakMap();

// An owner-verified venue can veto a conflicting postal code for the same street,
// city and state. Never copy its postal code or point to another competition.
async function postalConflict(client, row) {
    const place = venue(row);
    const key = p => JSON.stringify([p.state, p.city, p.street_address]);
    if (!place.street_address || !place.city || !place.state || !place.zip_code) return false;
    if (!postalReferences.has(client)) {
        postalReferences.set(client, readPages(client, 'usaw_meets', 'meet_id',
            'meet_id,Date,date_range,geocode_strategy_used,city,state,street_address,zip_code,address,location_text,country,latitude,longitude',
            query => query.like('geocode_strategy_used', 'manual_verified_venue_%')).then(rows => {
            const refs = new Map();
            for (const ref of rows) {
                if (!verifiedVenue(ref) || dateIssue(ref) || pointIssue(ref)) continue;
                const verified = venue(ref);
                if (!verified.zip_code) continue;
                const id = key(verified);
                if (!refs.has(id)) refs.set(id, new Set());
                refs.get(id).add(verified.zip_code);
            }
            return refs;
        }));
    }
    const codes = (await postalReferences.get(client)).get(key(place));
    return !!codes && (codes.size > 1 || !codes.has(place.zip_code));
}

function guardValues(query, row, keys) {
    for (const field of new Set(keys)) {
        if (row[field] === undefined) continue;
        query = row[field] === null ? query.is(field, null) : query.eq(field, row[field]);
    }
    return query;
}

async function updateCurrentMeet(client, meet, patch, reviewedListings) {
    if (!Object.keys(patch).length || (protectedMeet(meet) && !elevationOnly(meet, patch))) return false;
    if (dateIssue({ ...meet, ...patch }) || (present(patch.latitude) && pointIssue({ ...meet, ...patch }))) return false;
    if (await postalConflict(client, { ...meet, ...patch })) return false;
    if (present(patch.latitude) || present(patch.elevation_meters) || reviewedListings) {
        const linked = await linkedEvidence(client, meet.meet_id);
        if (reviewedListings && !isDeepStrictEqual(reviewedListings, linked)) {
            throw new Error('Linked geography changed for meet ' + meet.meet_id);
        }
        if (linkedVenueIssue({ ...meet, ...patch }, linked)) return false;
    }
    const query = client.from('usaw_meets').update(patch).eq('meet_id', meet.meet_id);
    const { data, error } = await guardValues(query, meet, [
        'Meet', 'Date', 'Level', 'address', 'location_text', 'manual_correction',
        'date_range', 'geocode_strategy_used', 'latitude', 'longitude', ...elevationKeys,
        ...structured, ...Object.keys(patch)
    ]).select('meet_id').maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) throw new Error('Meet changed during geographic update: ' + meet.meet_id);
    return true;
}

function addressPatch(meet, address, coordinates) {
    if (protectedMeet(meet)) return {};
    const patch = {};
    for (const [field, value] of Object.entries({
        address: address.address, location_text: address.location, date_range: address.date_range
    })) {
        if (!present(meet[field]) && present(value)) patch[field] = value;
    }
    if (present(meet.address) && fold(meet.address) !== fold(address.address)) return {};
    if (coordinates && !pointIssue({ ...meet, ...patch }, coordinates) && !present(meet.latitude) && !present(meet.longitude) &&
        [coordinates.latitude, coordinates.longitude].every((n, i) =>
            present(n) && Number.isFinite(Number(n)) && Math.abs(Number(n)) <= (i ? 180 : 90))) {
        Object.assign(patch, {
            latitude: coordinates.latitude, longitude: coordinates.longitude, geocode_precision_score: 6,
            geocode_strategy_used: coordinates.strategy, geocode_success: true,
            geocode_display_name: 'Direct coordinates from Sport80'
        });
        clearOldElevation(meet, patch);
    }
    return patch;
}

function geocodePatch(meet, values, retryLowPrecision = false) {
    if (elevationOnly(meet, values)) return { ...values };
    if (protectedMeet(meet) || dateIssue(meet)) return {};
    const patch = { ...values };
    // Coordinates and geocoder labels never supply host address components.
    for (const field of [...structured, 'address', 'location_text']) delete patch[field];
    const unchangedPoint = Number(meet.latitude) === Number(patch.latitude) &&
        Number(meet.longitude) === Number(patch.longitude);
    if (!present(patch.elevation_meters) || !present(patch.latitude) ||
        (unchangedPoint && present(meet.elevation_meters))) {
        for (const field of elevationKeys) delete patch[field];
    }
    if (present(meet.wso_geography) || !present(patch.wso_geography)) delete patch.wso_geography;
    if (Object.hasOwn(patch, 'latitude') && (present(meet.latitude) || present(meet.longitude))) {
        if (!retryLowPrecision || !patch.geocode_success || !present(meet.geocode_precision_score) ||
            meet.geocode_precision_score > 3 || !(patch.geocode_precision_score > meet.geocode_precision_score) ||
            !present(patch.latitude) || !present(patch.longitude)) return {};
    }
    if (patch.geocode_success === false) {
        return { geocode_success: false, geocode_error: patch.geocode_error };
    }
    if (Object.hasOwn(patch, 'latitude') || Object.hasOwn(patch, 'longitude')) {
        if (pointIssue(meet, patch) || !(patch.geocode_precision_score >= 4)) return {};
        clearOldElevation(meet, patch);
    }
    return patch;
}

function listingGeography(row) {
    if (protectedMeet(row) || evidenceIssue(row)) return {};
    const result = reconcile({ ...row, Meet: row.meet_name, Level: row.meet_type });
    if (result.parsingIssues.length || Object.keys(result.conflicts).length) return {};
    return Object.fromEntries(Object.entries(result.changes).map(([key, change]) => [key, change.after]));
}

async function enrichListing(client, row, values, ingest, retryLowPrecision = false) {
    if (protectedMeet(row) && !elevationOnly(row, values)) return false;
    const patch = { ...geocodePatch(row, values, retryLowPrecision), ...listingGeography(row) };
    if (!Object.keys(patch).length) return false;
    if (await postalConflict(client, { ...row, ...patch })) return false;
    const query = client.from('usaw_meet_listings').update(patch).eq('listing_id', row.listing_id);
    const { data, error } = await guardValues(query, row, [
        'meet_id', 'meet_name', 'start_date', 'meet_match_status', 'address', 'location_text',
        'event_date', 'end_date', 'manual_correction', 'geocode_strategy_used', 'latitude', 'longitude', ...elevationKeys, ...structured, ...Object.keys(patch)
    ]).select('meet_id').maybeSingle();
    if (error || !data) throw new Error(error?.message || 'Listing changed during enrichment: ' + row.listing_id);
    if (data.meet_id != null) await ingest(data.meet_id);
    return true;
}

// Share the spelling reference across one scraper run. Listing evidence is
// always read for the individual target, including weak links for conflicts.
function createMeetIngestion(client, log = console.log) {
    let places;
    return async function ingest(meetId, address, coordinates) {
        if (!/^[1-9]\d*$/.test(String(meetId))) throw new Error('Invalid meet identifier');
        const { data: meet, error } = await client.from('usaw_meets').select('*')
            .eq('meet_id', meetId).single();
        if (error || !meet) throw new Error(error?.message || 'Missing meet ' + meetId);
        if (protectedMeet(meet)) {
            log('Geography preserved for manual meet ' + meetId);
            return false;
        }
        if (dateIssue(meet) || (address?.meet_name && fold(meet.Meet) !== fold(address.meet_name)) ||
            (address?.date_range && dateIssue({ ...meet, date_range: address.date_range }))) {
            log('Event identity held for review: ' + meetId);
            return false;
        }
        if (address && present(meet.address) && present(address.address) &&
            fold(meet.address) !== fold(address.address)) {
            log('Changed Sport80 address held for review: ' + meetId);
            return false;
        }
        if (!address && structured.every(field => present(meet[field]))) return false;
        const raw = address ? addressPatch(meet, address, coordinates) : {};
        const current = { ...meet, ...raw };
        const listings = await linkedEvidence(client, meetId);
        const result = reconcile(current, listings);
        const issue = evidenceIssue(current) || linkedVenueIssue(current, listings) ||
            (coordinates && pointIssue(current, coordinates)) || Object.keys(result.conflicts)[0];
        if (issue) {
            log('Meet geography held for review: ' + meetId + ' ' + issue);
            return false;
        }
        const patch = { ...raw };
        let reason = result.primaryReason;
        if (result.classification === 'E' || Object.keys(result.conflicts).length ||
            result.parsingIssues.some(issue => issue.source === 'meet.address')) {
            // Never attach new coordinates to disputed address evidence.
            for (const field of Object.keys(raw)) {
                if (!['address', 'location_text', 'date_range'].includes(field)) delete patch[field];
            }
        }
        if (Object.keys(result.changes).length && !result.parsingIssues.length && !Object.keys(result.conflicts).length) {
            const place = { meet_id: meet.meet_id, city: result.changes.city?.after ?? meet.city,
                state: result.changes.state?.after ?? meet.state };
            if (!places) {
                // Include prior deferred proposals in spelling comparisons, even
                // where neither variant has been committed to the archive yet.
                const snapshot = await readSupabaseSnapshot(client);
                const projected = preview(snapshot.meets, snapshot.listings);
                const changes = new Map(projected.records.map(row => [String(row.meet_id), row.changes]));
                places = snapshot.meets.map(row => {
                    const proposed = changes.get(String(row.meet_id));
                    return { meet_id: row.meet_id, city: proposed?.city?.after ?? row.city,
                        state: proposed?.state?.after ?? row.state };
                });
            }
            const region = places.filter(row => stateName(row.state) === stateName(place.state));
            const flagged = spellingWarnings([...region, place]).some(pair =>
                pair.variants.some(variant => variant.meetIds.includes(meet.meet_id)));
            if (flagged) reason = 'spelling_warning';
            else {
                for (const [field, change] of Object.entries(result.changes)) patch[field] = change.after;
            }
        }
        const changed = await updateCurrentMeet(client, meet, patch, listings);
        if (changed && places && (patch.city || patch.state)) {
            places.push({ meet_id: meet.meet_id, city: patch.city ?? meet.city, state: patch.state ?? meet.state });
        }
        const missing = structured.filter(field => !present(meet[field]) && !present(patch[field]));
        log('Meet geography ' + JSON.stringify({ meet_id: meetId, updated: Object.keys(patch), missing,
            reason: reason || result.parsingIssues[0]?.reason, conflicts: Object.keys(result.conflicts) }));
        return changed;
    };
}

async function reconcileRecentImports(client, ingest, since) {
    const rows = await readPages(client, 'usaw_meets', 'meet_id', 'meet_id',
        query => query.gte('scraped_date', since));
    for (const row of rows) await ingest(row.meet_id);
}

async function withPostgres(env, action) {
    if (!present(env.DATABASE_URL)) {
        throw new Error('Execution requires a direct PostgreSQL DATABASE_URL. Supabase supports preview only.');
    }
    const { Client } = require('pg');
    const client = new Client({ connectionString: env.DATABASE_URL });
    await client.connect();
    try {
        return await action(client);
    } finally {
        await client.end();
    }
}

async function readDatabase(env, fetchImpl = globalThis.fetch) {
    if (present(env.DATABASE_URL)) return withPostgres(env, readSnapshot);

    const key = env.SUPABASE_SECRET_KEY?.trim() || env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!present(env.SUPABASE_URL) || !key) {
        throw new Error('Set DATABASE_URL or SUPABASE_URL with SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY');
    }
    const { createClient } = require('@supabase/supabase-js');
    const client = createClient(env.SUPABASE_URL.trim(), key, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { fetch: fetchImpl }
    });
    return readSupabaseSnapshot(client);
}

async function readSupabaseSnapshot(client) {
    const fields = 'address,location_text,city,state,street_address,zip_code,country';
    const meets = await readPages(client, 'usaw_meets', 'meet_id',
        'meet_id,Meet,Date,Level,latitude,longitude,geocode_strategy_used,' + fields);
    if (!meets.length) throw new Error('No completed meets visible. Check Supabase read access.');
    const listings = await readPages(client, 'usaw_meet_listings', 'listing_id', listingColumns,
        query => query.not('meet_id', 'is', null));
    const ids = new Set(meets.map(meet => String(meet.meet_id)));
    if (listings.some(row => !ids.has(String(row.meet_id)))) {
        throw new Error('Linked listing references a meet outside the retrieved set');
    }
    return { meets, listings };
}

function parseOptions(args) {
    const flags = new Set(args);
    const database = flags.has('--database');
    const execute = flags.has('--execute');
    const cleanOnly = flags.has('--clean-only');
    if (flags.size !== args.length || database === flags.has('--stdin') ||
        args.some(arg => !['--database', '--stdin', '--execute', '--clean-only'].includes(arg)) ||
        (execute && (!database || !cleanOnly))) {
        throw new Error('Choose --stdin or --database for a read-only preview. Writes require --database --execute --clean-only.');
    }
    return { database, execute, cleanOnly };
}

async function main(args) {
    const { database, execute, cleanOnly } = parseOptions(args);
    if (database) require('dotenv').config({ path: require('node:path').resolve(__dirname, '../../.env'), quiet: true });
    let report;
    if (execute) {
        report = await withPostgres(process.env, executeClean);
    } else {
        const snapshot = database ? await readDatabase(process.env) :
            JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
        report = cleanOnly ? { mode: 'clean_preview', ...cleanPlan(snapshot).summary } :
            preview(snapshot.meets, snapshot.listings);
    }
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});

module.exports = { reconcile, preview, readSnapshot, readDatabase, cleanPlan, executeClean, parseOptions,
    createMeetIngestion, reconcileRecentImports, addressPatch, geocodePatch, updateCurrentMeet, guardValues,
    protectedMeet, canFillElevation, postalConflict, listingGeography, enrichListing, readPages };
