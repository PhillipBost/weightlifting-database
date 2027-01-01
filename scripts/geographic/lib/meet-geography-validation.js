'use strict';

const { booleanPointInPolygon } = require('@turf/boolean-point-in-polygon');
const { distance } = require('@turf/turf');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { clean, fold, domestic, stateName, comparisonKey, parseLocation, calendarRange, virtual } =
    require('./meet-geography-normalizer');

let boundaries;
function pointState(latitude, longitude) {
    if (![latitude, longitude].every(n => /^[-+]?\d+(\.\d+)?$/.test(clean(n)))) return null;
    const lat = Number(latitude), lon = Number(longitude);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (!lat && !lon)) return null;
    boundaries ??= JSON.parse(readFileSync(join(__dirname, '../../../geojson_data/states/us_states.geojson'), 'utf8')).features;
    const point = [lon > 170 ? lon - 360 : lon, lat];
    const hits = boundaries.filter(feature => booleanPointInPolygon(point, feature));
    return hits.length === 1 ? hits[0].properties.name : null;
}

function dateIssue(row) {
    const listing = row.listing_id != null || row.meet_name != null;
    const raw = listing ? row.event_date : row.date_range;
    if (!clean(raw)) return null;
    const range = calendarRange(raw);
    if (!range) return 'unreadable_event_range';
    if (listing) return range.start === row.start_date && (!row.end_date || range.end === row.end_date)
        ? null : 'listing_date_mismatch';
    return row.Date && range.start <= row.Date && row.Date <= range.end ? null : 'event_date_mismatch';
}

// Compare evidence without replacing source text or choosing between postal and venue cities.
function venue(row) {
    const fields = {};
    for (const source of [row, parseLocation(row.address), parseLocation(row.location_text)]) {
        if (!source) continue;
        for (const key of ['state', 'city', 'street_address', 'zip_code', 'country']) {
            if (!clean(source[key])) continue;
            const value = key === 'zip_code' ? clean(source[key]).slice(0, 5) : comparisonKey(key, source[key]);
            if (fields[key] && fields[key] !== value) return { issue: 'conflicting_' + key };
            fields[key] = value;
        }
    }
    return fields;
}

function pointIssue(row, point = row) {
    const place = venue(row);
    if (place.issue) return place.issue;
    if (place.country && !domestic(place.country)) return 'unsupported_country';
    if (!place.street_address || !place.city || !stateName(place.state)) return 'venue_unresolved';
    if (virtual(row.Meet || row.meet_name) || virtual(row.address)) return 'virtual_event';
    const actual = pointState(point.latitude, point.longitude);
    if (!actual) return 'unresolved_point';
    return actual === stateName(place.state) ? null : 'point_state_mismatch';
}

function evidenceIssue(row) {
    const date = dateIssue(row);
    if (date) return date;
    const place = venue(row);
    if (place.issue) return place.issue;
    // A city-only source can supply locality text, never a venue point.
    if ((clean(row.latitude) || clean(row.longitude)) && stateName(place.state)) {
        const state = pointState(row.latitude, row.longitude);
        if (!state || state !== stateName(place.state)) return 'point_state_mismatch';
    }
    return null;
}

function geocoderIssue(row, result) {
    if (!result.success) return null;
    const issue = pointIssue(row, result);
    if (issue) return issue;
    const place = venue(row);
    const detail = result.address_details || {};
    if (result.is_placeholder || !(result.precision_score >= 4)) return 'low_precision';
    if (detail.state && stateName(detail.state) !== stateName(place.state)) return 'returned_state_mismatch';
    if (detail.postcode && place.zip_code && clean(detail.postcode).slice(0, 5) !== place.zip_code)
        return 'returned_postal_mismatch';
    const locality = detail.city || detail.town || detail.village;
    if (locality && fold(locality) !== place.city) return 'returned_city_mismatch';
    if (!detail.house_number || !detail.road) return 'missing_street_evidence';
    const street = comparisonKey('street_address', detail.house_number + ' ' + detail.road);
    if (street !== comparisonKey('street_address', place.street_address.split(',')[0])) return 'returned_street_mismatch';
    return null;
}

// Disagreement is a reason to defer. Neither point supplies a replacement city.
function linkedVenueIssue(meet, listings) {
    const host = venue(meet);
    for (const listing of listings) {
        const issue = evidenceIssue(listing);
        if (issue) return issue;
        const place = venue(listing);
        for (const key of ['city', 'state', 'zip_code', 'street_address']) {
            if (host[key] && place[key] && host[key] !== place[key]) return 'linked_' + key + '_mismatch';
        }
        if ([meet, listing].every(row => clean(row.latitude) && clean(row.longitude) &&
            pointState(row.latitude, row.longitude))) {
            const pair = row => [Number(row.longitude), Number(row.latitude)];
            if (distance(pair(meet), pair(listing)) > 25) return 'linked_point_mismatch';
        }
    }
    return null;
}

module.exports = { dateIssue, pointState, pointIssue, evidenceIssue, linkedVenueIssue, geocoderIssue, venue };
