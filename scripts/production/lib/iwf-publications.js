'use strict';

const cheerio = require('cheerio');
const { fingerprint, hasLifts, HASH_VERSION, validSource } = require('./iwf-results-fingerprint');
const clean = text => text.trim().replace(/\s+/g, ' ');
const key = text => clean(text || '').toLowerCase().replace(/\b(?:19|20)\d\d\b/g, '').replace(/[^\p{L}\p{N}]/gu, '');

function eastern(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset'
    }).formatToParts(date);
    const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second + p.timeZoneName.slice(3);
}

function dateOf(text) {
    const iso = text.match(/^\d{4}-\d\d-\d\d/);
    const human = text.match(/([a-z]{3})[a-z]*\s+(\d{1,2})\b.*?\b((?:19|20)\d\d)\b/i);
    if (!iso && !human) return null;
    const date = new Date((iso ? iso[0] : human[1] + ' ' + human[2] + ', ' + human[3]) + (iso ? 'T00:00:00Z' : ' GMT'));
    if (isNaN(date)) return null;
    const value = date.toISOString().slice(0, 10);
    return (iso ? value === iso[0] : date.getUTCDate() === Number(human[2])) ? value : null;
}

function page(html, url, downloads = false) {
    const $ = cheerio.load(html);
    const base = new URL(url);
    const publications = [], pages = new Set(), categories = [], errors = [];
    const documents = new Set();
    $('a[href]').each((_, el) => {
        const a = $(el);
        let u;
        try { u = new URL(a.attr('href'), base); } catch { return; }
        if (u.origin !== base.origin) return;
        const label = clean(a.text());
        const params = u.searchParams;
        const id = params.get('event_id');
        if (downloads && u.pathname === '/downloads/' && params.has('category') && /^\d{4}(?:\s*\(\d+\))?$/.test(label)) {
            const expected = label.match(/\((\d+)\)$/);
            categories.push({ year: Number(label.slice(0, 4)), url: u.href, expected: expected && Number(expected[1]) });
        }
        if (u.pathname === base.pathname && !id &&
            (downloads ? params.has('dlpage') && params.get('category') === base.searchParams.get('category')
                : params.has('paged') || params.has('page') || /next/i.test(label))) {
            if (!downloads && !params.has('event_year')) params.set('event_year', base.searchParams.get('event_year'));
            if (downloads || params.get('event_year') === base.searchParams.get('event_year')) pages.add(u.href);
        }
        const published = a.find('time').attr('datetime') || a.attr('data-published-at');
        const published_at = published && /(Z|[+-]\d\d:\d\d)$/.test(published) && !isNaN(Date.parse(published))
            ? eastern(new Date(published)) : null;
        if (downloads) {
            if (!params.has('did') && !/\.(pdf|xlsx?)$/i.test(u.pathname)) return;
            documents.add(params.get('did') || u.href);
            const type = /\bresults?\b/i.test(label) ? 'results_book' : /\bstart\s*(book|list)s?\b/i.test(label) ? 'start_list' : null;
            if (!type) return;
            const context = label.match(/\(([^()]*)\)\s*$/)?.[1];
            const [name, city] = (context || '').split(',').map(clean);
            publications.push({ type, title: label, source_url: u.href, published_at,
                version: label.match(/\bv(?:ersion)?\s*[\d.]+/i)?.[0] || null,
                iwf_event_id: /^\d+$/.test(id) ? id : null, competition_name: name || null, city });
        } else if (id && /^\d+$/.test(id)) {
            const title = clean(a.find('p.title span.text').first().text());
            const info = a.find('p.normal__text');
            const date = dateOf(clean(info.eq(0).text()));
            const source = new URL('?event_id=' + id, base).href;
            if (!title || !validSource(source, id)) { errors.push('Unrecognized event card ' + id); return; }
            if (date && date.slice(0, 4) !== base.searchParams.get('event_year')) {
                errors.push('Unexpected listing year for ' + id);
                return;
            }
            publications.push({ type: 'listing', title, competition_name: title, competition_date: date,
                city: clean(info.eq(1).text().split(',')[0]), iwf_event_id: id, source_url: source,
                version: null, published_at });
        }
    });
    if (!(downloads ? documents.size || categories.length : publications.length) &&
        !/no (events|results|downloads) (were )?found/i.test($.text())) errors.push('Unrecognized or empty listing');
    return { publications, pages: [...pages], categories, errors, documents };
}

// Read the same signed attempts as the importer without invoking its browser or file logger.
function detail(html) {
    const $ = cheerio.load(html);
    const result = {};
    let complete = true;
    for (const gender of ['men', 'women']) {
        const root = $('#' + gender + '_snatchjerk');
        const groups = new Map();
        let group, lift;
        if (!root.length) complete = false;
        root.find('.results__title, .cards').each((_, el) => {
            const block = $(el);
            const header = clean(block.find('h2,h3').first().text());
            if (header) {
                const weight = header.match(/\+?\d+\s*kg/i)?.[0] || header;
                if (!groups.has(weight)) groups.set(weight, new Map());
                group = groups.get(weight);
                lift = null;
            }
            const text = block.find('p').first().text();
            if (/snatch/i.test(text) && !/jerk/i.test(text)) lift = 'snatch';
            else if (/clean|jerk/i.test(text)) lift = 'cj';
            if (!block.hasClass('cards')) return;
            block.find('.card:not(.card__legend)').each((_, card) => {
                const field = size => clean($(card).find('.col-' + size + '.not__cell__767 p').first().text());
                const name = field(7), nation = field(3).replace(/[^A-Z]/g, '');
                const birth_year = field(5).match(/\d{4}/)?.[0] || null;
                const cols = $(card).find('.col-md-3 .col-3.not__cell__767');
                if (!group || !lift || !name || cols.length !== 4) { complete = false; return; }
                const identity = JSON.stringify([name, nation, birth_year]);
                const a = group.get(identity) || { name, nation, birth_year };
                if (a[lift + '_1'] != null) complete = false;
                cols.each((i, col) => {
                    if (!$(col).find('strong').length) complete = false;
                    const raw = clean($(col).find('strong').text()).replace(/^Total:\s*/i, '');
                    const n = !raw || raw === '---' ? 0 : Number(raw);
                    if (!Number.isFinite(n)) complete = false;
                    if (i === 3) a['best_' + lift] = n;
                    else a[lift + '_' + (i + 1)] = $(col).find('strike').length ? -n : n;
                });
                a.total = a.best_snatch && a.best_cj ? a.best_snatch + a.best_cj : 0;
                group.set(identity, a);
            });
        });
        const weight_classes = Array.from(groups, ([weight_class, map]) => ({ weight_class, athletes: [...map.values()] }));
        const count = weight_classes.reduce((n, g) => n + g.athletes.length, 0);
        const totalCards = $('#' + gender + '_total .cards .card:not(.card__legend)');
        if (!count || totalCards.length !== count) complete = false;
        result[gender + 's_weight_classes'] = { weight_classes };
    }
    const hasTotal = $('#men_total, #women_total').find('.card:not(.card__legend) .col-md-3 strong')
        .toArray().some(el => /^[1-9]\d*$/.test(clean($(el).text()).replace(/^Total:\s*/i, '')));
    const importable = hasLifts(result);
    if (importable || hasTotal) return { type: 'results', importable, hash: complete ? fingerprint(result) : null };
    if (/\bstart\s*(list|book)\b/i.test($('main,section,.title__event').text())) return { type: 'start_list' };
    throw new Error('No verifiable results or start list');
}

function reconcile(publications, archive, timestamp) {
    const events = [];
    for (const p of publications) {
        if (!p.iwf_event_id) continue;
        let e = events.find(item => item.id === p.iwf_event_id);
        if (!e) {
            e = { id: p.iwf_event_id, name: p.competition_name, date: p.competition_date, city: p.city,
                year: p.year, docs: [] };
            events.push(e);
        }
        if ((p.competition_date && e.date && p.competition_date !== e.date) ||
            (p.year !== e.year || key(p.competition_name) !== key(e.name))) e.ambiguous = true;
        e.docs.push(p);
    }
    for (const p of publications.filter(p => !p.iwf_event_id)) {
        const matches = events.filter(e => p.competition_name && e.year === p.year &&
            key(e.name) === key(p.competition_name) && key(e.city) === key(p.city));
        if (matches.length === 1 && (p.city || !matches[0].id)) matches[0].docs.push(p);
        else events.push({ name: p.competition_name, city: p.city, year: p.year, docs: [p], ambiguous: matches.length > 0 });
    }
    return events.map(e => {
        const rows = archive.filter(row => e.id && row.iwf_event_id === e.id);
        const match = rows.length === 1 ? rows[0] : null;
        const candidates = archive.filter(row => key(e.name) && key(row.competition_name) === key(e.name) &&
            (!row.competition_date || row.competition_date.slice(0, 4) === String(e.year)));
        const results = e.docs.filter(p => p.type === 'results');
        const source = results.find(p => p.source_url === match?.baseline_url) || results[0];
        const book = e.docs.find(p => p.type === 'results_book');
        const start = e.docs.some(p => p.type === 'start_list');
        let status = 'unresolved', revision_status = 'unknown', reason = null;
        if (e.ambiguous || rows.length > 1 || (!match && candidates.length) ||
            (match?.competition_date && e.date && match.competition_date !== e.date) ||
            new Set(results.map(p => p.hash).filter(Boolean)).size > 1) {
            reason = 'conflicting_identity_or_sources';
        } else if (!source && !book && start && !match?.has_results && !e.docs.some(p => p.type === 'listing')) {
            status = 'start_list_only';
            revision_status = 'not_applicable';
        } else if (!e.id || (!source && !book) || !e.date || e.date > timestamp.slice(0, 10)) {
            reason = 'missing_identity_date_or_results';
        } else if (!match?.has_results) {
            status = 'new_results';
            revision_status = 'not_applicable';
        } else {
            status = 'previously_imported';
            if (source?.hash && match.results_hash && match.hash_version === HASH_VERSION &&
                match.baseline_url === source.source_url) {
                revision_status = source.hash === match.results_hash ? 'unchanged' : 'confirmed';
                if (revision_status === 'confirmed') status = 'revised_results';
            }
        }
        const actionable = !!source && source.importable !== false && ['new_results', 'revised_results'].includes(status);
        return { status, revision_status, reason, competition_name: e.name || e.docs[0].title,
            competition_date: e.date || null, db_meet_id: match?.db_meet_id ?? null, iwf_event_id: e.id || null,
            discovered_at: timestamp, source_url: (source || book || e.docs[0]).source_url,
            publications: e.docs.map(({hash, ...p}) => p), import_supported: actionable,
            import_parameters: actionable ? { event_id: e.id, year: Number(e.date.slice(0, 4)),
                date: e.date, url: source.source_url, force: status === 'revised_results' } : null };
    });
}

module.exports = { eastern, dateOf, page, detail, reconcile };
