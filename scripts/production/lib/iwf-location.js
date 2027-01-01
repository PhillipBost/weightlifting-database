'use strict';

const clean = value => String(value ?? '').trim().replace(/\s+/g, ' ');

// Only remove the marked country at the END. Legacy caches also contain the
// untouched card text, so prefer it to a previously truncated location_city.
function parseEventCity(location, country, fallback) {
    const code = clean(country).toUpperCase();
    let city = clean(location) || clean(fallback);
    if (/^IS TUN$/i.test(city)) return null;
    if (code && city.toUpperCase().endsWith(code)) {
        const prefix = city.slice(0, -code.length);
        if (!prefix || /[\s,]$/.test(prefix)) city = prefix;
    }
    city = city.replace(/[,\s]+$/, '').replace(/\s*,\s*/g, ', ');
    if (!city || /[\d;|]|^(?:unknown|n\/a|tbd|null|none)$/i.test(city)) return null;
    if (/^balewadi,? pune$/i.test(city) && /^(IND|INDIA)$/.test(code)) return 'Pune';
    if (city.includes(',')) return null; // Unclassified venue/locality pair.
    if (/^tunis$/i.test(city) && /^(TUN|TUNISIA)$/.test(code)) return 'Tunis';
    return city;
}

function locationText(city, country, original) {
    if (!city || !country) return null;
    const locality = city === 'Pune' && /^(IND|India)$/i.test(country) &&
        /\bbalewadi\b/i.test(original) ? 'Balewadi, ' : '';
    return locality + city + ', ' + country;
}

module.exports = { parseEventCity, locationText };
