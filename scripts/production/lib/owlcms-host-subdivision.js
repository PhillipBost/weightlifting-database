'use strict';

const { IOC_TO_ISO2_MAP, normalizeToIocCountryCode, reverseGeocodeSubdivision, queryPhoton } = require('../owlcms-geocoder');

const regions = {
    CA: { AB:'Alberta', BC:'British Columbia', MB:'Manitoba', NB:'New Brunswick',
        NL:'Newfoundland and Labrador', NS:'Nova Scotia', NT:'Northwest Territories',
        NU:'Nunavut', ON:'Ontario', PE:'Prince Edward Island', QC:'Québec', SK:'Saskatchewan', YT:'Yukon' },
    AU: { ACT:'Australian Capital Territory', NSW:'New South Wales', NT:'Northern Territory',
        QLD:'Queensland', SA:'South Australia', TAS:'Tasmania', VIC:'Victoria', WA:'Western Australia' },
    US: { AL:'Alabama', AK:'Alaska', AZ:'Arizona', AR:'Arkansas', CA:'California', CO:'Colorado',
        CT:'Connecticut', DE:'Delaware', DC:'District of Columbia', FL:'Florida', GA:'Georgia',
        HI:'Hawaii', ID:'Idaho', IL:'Illinois', IN:'Indiana', IA:'Iowa', KS:'Kansas', KY:'Kentucky',
        LA:'Louisiana', ME:'Maine', MD:'Maryland', MA:'Massachusetts', MI:'Michigan', MN:'Minnesota',
        MS:'Mississippi', MO:'Missouri', MT:'Montana', NE:'Nebraska', NV:'Nevada', NH:'New Hampshire',
        NJ:'New Jersey', NM:'New Mexico', NY:'New York', NC:'North Carolina', ND:'North Dakota',
        OH:'Ohio', OK:'Oklahoma', OR:'Oregon', PA:'Pennsylvania', RI:'Rhode Island', SC:'South Carolina',
        SD:'South Dakota', TN:'Tennessee', TX:'Texas', UT:'Utah', VT:'Vermont', VA:'Virginia',
        WA:'Washington', WV:'West Virginia', WI:'Wisconsin', WY:'Wyoming' }
};

const clean = value => String(value ?? '').trim();
const fold = value => clean(value).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const fields = ['host_subdivision_name', 'host_subdivision_code'];
const snapshot = ['city', 'venue', 'country', 'host_country_code', 'latitude', 'longitude',
    'updated_at', 'geography_inference', ...fields];
const columns = ['meet_id', ...snapshot, 'selectedCountry:uploader_selections->>host_country_code',
    'cleared:uploader_selections->cleared'].join(',');

function coordinates(row) {
    return [row.latitude, row.longitude].every((v, i) =>
        clean(v) && Number.isFinite(Number(v)) && Math.abs(Number(v)) <= (i ? 180 : 90));
}

// Accept only a delimited region after a locality or address. A bare city such
// as Washington or Québec, and a federation or scope, cannot identify a region.
function addressRegions(row, country) {
    const names = regions[country] || {};
    const matches = new Set();
    for (const field of ['city', 'venue']) {
        const parts = clean(row[field]).split(',').map(clean);
        if (!parts[0]) continue;
        for (const [index, part] of parts.entries()) {
            if (!index || !parts[index - 1]) continue;
            if (field === 'venue' && index === 1 && !/\d/.test(parts[0]) && fold(parts[0]) !== fold(row.city)) continue;
            const token = part.replace(/\s+(?:\d{4,5}(?:-\d{4})?|[A-Z]\d[A-Z]\s?\d[A-Z]\d)$/i, '').replace(/\.$/, '');
            for (const [key, name] of Object.entries(names)) {
                if (token.toUpperCase() === key || fold(token) === fold(name)) matches.add(key);
            }
        }
    }
    // Australian addresses commonly omit the comma before the state.
    const suffix = country === 'AU' && clean(row.city).match(/^.+\s([A-Z]{2,3})\.?$/);
    if (suffix && Object.hasOwn(names, suffix[1])) matches.add(suffix[1]);
    return [...matches];
}

async function resolveSubdivision(row, reverse = reverseGeocodeSubdivision, search = queryPhoton) {
    const start = Date.now();
    const result = (reason, patch = {}) => ({ reason, patch, duration_ms: Date.now() - start });
    const existing = row.geography_inference || {};
    if (fields.every(f => clean(row[f]))) return result('complete');
    if (existing.manual_override || existing.subdivision_manual || existing.subdivision_backfill?.manual_override)
        return result('manual');
    if (existing.subdivision_applicable === false) return result('inapplicable');

    const textCountry = normalizeToIocCountryCode(row.country);
    const selected = clean(row.selectedCountry ?? row.uploader_selections?.host_country_code);
    const cleared = row.cleared ?? row.uploader_selections?.cleared;
    if (Array.isArray(cleared) && cleared.some(key => ['host_country_code', ...fields].includes(key)))
        return result('manual');
    const declared = clean(row.host_country_code) || selected;
    const host = declared ? normalizeToIocCountryCode(declared) : textCountry;
    const country = IOC_TO_ISO2_MAP[host];
    if (!country) return result('missing_country');
    if (selected && normalizeToIocCountryCode(selected) !== host) return result('country_conflict');
    if (textCountry && host !== textCountry) return result('country_conflict');
    const city = clean(row.city);
    if (!city && !clean(row.venue)) return result('missing_location');
    const hints = addressRegions(row, country);
    if (hints.length > 1) return result('region_conflict');

    const names = regions[country];
    let code, name, provider;
    if (hints.length) {
        code = country + '-' + hints[0];
        name = names[hints[0]];
        provider = 'host_address';
    } else {
        if (!coordinates(row)) return result('missing_coordinates');
        const locality = fold(city.split(',')[0]);
        if (!locality || locality.split(/\s*-\s*/).every(p => normalizeToIocCountryCode(p) === host))
            return result('ambiguous_location');
        // A single search hit for a city alone cannot distinguish namesakes.
        let match;
        let searchRegion;
        try {
            const venue = clean(row.venue);
            if (country === 'US' && !venue) return result('ambiguous_location');
            const candidates = await search([country === 'US' && venue, city, row.country || host].filter(Boolean).join(', '));
            const states = new Set((candidates || []).map(feature => feature.properties)
                .filter(p => p?.countrycode?.toUpperCase() === country &&
                    (country !== 'US' || fold(p.name) === fold(venue)) &&
                    [p.city, p.name].some(value => fold(value) === locality))
                .map(p => fold(p.state)));
            if (states.size !== 1 || states.has('')) return result('ambiguous_location');
            [searchRegion] = states;
            match = await reverse(row.latitude, row.longitude, country);
        } catch {
            return result('lookup_failed');
        }
        if (!match) return result('no_verified_match');
        if (match.country_code !== country) return result('country_conflict');
        const parts = fold(match.display_name).split(',').map(clean);
        if (!parts.slice(0, -1).includes(locality)) return result('locality_conflict');
        code = clean(match.subdivision_code);
        name = clean(match.subdivision_name);
        provider = match.provider;
        if (names) {
            const suffix = code ? code.slice(3) : Object.keys(names).find(k => fold(names[k]) === fold(name));
            if (!Object.hasOwn(names, suffix) || (name && fold(name) !== fold(names[suffix])))
                return result('region_conflict');
            code ||= country + '-' + suffix;
            name = names[suffix];
        }
        if (!name || !/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(code) || !code.startsWith(country + '-'))
            return result('incomplete_match');
        if (fold(name) !== searchRegion) return result('region_conflict');
    }
    const patch = {};
    for (const [field, value] of Object.entries({ host_subdivision_code: code, host_subdivision_name: name })) {
        if (!clean(row[field])) patch[field] = value;
        else if (fold(row[field]) !== fold(value)) return result('existing_conflict');
    }
    patch.geography_inference = { ...existing, subdivision_resolution: {
        provider, country_code: country, subdivision_code: code, subdivision_name: name,
        resolved_at: new Date().toISOString(), duration_ms: Date.now() - start
    }};
    return result('resolved', patch);
}

// Compare the original evidence and both subdivision fields in the same write.
// A zero-row response indicates a concurrent correction or publication change.
async function saveIfUnchanged(db, row, patch) {
    let query = db.from('owlcms_meets').update({ ...patch, updated_at: new Date().toISOString() })
        .eq('meet_id', row.meet_id).eq('status', 'published');
    for (const field of snapshot) {
        const value = row[field];
        query = value == null ? query.is(field, null)
            : query.eq(field, field === 'geography_inference' ? JSON.stringify(value) : value);
    }
    const { data, error } = await query.select('meet_id');
    if (error) throw new Error(error.message);
    return data.length === 1;
}

async function* publishedMeets(db, meetId, includePayload = false) {
    let cursor = null;
    for (;;) {
        let query = db.from('owlcms_meets').select(columns + (includePayload ? ',rawCity:raw_payload->competition->>competitionCity,rawVenue:raw_payload->competition->>competitionSite' : ''))
            .eq('status', 'published').order('meet_id').limit(includePayload ? 10 : 200);
        if (meetId != null) query = query.eq('meet_id', meetId);
        if (cursor != null) query = query.gt('meet_id', cursor);
        const { data, error } = await query;
        if (error) throw new Error(error.message);
        if (!data.length) return;
        yield* data;
        if (meetId != null) return;
        cursor = data[data.length - 1].meet_id;
    }
}

module.exports = { resolveSubdivision, saveIfUnchanged, publishedMeets, coordinates };
