'use strict';

// Keep this module free of database clients and geocoder calls.
const states = new Map();
for (const entry of [
    'AL Alabama', 'AK Alaska', 'AZ Arizona', 'AR Arkansas', 'CA California',
    'CO Colorado', 'CT Connecticut', 'DE Delaware', 'DC District of Columbia',
    'FL Florida', 'GA Georgia', 'HI Hawaii', 'ID Idaho', 'IL Illinois',
    'IN Indiana', 'IA Iowa', 'KS Kansas', 'KY Kentucky', 'LA Louisiana',
    'ME Maine', 'MD Maryland', 'MA Massachusetts', 'MI Michigan', 'MN Minnesota',
    'MS Mississippi', 'MO Missouri', 'MT Montana', 'NE Nebraska', 'NV Nevada',
    'NH New Hampshire', 'NJ New Jersey', 'NM New Mexico', 'NY New York',
    'NC North Carolina', 'ND North Dakota', 'OH Ohio', 'OK Oklahoma', 'OR Oregon',
    'PA Pennsylvania', 'RI Rhode Island', 'SC South Carolina', 'SD South Dakota',
    'TN Tennessee', 'TX Texas', 'UT Utah', 'VT Vermont', 'VA Virginia',
    'WA Washington', 'WV West Virginia', 'WI Wisconsin', 'WY Wyoming',
    'PR Puerto Rico', 'GU Guam', 'AS American Samoa', 'VI United States Virgin Islands',
    'MP Northern Mariana Islands'
]) {
    const name = entry.slice(3);
    states.set(entry.slice(0, 2).toLowerCase(), name);
    states.set(name.toLowerCase(), name);
}

const clean = value => String(value ?? '').trim().replace(/\s+/g, ' ');
const fold = value => clean(value).toLowerCase();
const stateName = value => states.get(fold(value));
const country = 'United States of America';
const domestic = value => /^(?:united states(?: of america)?|u\.?s\.?(?:a\.?)?)$/i.test(clean(value));
const postal = /^\d{5}(?:-\d{4})?$/;
const street = /^\d[\w-]*\s+.*\p{L}/u;
const virtual = value => /\b(?:virtual|online|remote)\b/i.test(clean(value));

function cityName(value) {
    const city = clean(value);
    if (!/^[\p{L}][\p{L}\p{M} .’'-]+$/u.test(city) || domestic(city) ||
        /\b(?:unknown|tbd|tba|various|multiple|county|nationwide|none|null|undetermined|pending|gym|crossfit|weightlifting|venue|fitness|barbell|club|hotel|arena|stadium|university|convention)\b/i.test(city) ||
        /^(?:to be (?:determined|announced)|not available|n[.]?a[.]?)$/i.test(city) ||
        virtual(city)) return undefined;
    // Preserve internal capitals and diacritics when the source already uses mixed case.
    return city === city.toUpperCase() || city === city.toLowerCase()
        ? fold(city).replace(/(^|[ .’'-])\p{L}/gu, part => part.toUpperCase()) : city;
}

const unit = /^(?:(?:suite|ste\.?|unit|building|bldg\.?|floor|level|room|rm\.?|apt\.?)(?:\s+|(?=#|\d))#?\s*[\w/-]+|#\s*[\w/-]+|(?:lower|upper|ground) (?:level|floor)|\d+(?:st|nd|rd|th) floor|[a-z]\d+(?:\/[a-z]?\d+)*)$/i;
const venue = /\b(?:fairgrounds|school|university|college|center|centre|performance|gym|fitness|club|arena|stadium|hall|barbell|crossfit|weightlifting|complex|academy|sports|convention|hotel)\b/i;
const dateOnly = /^(?:[a-z]+\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}|\d{1,4}[-/]\d{1,2}[-/]\d{1,4})$/i;

// A locality consumes a suffix. Leave the prefix intact for duplicate and
// street checks, including when the postal code precedes the country.
function takeLocality(parts) {
    const fields = {};
    if (domestic(parts.at(-1))) {
        fields.country = country;
        parts.pop();
    }
    if (postal.test(parts.at(-1))) fields.zip_code = parts.pop();
    if (!fields.country && domestic(parts.at(-1))) {
        fields.country = country;
        parts.pop();
    }
    const region = parts.pop()?.match(/^(.+?)(?: (\d{5}(?:-\d{4})?))?$/);
    if (!region || !stateName(region[1])) return { issue: 'unrecognized_state' };
    if (region[2] && fields.zip_code && region[2] !== fields.zip_code) {
        return { issue: 'contradictory_embedded_locality' };
    }
    if (region[2]) fields.zip_code = region[2];
    fields.state = stateName(region[1]);
    const city = parts.pop();
    fields.city = unit.test(city) ? undefined : cityName(city);
    if (!fields.city) return { issue: 'missing_municipality', evidence: fields };
    return { fields };
}

function inspectLocation(value) {
    const text = clean(value);
    if (domestic(text)) return { issue: 'country_only_address' };
    if (dateOnly.test(text)) return { issue: 'date_as_location' };
    const parts = text.split(',').map(clean);
    if (parts.length === 1 && !stateName(text)) return { issue: 'missing_municipality' };
    const result = takeLocality(parts);
    if (result.issue) return result;
    const { fields } = result;

    // A second locality is safe to consume only if all shared components agree.
    while (parts.length >= 2) {
        const prefix = parts.slice();
        const prior = takeLocality(prefix);
        if (prior.issue === 'contradictory_embedded_locality') return prior;
        if (!prior.fields) break;
        if (fold(prior.fields.city) !== fold(fields.city) || prior.fields.state !== fields.state ||
            (prior.fields.zip_code && fields.zip_code && prior.fields.zip_code !== fields.zip_code)) {
            return { issue: 'contradictory_embedded_locality', localities: [prior.fields, fields] };
        }
        if (prior.fields.zip_code) fields.zip_code = prior.fields.zip_code;
        if (prior.fields.country) fields.country = prior.fields.country;
        parts.length = prefix.length;
    }
    if (!parts.length) return result;
    const suffix = unit.test(parts.at(-1)) ? parts.pop() : null;
    const line = parts.pop();
    if (!street.test(line) || parts.length > 1 ||
        (parts.length && (!venue.test(parts[0]) || street.test(parts[0])))) {
        // Keep a readable locality as a contradiction check only. A separate
        // usable source must support any proposed fields.
        return { issue: 'unrecognized_street_structure', evidence: fields };
    }
    fields.street_address = suffix ? line + ', ' + suffix : line;
    return result;
}

function parseLocation(value) {
    return inspectLocation(value).fields ?? null;
}

// Match the venue calendar date independently of the worker time zone.
function calendarRange(value) {
    const days = clean(value).split(/\s+[-–—]\s+|\s+to\s+/i).map(part => {
        const day = part.replace(/[ T]\d{1,2}:\d{2}(:\d{2})?(\s*[ap]m)?(\s*\([a-z]+\))?$/i, '');
        const iso = day.match(/^((?:19|20)\d{2})-(\d{2})-(\d{2})$/);
        const named = day.match(/^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? (\d{1,2})(?:st|nd|rd|th)?,? ((?:19|20)\d{2})$/i);
        if (!iso && !named) return null;
        const month = iso ? Number(iso[2]) :
            'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(fold(named[1]).slice(0, 3)) + 1;
        const date = [iso ? iso[1] : named[3], String(month).padStart(2, '0'),
            iso ? iso[3] : named[2].padStart(2, '0')].join('-');
        const time = Date.parse(date + 'T00:00:00Z');
        return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? date : null;
    });
    if (days.length > 2 || days.includes(null) || days[0] > days.at(-1)) return null;
    return { start: days[0], end: days.at(-1) };
}

function matchEvent(meets, event) {
    const dates = calendarRange(event.date_range);
    if (!clean(event.meet_name) || !dates) return null;
    const matches = meets.filter(row => fold(row.Meet) === fold(event.meet_name) &&
        row.Date >= dates.start && row.Date <= dates.end);
    return matches.length === 1 ? matches[0] : null;
}

const suffixes = new Map(Object.entries({
    st: 'street', rd: 'road', ave: 'avenue', blvd: 'boulevard', ln: 'lane',
    dr: 'drive', ct: 'court', pl: 'place', pkwy: 'parkway', hwy: 'highway'
}));

function comparisonKey(field, value) {
    if (field === 'state') return fold(stateName(value) || value);
    if (field === 'country' && domestic(value)) return fold(country);
    if (field === 'street_address') {
        return fold(value).replace(/ ([a-z]+)\.?$/, (original, suffix) =>
            suffixes.has(suffix) ? ' ' + suffixes.get(suffix) : original);
    }
    return fold(value);
}

// Index single-character deletions rather than comparing every pair of cities.
// Matching keys only suggest review. Neither spelling is authoritative.
function spellingWarnings(locations) {
    const names = new Map();
    for (const { meet_id, city, state } of locations) {
        const region = stateName(state);
        const name = cityName(city);
        if (!region || !name || name.length < 6) continue;
        const key = region + ':' + fold(name);
        if (!names.has(key)) names.set(key, { state: region, city: name, meetIds: [] });
        names.get(key).meetIds.push(meet_id);
    }
    const index = new Map();
    const warnings = [];
    for (const entry of names.values()) {
        const word = fold(entry.city);
        const keys = new Set([word]);
        for (let i = 0; i < word.length; i++) keys.add(word.slice(0, i) + word.slice(i + 1));
        const matches = new Set();
        for (const variant of keys) {
            const key = entry.state + ':' + variant;
            if (!index.has(key)) index.set(key, []);
            const bucket = index.get(key);
            for (const other of bucket) matches.add(other);
            bucket.push(entry);
        }
        for (const other of matches) {
            const prior = fold(other.city);
            if (prior.length === word.length) {
                const diff = [];
                for (let i = 0; i < word.length; i++) if (word[i] !== prior[i]) diff.push(i);
                const [a, b] = diff;
                if (diff.length !== 1 && !(diff.length === 2 && b === a + 1 &&
                    prior[a] === word[b] && prior[b] === word[a])) continue;
            }
            warnings.push({ state: entry.state, variants: [other, entry] });
        }
    }
    return warnings;
}

module.exports = { calendarRange, clean, fold, stateName, cityName, domestic, virtual, parseLocation, inspectLocation, comparisonKey, spellingWarnings, matchEvent };
