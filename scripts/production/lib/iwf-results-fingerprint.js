'use strict';

const { createHash } = require('node:crypto');
const HASH_VERSION = 1;
const clean = value => String(value ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');

function fingerprint(result) {
    const rows = [];
    for (const gender of ['men', 'women']) {
        const section = result[gender + 's_weight_classes'];
        if (!section || section.error) return null;
        for (const group of section.weight_classes) {
            for (const athlete of group.athletes) {
                const attempts = ['snatch_1', 'snatch_2', 'snatch_3', 'cj_1', 'cj_2', 'cj_3'];
                const values = attempts.map(key => athlete[key]);
                if (!athlete.name || values.some(v => v == null || !Number.isFinite(Number(v)))) return null;
                rows.push(JSON.stringify([gender, clean(group.weight_class), clean(athlete.name),
                    clean(athlete.nation), clean(athlete.birth_year), ...values.map(Number),
                    Number(athlete.best_snatch || 0), Number(athlete.best_cj || 0), Number(athlete.total || 0)]));
            }
        }
    }
    if (!rows.length) return null;
    return createHash('sha256').update(JSON.stringify(rows.sort())).digest('hex');
}

function hasLifts(result) {
    return [result.mens_weight_classes, result.womens_weight_classes].some(section =>
        section?.weight_classes?.some(group => group.athletes.some(a =>
            ['snatch_1','snatch_2','snatch_3','cj_1','cj_2','cj_3','best_snatch','best_cj','total']
                .some(key => Number.isFinite(Number(a[key])) && Number(a[key]) !== 0))));
}

function snapshot(result, stats, options, meet, url) {
    if (options.dryRun || options.limit || options.athleteName || options.syncNames ||
        options.htmlFile || options.rawHtml || stats.errors !== 0 || !stats.successful ||
        !result.mens_tab_success || !result.womens_tab_success ||
        !meet.iwf_meet_id || !hasLifts(result)) return null;
    const count = result.mens_weight_classes?.total_athletes + result.womens_weight_classes?.total_athletes;
    if (stats.successful !== count || stats.totalAthletes !== count) return null;
    const hash = fingerprint(result);
    if (!hash || !validSource(url, meet.iwf_meet_id)) return null;
    return {
        db_meet_id: meet.db_meet_id, iwf_event_id: String(meet.iwf_meet_id),
        source_type: 'results', source_url: url, publication_title: meet.Meet,
        results_hash: hash, hash_version: HASH_VERSION
    };
}

function validSource(url, id) {
    try {
        const u = new URL(url);
        return /^\d+$/.test(id) && u.origin === 'https://iwf.sport' && !u.username && !u.password &&
            /^\/results\/results-by-events\/(results-by-events-(upto2018|2018-2025|2025-2026)\/)?$/.test(u.pathname) &&
            u.search === '?event_id=' + id && !u.hash;
    } catch { return false; }
}

module.exports = { HASH_VERSION, fingerprint, hasLifts, snapshot, validSource };
