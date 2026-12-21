const { Client } = require('pg');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
require('dotenv').config();

const clientConfig = {
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
};

const OUTPUT_DIR = process.env.OUTPUT_DIR || '/var/www/athlete-data';
const SHARDS_DIR = path.join(OUTPUT_DIR, 'shards');
const COUNTRY_MAP = {
    'ALB': 'Albania', 'AND': 'Andorra', 'ARM': 'Armenia', 'AUT': 'Austria', 'AZE': 'Azerbaijan',
    'BEL': 'Belgium', 'BIH': 'Bosnia and Herzegovina', 'BUL': 'Bulgaria', 'CRO': 'Croatia',
    'CYP': 'Cyprus', 'CZE': 'Czech Republic', 'DEN': 'Denmark', 'EST': 'Estonia', 'FIN': 'Finland',
    'FRA': 'France', 'GEO': 'Georgia', 'GER': 'Germany', 'GRE': 'Greece', 'GBR': 'United Kingdom',
    'HUN': 'Hungary', 'ISL': 'Iceland', 'IRL': 'Ireland', 'ITA': 'Italy', 'KOS': 'Kosovo',
    'LAT': 'Latvia', 'LIE': 'Liechtenstein', 'LTU': 'Lithuania', 'LUX': 'Luxembourg', 'MDA': 'Moldova',
    'MON': 'Monaco', 'MNE': 'Montenegro', 'NED': 'Netherlands', 'NOR': 'Norway', 'POL': 'Poland',
    'POR': 'Portugal', 'ROU': 'Romania', 'RUS': 'Russia', 'SMR': 'San Marino', 'SRB': 'Serbia',
    'SVK': 'Slovakia', 'SVN': 'Slovenia', 'ESP': 'Spain', 'SWE': 'Sweden', 'SUI': 'Switzerland',
    'TUR': 'Turkey', 'UKR': 'Ukraine', 'AFG': 'Afghanistan', 'BAN': 'Bangladesh', 'CAM': 'Cambodia',
    'CHN': 'China', 'HKG': 'Hong Kong', 'IND': 'India', 'IDN': 'Indonesia', 'IRN': 'Iran',
    'JPN': 'Japan', 'JOR': 'Jordan', 'KAZ': 'Kazakhstan', 'KOR': 'South Korea', 'KWT': 'Kuwait',
    'KGZ': 'Kyrgyzstan', 'LAO': 'Laos', 'LBN': 'Lebanon', 'MAS': 'Malaysia', 'MGL': 'Mongolia',
    'MYA': 'Myanmar', 'NEP': 'Nepal', 'PAK': 'Pakistan', 'PHI': 'Philippines', 'QAT': 'Qatar',
    'SGP': 'Singapore', 'THA': 'Thailand', 'TJK': 'Tajikistan', 'TPE': 'Taiwan', 'TKM': 'Turkmenistan',
    'UZB': 'Uzbekistan', 'VIE': 'Vietnam', 'ARG': 'Argentina', 'BAR': 'Barbados', 'BRA': 'Brazil',
    'CAN': 'Canada', 'CHI': 'Chile', 'COL': 'Colombia', 'CRC': 'Costa Rica', 'CUB': 'Cuba',
    'DOM': 'Dominican Republic', 'ECU': 'Ecuador', 'SLV': 'El Salvador', 'GUA': 'Guatemala',
    'HAI': 'Haiti', 'HND': 'Honduras', 'JAM': 'Jamaica', 'MEX': 'Mexico', 'PAN': 'Panama',
    'PAR': 'Paraguay', 'PER': 'Peru', 'PUR': 'Puerto Rico', 'URU': 'Uruguay', 'USA': 'United States',
    'VEN': 'Venezuela', 'AUS': 'Australia', 'FIJ': 'Fiji', 'NZL': 'New Zealand', 'PNG': 'Papua New Guinea',
    'SAM': 'Samoa', 'TON': 'Tonga', 'ALG': 'Algeria', 'ANG': 'Angola', 'BOT': 'Botswana',
    'BWA': 'Botswana', 'CMR': 'Cameroon', 'EGY': 'Egypt', 'ETH': 'Ethiopia', 'GHA': 'Ghana',
    'KEN': 'Kenya', 'LIB': 'Libya', 'MAR': 'Morocco', 'MRI': 'Mauritius', 'MOZ': 'Mozambique',
    'NAM': 'Namibia', 'NGA': 'Nigeria', 'RWA': 'Rwanda', 'RSA': 'South Africa', 'SUD': 'Sudan',
    'TAN': 'Tanzania', 'TUN': 'Tunisia', 'UGA': 'Uganda', 'ZIM': 'Zimbabwe', 'VAN': 'Vanuatu',
    'AIN': 'Individual Neutral Athletes', 'WRT': 'Weightlifting Refugee Team', 'ISR': 'Israel',
    'ARU': 'Aruba', 'ASA': 'American Samoa', 'BOL': 'Bolivia', 'HON': 'Honduras', 'NIC': 'Nicaragua',
    'PUR': 'Puerto Rico', 'NRU': 'Nauru', 'KIR': 'Kiribati', 'TTO': 'Trinidad and Tobago'
};

function mapCountryCodeToName(code) {
    if (!code) return null;
    return COUNTRY_MAP[code] || null;
}

/**
 * Resolve top-level shard country_code and country_name without defaulting
 * non-USAW (OWLCMS-only or IWF-only) athletes to 'USA' / 'United States'.
 */
function resolveShardCountry({
    usawInternalId = null,
    iwfCountryCode = null,
    iwfCountryName = null,
    owlcmsCountryCode = null,
    iwfResults = [],
    owlcmsResults = []
} = {}) {
    const cleanCode = (val) => {
        if (!val || typeof val !== 'string') return null;
        const trimmed = val.trim().toUpperCase();
        return /^[A-Z]{3}$/.test(trimmed) ? trimmed : null;
    };

    const fromIwfResults = (Array.isArray(iwfResults) ? iwfResults : [])
        .map(r => cleanCode(r?.country_code))
        .find(Boolean) || null;
    const fromOwlcmsResults = (Array.isArray(owlcmsResults) ? owlcmsResults : [])
        .map(r => cleanCode(r?.country_code))
        .find(Boolean) || null;

    const countryCode = cleanCode(iwfCountryCode)
        || (usawInternalId ? 'USA' : null)
        || cleanCode(owlcmsCountryCode)
        || fromIwfResults
        || fromOwlcmsResults
        || null;

    const cleanIwfName = (iwfCountryName && typeof iwfCountryName === 'string' && iwfCountryName.trim())
        ? iwfCountryName.trim()
        : null;

    const countryName = countryCode
        ? ((cleanCode(iwfCountryCode) === countryCode ? cleanIwfName : null) || mapCountryCodeToName(countryCode) || null)
        : null;

    return { countryCode, countryName };
}

/**
 * Parse composite OWLCMS category strings (e.g., "JR F 77", "YTH F 77",
 * "SR M >110", "M40 F 63+", "W30_F58", "W35", "U17 M 73", "P17_F61",
 * "YTH_F999", "Col&Uni F >86", "LC_F45", "OPEN") into canonical
 * `{ age_category, weight_class }`.
 * Maps OWLCMS 999 open-top-weight sentinels to `weight_class: null`.
 */
function parseOwlcmsCategory(rawCategory) {
    if (!rawCategory || typeof rawCategory !== 'string') {
        return { age_category: null, weight_class: null };
    }
    const raw = rawCategory.trim();
    if (!raw) return { age_category: null, weight_class: null };

    const formatWeight = (numStr, isPlus) => {
        if (!numStr) return null;
        const num = Number(numStr);
        if (isNaN(num) || num <= 0 || num >= 999) return null;
        return `${numStr}${isPlus ? '+' : ''}kg`;
    };

    const resolveAgePrefix = (prefixRaw) => {
        if (!prefixRaw) return null;
        const p = prefixRaw.trim();
        const up = p.toUpperCase();

        // Standard international / domestic age divisions
        if (up === 'SR' || up === 'PSR' || up === 'SSR' || up === 'SENIOR') return 'Senior';
        if (up === 'JR' || up === 'JUNIOR') return 'Junior';
        if (up === 'YTH' || up === 'YOUTH') return 'Youth';
        if (up === 'OPEN') return 'Open';

        // Under-age divisions: U11, U13, U15, U17, U20, P15, P17, S17, S20
        const uMatch = up.match(/^(?:U|P|S)(\d{2})$/);
        if (uMatch) return `U${uMatch[1]}`;

        // Masters divisions: M30..M90, W30..W90, F30..F90, AM30..AM90, AW30..AW90
        const mMatch = up.match(/^(?:A?[MW]|F)(\d{2})$/);
        if (mMatch) {
            const ageNum = parseInt(mMatch[1], 10);
            if (ageNum >= 30 && ageNum <= 95 && ageNum % 5 === 0) {
                return `Masters ${ageNum}`;
            }
        }

        // Quebec school / collegiate / developmental divisions
        if (up === 'COL&UNI' || up === 'C/U' || up === 'CU') return 'Collegiate/University';
        if (up === 'JUV' || up === 'JV') return 'Juvenile';
        if (up === 'CAD') return 'Cadet';
        if (up === 'BEN' || up === 'BJ') return 'Benjamin';
        if (up === 'MINI') return 'Mini';

        return null;
    };

    // 1. Standalone Masters code without weight class (e.g., "W35", "M70", "AW50", "AM60")
    if (/^(?:A?[MW]|F)\d{2}$/i.test(raw)) {
        return { age_category: resolveAgePrefix(raw), weight_class: null };
    }

    // 2. Standalone "OPEN"
    if (/^OPEN$/i.test(raw)) {
        return { age_category: 'Open', weight_class: null };
    }

    // 3. Underscore-separated composite (e.g., "JR_F48", "W30_F58", "JUV F_F59", "C/U M_M102", "YTH_F999", "LC_F45")
    const underscoreMatch = raw.match(/^(.+?)_([MF])\s*(>)?(\d+(?:\.\d+)?)(\+)?$/i);
    if (underscoreMatch) {
        const prefixPart = underscoreMatch[1].trim().replace(/\s+[MF]$/i, '').trim();
        const isPlus = Boolean(underscoreMatch[3] || underscoreMatch[5]);
        return {
            age_category: resolveAgePrefix(prefixPart),
            weight_class: formatWeight(underscoreMatch[4], isPlus)
        };
    }

    // 4. Space-separated composite (e.g., "JR F 77", "YTH F 77", "SR M >110", "M40 F 63+", "Col&Uni F >86", "U17 M 73")
    const spaceMatch = raw.match(/^(.+?)\s+([MF])\s+(>)?(\d+(?:\.\d+)?)(\+)?$/i);
    if (spaceMatch) {
        const isPlus = Boolean(spaceMatch[3] || spaceMatch[5]);
        return {
            age_category: resolveAgePrefix(spaceMatch[1]),
            weight_class: formatWeight(spaceMatch[4], isPlus)
        };
    }

    // 5. Fallback: gender + weight only (e.g., "F 77", "M >110", "F63+")
    const simpleMatch = raw.match(/^([MF])\s*(>)?(\d+(?:\.\d+)?)(\+)?$/i);
    if (simpleMatch) {
        const isPlus = Boolean(simpleMatch[2] || simpleMatch[4]);
        return {
            age_category: null,
            weight_class: formatWeight(simpleMatch[3], isPlus)
        };
    }

    return { age_category: resolveAgePrefix(raw), weight_class: null };
}

function normalizeName(s) {
    return (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isDataDefectString(name) {
    const s = (name || '').trim();
    return s.includes('@') || /\d/.test(s);
}

function levenshteinDistance(s1, s2) {
    const m = s1.length, n = s2.length;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            if (s1[i - 1] === s2[j - 1]) {
                dp[i][j] = dp[i - 1][j - 1];
            } else {
                dp[i][j] = 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
            }
        }
    }
    return dp[m][n];
}

function isAdjacentTransposition(s1, s2) {
    if (s1.length !== s2.length) return false;
    const diffs = [];
    for (let i = 0; i < s1.length; i++) {
        if (s1[i] !== s2[i]) diffs.push(i);
    }
    return (
        diffs.length === 2 &&
        diffs[1] === diffs[0] + 1 &&
        s1[diffs[0]] === s2[diffs[1]] &&
        s1[diffs[1]] === s2[diffs[0]]
    );
}

function isMinorClericalTypo(nameA, nameB) {
    const cleanA = (nameA || '').trim().toLowerCase().replace(/[^a-z]/g, '');
    const cleanB = (nameB || '').trim().toLowerCase().replace(/[^a-z]/g, '');
    if (!cleanA || !cleanB) return false;
    if (cleanA === cleanB) return true; // Punctuation/spacing difference only (e.g. O'Brien vs Obrien)

    const tokensA = normalizeName(nameA).split(' ');
    const tokensB = normalizeName(nameB).split(' ');
    if (tokensA.length >= 2 && tokensB.length >= 2) {
        const firstA = tokensA[0].replace(/[^a-z]/g, '');
        const firstB = tokensB[0].replace(/[^a-z]/g, '');
        const lastA = tokensA[tokensA.length - 1].replace(/[^a-z]/g, '');
        const lastB = tokensB[tokensB.length - 1].replace(/[^a-z]/g, '');

        if (
            firstA === firstB &&
            lastA.length > 0 &&
            lastB.length > 0 &&
            lastA[0] === lastB[0] &&
            Math.max(lastA.length, lastB.length) >= 6 &&
            (levenshteinDistance(lastA, lastB) === 1 || isAdjacentTransposition(lastA, lastB))
        ) {
            return true;
        }
    }
    return false;
}

const MONTH_NAME_MAP = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12
};

function buildValidatedUtcDate(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
    if (year < 1800 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    const ts = Date.UTC(year, month - 1, day);
    const dt = new Date(ts);
    if (
        dt.getUTCFullYear() !== year ||
        dt.getUTCMonth() !== month - 1 ||
        dt.getUTCDate() !== day
    ) {
        return null;
    }
    const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return { iso, year, ts };
}

/**
 * Parse result dates across federations (ISO YYYY-MM-DD, ISO timestamps,
 * IWF "Mon DD, YYYY" / "Month DD, YYYY", "DD Mon YYYY", "MM/DD/YYYY", or Date objects)
 * into a timezone-safe UTC { iso: 'YYYY-MM-DD', year, ts } object.
 */
function parseResultDateToIso(rawDate) {
    if (rawDate === null || rawDate === undefined) return null;

    if (rawDate instanceof Date) {
        if (isNaN(rawDate.getTime())) return null;
        return buildValidatedUtcDate(
            rawDate.getUTCFullYear(),
            rawDate.getUTCMonth() + 1,
            rawDate.getUTCDate()
        );
    }

    const s = String(rawDate).trim();
    if (!s) return null;

    // 1. ISO YYYY-MM-DD (optionally followed by time/timezone) or YYYY/MM/DD
    let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
    if (m) {
        return buildValidatedUtcDate(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
    }

    // 2. English "Mon DD, YYYY" or "Month DD, YYYY" (e.g. "Dec 06, 2013", "May 10, 2012")
    m = s.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/);
    if (m) {
        const month = MONTH_NAME_MAP[m[1].toLowerCase()];
        if (month) {
            return buildValidatedUtcDate(parseInt(m[3], 10), month, parseInt(m[2], 10));
        }
    }

    // 3. "DD Mon YYYY" or "DD Month YYYY" (e.g. "06 Dec 2013")
    m = s.match(/^(\d{1,2})\s+([A-Za-z]+)\.?,?\s+(\d{4})$/);
    if (m) {
        const month = MONTH_NAME_MAP[m[2].toLowerCase()];
        if (month) {
            return buildValidatedUtcDate(parseInt(m[3], 10), month, parseInt(m[1], 10));
        }
    }

    // 4. US slash format "MM/DD/YYYY"
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) {
        return buildValidatedUtcDate(parseInt(m[3], 10), parseInt(m[1], 10), parseInt(m[2], 10));
    }

    // 5. Fallback UTC parse
    const fallbackTs = Date.parse(`${s} UTC`);
    if (!isNaN(fallbackTs)) {
        const dt = new Date(fallbackTs);
        return buildValidatedUtcDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    }

    return null;
}

function finalizeDateBounds(entry) {
    let firstSeen = entry.first_seen || null;
    let lastSeen = entry.last_seen || null;
    let startYear = Number.isInteger(entry.start_year) ? entry.start_year : null;
    let endYear = Number.isInteger(entry.end_year) ? entry.end_year : null;

    if (firstSeen && lastSeen && firstSeen > lastSeen) {
        [firstSeen, lastSeen] = [lastSeen, firstSeen];
    }
    if (firstSeen && !startYear) {
        startYear = parseInt(firstSeen.slice(0, 4), 10);
    }
    if (lastSeen && !endYear) {
        endYear = parseInt(lastSeen.slice(0, 4), 10);
    }
    if (startYear !== null && endYear !== null && startYear > endYear) {
        [startYear, endYear] = [endYear, startYear];
    }

    return {
        name: entry.name,
        source: entry.source,
        kind: entry.kind,
        start_year: startYear,
        end_year: endYear,
        first_seen: firstSeen,
        last_seen: lastSeen,
        meet_count: entry.meet_count || 0
    };
}

function summarizeFederationNames(source, results, canonicalName, options = {}) {
    const cleanCanonical = (canonicalName || '').trim() || null;
    const canonicalNorm = normalizeName(cleanCanonical);
    const suppressedFormerNorms = options.suppressedFormerNorms || new Set();
    const approvedFormerReviews = Array.isArray(options.approvedFormerReviews) ? options.approvedFormerReviews : [];
    const skipMinorTypoFold = Boolean(options.skipMinorTypoFold);
    const alternateKind = options.alternateKind || 'former';
    const clusterNames = Array.isArray(options.clusterNames) ? options.clusterNames : [];

    const groupMap = new Map();
    const addResultToGroup = (normKey, displayName, parsedDate) => {
        if (!groupMap.has(normKey)) {
            groupMap.set(normKey, {
                name: displayName,
                start_year: parsedDate ? parsedDate.year : null,
                end_year: parsedDate ? parsedDate.year : null,
                first_seen: parsedDate ? parsedDate.iso : null,
                last_seen: parsedDate ? parsedDate.iso : null,
                _minTs: parsedDate ? parsedDate.ts : null,
                _maxTs: parsedDate ? parsedDate.ts : null,
                meet_count: 0
            });
        }
        const entry = groupMap.get(normKey);
        entry.meet_count++;
        if (parsedDate) {
            if (entry._minTs === null || parsedDate.ts < entry._minTs) {
                entry._minTs = parsedDate.ts;
                entry.first_seen = parsedDate.iso;
                entry.start_year = parsedDate.year;
            }
            if (entry._maxTs === null || parsedDate.ts > entry._maxTs) {
                entry._maxTs = parsedDate.ts;
                entry.last_seen = parsedDate.iso;
                entry.end_year = parsedDate.year;
            }
        }
    };

    for (const r of (Array.isArray(results) ? results : [])) {
        const rawName = (r?.lifter_name || '').trim();
        const parsedDate = parseResultDateToIso(r?.date);

        if (!rawName) {
            if (canonicalNorm && cleanCanonical && !isDataDefectString(cleanCanonical)) {
                addResultToGroup(canonicalNorm, cleanCanonical, parsedDate);
            }
            continue;
        }

        const norm = normalizeName(rawName);
        if (!skipMinorTypoFold && canonicalNorm && norm !== canonicalNorm && isMinorClericalTypo(rawName, cleanCanonical)) {
            // Fold minor clerical typos / punctuation-only variants into canonical stats, never emitting as former name
            addResultToGroup(canonicalNorm, cleanCanonical, parsedDate);
            continue;
        }

        addResultToGroup(norm, norm === canonicalNorm && cleanCanonical ? cleanCanonical : rawName, parsedDate);
    }

    let canonicalEntry = null;
    if (cleanCanonical && !isDataDefectString(cleanCanonical)) {
        const canonicalGroup = groupMap.get(canonicalNorm);
        if (canonicalGroup) {
            canonicalEntry = finalizeDateBounds({
                name: cleanCanonical,
                source,
                kind: 'federation_name',
                start_year: canonicalGroup.start_year,
                end_year: canonicalGroup.end_year,
                first_seen: canonicalGroup.first_seen,
                last_seen: canonicalGroup.last_seen,
                meet_count: canonicalGroup.meet_count
            });
        } else if ((Array.isArray(results) ? results.length : 0) > 0) {
            canonicalEntry = finalizeDateBounds({
                name: cleanCanonical,
                source,
                kind: 'federation_name',
                start_year: null,
                end_year: null,
                first_seen: null,
                last_seen: null,
                meet_count: 0
            });
        }
    }

    const formerEntries = [];
    const seenFormerNorms = new Set();

    for (const [norm, group] of groupMap.entries()) {
        if (norm === canonicalNorm) continue;
        if (isDataDefectString(group.name)) continue;
        if (!skipMinorTypoFold && cleanCanonical && isMinorClericalTypo(group.name, cleanCanonical)) continue;
        if (suppressedFormerNorms.has(norm)) continue;

        seenFormerNorms.add(norm);
        formerEntries.push(finalizeDateBounds({
            name: group.name,
            source,
            kind: alternateKind,
            start_year: group.start_year,
            end_year: group.end_year,
            first_seen: group.first_seen,
            last_seen: group.last_seen,
            meet_count: group.meet_count
        }));
    }

    // Preserve distinct verbatim cluster names (e.g. linked OWLCMS profiles with 0 meet results)
    for (const rawClusterName of clusterNames) {
        const cleanClusterName = (rawClusterName || '').trim();
        if (!cleanClusterName) continue;
        const norm = normalizeName(cleanClusterName);
        if (!norm || norm === canonicalNorm || seenFormerNorms.has(norm) || suppressedFormerNorms.has(norm)) continue;
        if (isDataDefectString(cleanClusterName)) continue;
        if (!skipMinorTypoFold && cleanCanonical && isMinorClericalTypo(cleanClusterName, cleanCanonical)) continue;

        seenFormerNorms.add(norm);
        formerEntries.push(finalizeDateBounds({
            name: cleanClusterName,
            source,
            kind: alternateKind,
            start_year: null,
            end_year: null,
            first_seen: null,
            last_seen: null,
            meet_count: 0
        }));
    }

    // Preserve approved admin_review_queue name_change_merge entries with display_former_name !== false
    // even if historical result rows were subsequently normalized to the canonical name.
    for (const review of approvedFormerReviews) {
        const candidateNames = [review.former_name, review.primary_name, review.candidate_name]
            .map(n => (n || '').trim())
            .filter(Boolean);
        const formerName = candidateNames.find(n => normalizeName(n) !== canonicalNorm) || null;
        if (!formerName) continue;

        const norm = normalizeName(formerName);
        if (seenFormerNorms.has(norm) || suppressedFormerNorms.has(norm)) continue;
        if (isDataDefectString(formerName)) continue;
        if (cleanCanonical && isMinorClericalTypo(formerName, cleanCanonical)) continue;

        const parsedStart = Number.isInteger(Number(review.former_start_year)) ? Number(review.former_start_year) : null;
        const parsedEnd = Number.isInteger(Number(review.former_end_year)) ? Number(review.former_end_year) : null;
        const parsedCount = Number.isInteger(Number(review.former_meet_count)) ? Number(review.former_meet_count) : 0;

        seenFormerNorms.add(norm);
        formerEntries.push(finalizeDateBounds({
            name: formerName,
            source,
            kind: 'former',
            start_year: parsedStart,
            end_year: parsedEnd,
            first_seen: null,
            last_seen: null,
            meet_count: parsedCount
        }));
    }

    return {
        source,
        canonicalName: cleanCanonical,
        canonicalEntry,
        formerEntries
    };
}

/**
 * Resolve cluster-level canonical display name and suppressed alternate spellings
 * from public.athlete_aliases policies and resolved public.admin_review_queue
 * data_hygiene_typo entries. Most recent administrator decision wins.
 */
function resolveClusterNamePolicy({
    aliasPolicies = [],
    nameChangeReviews = [],
    nameOverrides = []
} = {}) {
    const candidates = [];

    for (const p of (Array.isArray(aliasPolicies) ? aliasPolicies : [])) {
        if (!p || typeof p !== 'object') continue;
        const name = (p.canonical_display_name || '').trim();
        if (!name) continue;
        const tsRaw = Date.parse(p.updated_at || p.created_at || '');
        const ts = Number.isNaN(tsRaw) ? 0 : tsRaw;
        const feds = Array.isArray(p.federations) ? p.federations : [];
        candidates.push({
            name,
            ts,
            scope: feds.length === 1 ? feds[0] : 'cluster'
        });
    }

    for (const rev of (Array.isArray(nameChangeReviews) ? nameChangeReviews : [])) {
        if (!rev || typeof rev !== 'object') continue;
        if (rev.category !== 'data_hygiene_typo') continue;
        if (rev.resolution_action === 'VERIFY_NO_CHANGE') continue;
        const name = (rev.canonical_display_name || '').trim();
        if (!name) continue;
        const tsRaw = Date.parse(rev.resolved_at || '');
        const ts = Number.isNaN(tsRaw) ? 0 : tsRaw;
        const scope = rev.primary_entity_type === 'owlcms_lifters'
            ? 'owlcms'
            : (rev.primary_entity_type === 'iwf_lifters' ? 'iwf' : 'cluster');
        candidates.push({ name, ts, scope });
    }

    for (const ov of (Array.isArray(nameOverrides) ? nameOverrides : [])) {
        if (!ov || typeof ov !== 'object') continue;
        const name = (ov.canonical_display_name || '').trim();
        if (!name) continue;
        const tsRaw = Date.parse(ov.updated_at || ov.created_at || '');
        const ts = Number.isNaN(tsRaw) ? 0 : tsRaw;
        const scope = ov.entity_type === 'owlcms_lifters'
            ? 'owlcms'
            : (ov.entity_type === 'iwf_lifters'
                ? 'iwf'
                : (ov.entity_type === 'usaw_lifters' ? 'usaw' : 'cluster'));
        candidates.push({ name, ts, scope });
    }

    let winningCandidate = null;
    for (const c of candidates) {
        if (!winningCandidate || c.ts >= winningCandidate.ts) {
            winningCandidate = c;
        }
    }

    const canonicalDisplayName = winningCandidate ? winningCandidate.name : null;
    const canonicalScope = winningCandidate ? winningCandidate.scope : null;
    const canonicalNorm = normalizeName(canonicalDisplayName);

    const suppressedAlternateNorms = new Set();
    const suppressedDisplayByNorm = new Map();
    const addSuppressed = (raw) => {
        const clean = (raw || '').trim();
        const norm = normalizeName(clean);
        if (!norm) return;
        suppressedAlternateNorms.add(norm);
        if (!suppressedDisplayByNorm.has(norm)) {
            suppressedDisplayByNorm.set(norm, clean);
        }
    };

    for (const p of (Array.isArray(aliasPolicies) ? aliasPolicies : [])) {
        if (!p || typeof p !== 'object') continue;
        const isSuppressed = p.suppress_alternate_name === true || p.suppress_alternate_name === 'true';
        if (!isSuppressed) continue;
        const edgeCanonicalNorm = normalizeName(p.canonical_display_name || canonicalDisplayName);
        for (const epName of (Array.isArray(p.endpoint_names) ? p.endpoint_names : [])) {
            const norm = normalizeName(epName);
            if (norm && (!edgeCanonicalNorm || norm !== edgeCanonicalNorm)) {
                addSuppressed(epName);
            }
        }
    }

    const overrideEntityTypes = new Set();
    for (const ov of (Array.isArray(nameOverrides) ? nameOverrides : [])) {
        if (!ov || typeof ov !== 'object') continue;
        if (ov.entity_type) overrideEntityTypes.add(ov.entity_type);
    }

    for (const rev of (Array.isArray(nameChangeReviews) ? nameChangeReviews : [])) {
        if (!rev || typeof rev !== 'object') continue;
        if (rev.category !== 'data_hygiene_typo') continue;
        if (rev.resolution_action === 'VERIFY_NO_CHANGE') continue;
        // Authoritative public.athlete_name_overrides supersedes legacy data_hygiene_typo suppressions
        if (rev.primary_entity_type && overrideEntityTypes.has(rev.primary_entity_type)) continue;
        const suppressOrig = rev.suppress_original_name === true || rev.suppress_original_name === 'true';
        if (!suppressOrig) continue;
        const toSuppress = [
            rev.original_name,
            rev.current_name,
            ...(Array.isArray(rev.suppressed_names) ? rev.suppressed_names : [])
        ];
        for (const raw of toSuppress) {
            addSuppressed(raw);
        }
    }

    for (const ov of (Array.isArray(nameOverrides) ? nameOverrides : [])) {
        if (!ov || typeof ov !== 'object') continue;
        for (const raw of (Array.isArray(ov.suppressed_names) ? ov.suppressed_names : [])) {
            addSuppressed(raw);
        }
    }

    const manualFormerNames = [];
    const seenManualNorms = new Set();
    for (const ov of (Array.isArray(nameOverrides) ? nameOverrides : [])) {
        if (!ov || typeof ov !== 'object') continue;
        const source = ov.entity_type === 'owlcms_lifters'
            ? 'owlcms'
            : (ov.entity_type === 'iwf_lifters' ? 'iwf' : 'usaw');
        for (const item of (Array.isArray(ov.manual_former_names) ? ov.manual_former_names : [])) {
            if (!item || typeof item !== 'object') continue;
            const cleanName = (item.name || '').trim();
            const norm = normalizeName(cleanName);
            if (!norm || norm === canonicalNorm || seenManualNorms.has(norm)) continue;
            // Explicitly configured manual former names take precedence over any legacy suppression
            suppressedAlternateNorms.delete(norm);
            suppressedDisplayByNorm.delete(norm);
            seenManualNorms.add(norm);
            const startYear = (item.start_year !== null && item.start_year !== undefined && Number.isInteger(Number(item.start_year)))
                ? Number(item.start_year)
                : null;
            const endYear = (item.end_year !== null && item.end_year !== undefined && Number.isInteger(Number(item.end_year)))
                ? Number(item.end_year)
                : null;
            const kind = item.kind === 'federation_name' ? 'federation_name' : 'former';
            manualFormerNames.push({
                name: cleanName,
                source,
                kind,
                start_year: startYear,
                end_year: endYear,
                first_seen: null,
                last_seen: null,
                meet_count: 0,
                manual: true
            });
        }
    }

    if (canonicalNorm) {
        suppressedAlternateNorms.delete(canonicalNorm);
        suppressedDisplayByNorm.delete(canonicalNorm);
    }

    return {
        canonicalDisplayName,
        canonicalScope,
        suppressedAlternateNorms,
        suppressedNames: Array.from(suppressedDisplayByNorm.values()),
        manualFormerNames
    };
}

/**
 * Compute per-shard historical_names arrays with explicit `source` ('usaw' | 'iwf' | 'owlcms')
 * and `kind` ('former' | 'federation_name'), normalized ISO YYYY-MM-DD bounds, and zero
 * self-referential primary names.
 */
function buildHistoricalNamesByShard({
    usawAthleteName = null,
    iwfAthleteName = null,
    owlcmsAthleteName = null,
    usawResults = [],
    iwfResults = [],
    owlcmsResults = [],
    owlcmsClusterNames = [],
    nameChangeReviews = [],
    aliasPolicies = [],
    nameOverrides = []
} = {}) {
    const cleanUsawName = (usawAthleteName || '').trim() || null;
    const cleanUsawNorm = normalizeName(cleanUsawName);

    const {
        canonicalDisplayName,
        canonicalScope,
        suppressedAlternateNorms,
        manualFormerNames
    } = resolveClusterNamePolicy({ aliasPolicies, nameChangeReviews, nameOverrides });

    const suppressedUsawFormerNorms = new Set(suppressedAlternateNorms);
    const approvedUsawFormerReviews = [];

    for (const rev of (Array.isArray(nameChangeReviews) ? nameChangeReviews : [])) {
        if (!rev || typeof rev !== 'object') continue;
        const displayFlag = rev.display_former_name;
        const isSuppressed = displayFlag === false || displayFlag === 'false';
        if (isSuppressed) {
            for (const raw of [rev.former_name, rev.primary_name, rev.candidate_name]) {
                const norm = normalizeName(raw);
                if (norm && norm !== cleanUsawNorm) {
                    suppressedUsawFormerNorms.add(norm);
                }
            }
        } else if (rev.category === 'name_change_merge') {
            approvedUsawFormerReviews.push(rev);
        }
    }

    const latestIwfLifterName = (Array.isArray(iwfResults) ? iwfResults : [])
        .find(r => r?.lifter_name && String(r.lifter_name).trim())?.lifter_name?.trim() || null;
    const rawCanonicalIwfName = latestIwfLifterName || (iwfAthleteName || '').trim() || null;
    const canonicalIwfName = (
        canonicalDisplayName &&
        (canonicalScope === 'iwf' || (rawCanonicalIwfName && suppressedAlternateNorms.has(normalizeName(rawCanonicalIwfName))))
    ) ? canonicalDisplayName : rawCanonicalIwfName;

    const latestOwlcmsLifterName = (Array.isArray(owlcmsResults) ? owlcmsResults : [])
        .find(r => r?.lifter_name && String(r.lifter_name).trim())?.lifter_name?.trim() || null;
    const rawCanonicalOwlcmsName = (owlcmsAthleteName || '').trim() || latestOwlcmsLifterName || null;
    const canonicalOwlcmsName = (
        canonicalDisplayName &&
        (canonicalScope === 'owlcms' || (rawCanonicalOwlcmsName && suppressedAlternateNorms.has(normalizeName(rawCanonicalOwlcmsName))))
    ) ? canonicalDisplayName : rawCanonicalOwlcmsName;

    const summaries = {
        usaw: summarizeFederationNames('usaw', usawResults, cleanUsawName, {
            suppressedFormerNorms: suppressedUsawFormerNorms,
            approvedFormerReviews: approvedUsawFormerReviews
        }),
        iwf: summarizeFederationNames('iwf', iwfResults, canonicalIwfName, {
            suppressedFormerNorms: suppressedAlternateNorms
        }),
        owlcms: summarizeFederationNames('owlcms', owlcmsResults, canonicalOwlcmsName, {
            skipMinorTypoFold: true,
            alternateKind: 'federation_name',
            clusterNames: owlcmsClusterNames,
            suppressedFormerNorms: suppressedAlternateNorms
        })
    };

    const fallbackPrimaryName = canonicalDisplayName || cleanUsawName || canonicalIwfName || canonicalOwlcmsName || null;
    const federationOrder = ['usaw', 'iwf', 'owlcms'];

    const buildForSource = (shardSource) => {
        const primaryName = canonicalDisplayName || summaries[shardSource]?.canonicalName || fallbackPrimaryName;
        const primaryNorm = normalizeName(primaryName);
        const entries = [];
        const seenKeys = new Set();

        const pushIfAllowed = (entry) => {
            if (!entry || !entry.name) return;
            const norm = normalizeName(entry.name);
            const dedupeKey = `${entry.source || shardSource}:${norm}`;
            if (!norm || norm === primaryNorm || suppressedAlternateNorms.has(norm) || seenKeys.has(dedupeKey)) return;
            seenKeys.add(dedupeKey);
            entries.push(entry);
        };

        // 1. Same-federation canonical (when different from cluster canonicalDisplayName) and former names
        if (canonicalDisplayName && summaries[shardSource]?.canonicalEntry) {
            pushIfAllowed(summaries[shardSource].canonicalEntry);
        }
        for (const former of (summaries[shardSource]?.formerEntries || [])) {
            pushIfAllowed(former);
        }

        // 2. Linked federations' canonical names (federation_name) and former names
        for (const fed of federationOrder) {
            if (fed === shardSource) continue;
            const summary = summaries[fed];
            if (!summary) continue;

            if (summary.canonicalEntry) {
                pushIfAllowed(summary.canonicalEntry);
            }

            for (const former of summary.formerEntries) {
                pushIfAllowed(former);
            }
        }

        // 3. Admin-configured manual former names (even with zero competition results)
        for (const manualEntry of manualFormerNames) {
            pushIfAllowed(manualEntry);
        }

        return entries;
    };

    const usawShardHistorical = buildForSource('usaw');
    return {
        usaw: usawShardHistorical,
        internal: usawShardHistorical,
        iwf: buildForSource('iwf'),
        owlcms: buildForSource('owlcms')
    };
}

// ── Achievement Aggregator ──────────────────────────────────────────────────
function aggregateAchievements(rankings) {
    const achievements = {
        medal_counts: {
            gold: { total_lift: 0, snatch: 0, cj: 0, combined_total: 0 },
            silver: { total_lift: 0, snatch: 0, cj: 0, combined_total: 0 },
            bronze: { total_lift: 0, snatch: 0, cj: 0, combined_total: 0 }
        },
        levels: {
            local: { gold: 0, silver: 0, bronze: 0 },
            national: { gold: 0, silver: 0, bronze: 0 },
            international: { gold: 0, silver: 0, bronze: 0 }
        },
        medals: []
    };

    if (!rankings || !Array.isArray(rankings)) return achievements;

    rankings.forEach(r => {
        const ranks = {
            total_lift: r.total_rank,
            snatch: r.snatch_rank,
            cj: r.cj_rank
        };

        const level = r.level === 'International' ? 'international' :
                      (r.level === 'National' || r.level === 'North American Open Series') ? 'national' :
                      'local';

        let hasMedal = false;
        Object.entries(ranks).forEach(([type, rank]) => {
            if (rank >= 1 && rank <= 3) {
                const medal = rank === 1 ? 'gold' : rank === 2 ? 'silver' : 'bronze';
                achievements.medal_counts[medal][type]++;
                achievements.medal_counts[medal].combined_total++;
                achievements.levels[level][medal]++;
                hasMedal = true;
            }
        });

        if (hasMedal) {
            achievements.medals.push({
                result_id: r.result_id,
                meet_name: r.meet_name,
                date: r.date,
                level: r.level,
                division: r.division,
                ranks: ranks
            });
        }
    });

    // Sort medals by date descending
    achievements.medals.sort((a, b) => new Date(b.date) - new Date(a.date));

    // Summary of combined medal counts (Snatch + CJ + Total)
    achievements.summary = {
        gold: achievements.medal_counts.gold.combined_total,
        silver: achievements.medal_counts.silver.combined_total,
        bronze: achievements.medal_counts.bronze.combined_total
    };

    return achievements;
}

// ── Population Stats Loader ──────────────────────────────────────────────────
let _populationStats = null;
function getPopulationStats() {
    if (_populationStats) return _populationStats;
    const p = path.join(OUTPUT_DIR, 'population_stats.json');
    if (fs.existsSync(p)) {
        try { 
            _populationStats = JSON.parse(fs.readFileSync(p, 'utf8')); 
            console.log(`[ASSEMBLER] Population stats loaded successfully from ${p}`);
        } catch (e) { 
            console.error(`[ASSEMBLER] Failed to parse population stats at ${p}:`, e);
            _populationStats = {}; 
        }
    } else {
        console.warn(`[ASSEMBLER] WARNING: population_stats.json missing at ${p}. Analytics will be empty.`);
        _populationStats = {};
    }
    return _populationStats;
}

let _historicalBenchmarks = null;
function getHistoricalBenchmarks() {
    if (_historicalBenchmarks) return _historicalBenchmarks;
    const p = path.join(OUTPUT_DIR, 'historical_benchmarks.json');
    if (fs.existsSync(p)) {
        try { 
            _historicalBenchmarks = JSON.parse(fs.readFileSync(p, 'utf8')); 
            console.log(`[ASSEMBLER] Historical benchmarks loaded successfully from ${p}`);
        } catch (e) { 
            console.error(`[ASSEMBLER] Failed to parse historical benchmarks at ${p}:`, e);
            _historicalBenchmarks = {}; 
        }
    } else {
        console.warn(`[ASSEMBLER] WARNING: historical_benchmarks.json missing at ${p}. Historical stats will be empty.`);
        _historicalBenchmarks = {};
    }
    return _historicalBenchmarks;
}

// ── Metric Calculation Logic ──────────────────────────────────────────────────
const parseAttempt = (s) => {
    if (s === null || s === undefined || s === '' || s === '0' || s === '---') return null;
    if (typeof s === 'number') return s;
    const n = parseInt(s);
    return isNaN(n) ? null : n;
};
const isSuccess = (v) => { const n = parseAttempt(v); return n !== null && n > 0; };
const isMiss = (v) => { const n = parseAttempt(v); return n !== null && n < 0; };

function calculateLifterMetrics(results, windowYears = null) {
    const metrics = {
        successRate: null, snatchSuccessRate: null, cleanJerkSuccessRate: null,
        consistencyScore: null, clutchPerformance: null, bounceBackRate: null,
        snatchBounceBackRate: null, cleanJerkBounceBackRate: null,
        competitionFrequency: null, qScorePerformance: null,
        openingStrategy: null, jumpPercentage: null
    };
    if (!results || results.length === 0) return metrics;

    const now = new Date();
    const rollingCutoff = new Date();
    rollingCutoff.setFullYear(now.getFullYear() - 3); // Standard 3-year rolling window

    const filtered = windowYears ? results.filter(r => {
        const d = r.date ? new Date(r.date) : null;
        return d && !isNaN(d.getTime()) && d >= rollingCutoff;
    }) : results;

    if (filtered.length === 0) return metrics;

    let totalAtt = 0, totalSucc = 0, snAtt = 0, snSucc = 0, cjAtt = 0, cjSucc = 0;
    let clutchSit = 0, clutchSucc = 0, sbbSit = 0, sbbSucc = 0, cbbSit = 0, cbbSucc = 0;
    const totals = [], years = new Set(), qScores = [];
    const openPercs = [], jumpPercs = [];

    filtered.forEach((r, idx) => {
        const d = r.date ? new Date(r.date) : null;
        if (d && !isNaN(d.getTime())) {
            const year = d.getFullYear();
            if (year >= 1980 && year <= 2030) years.add(year);
        }

        const sn = [r.snatch_lift_1, r.snatch_lift_2, r.snatch_lift_3];
        const cj = [r.cj_lift_1, r.cj_lift_2, r.cj_lift_3];
        sn.forEach(v => { const n = parseAttempt(v); if (n !== null) { totalAtt++; snAtt++; if (n > 0) { totalSucc++; snSucc++; } } });
        cj.forEach(v => { const n = parseAttempt(v); if (n !== null) { totalAtt++; cjAtt++; if (n > 0) { totalSucc++; cjSucc++; } } });
        if (isMiss(sn[0]) && isMiss(sn[1]) && parseAttempt(sn[2]) !== null) { clutchSit++; if (isSuccess(sn[2])) clutchSucc++; }
        if (isMiss(cj[0]) && isMiss(cj[1]) && parseAttempt(cj[2]) !== null) { clutchSit++; if (isSuccess(cj[2])) clutchSucc++; }
        if (isMiss(sn[0]) && parseAttempt(sn[1]) !== null) { sbbSit++; if (isSuccess(sn[1])) sbbSucc++; }
        if (isMiss(cj[0]) && parseAttempt(cj[1]) !== null) { cbbSit++; if (isSuccess(cj[1])) cbbSucc++; }
        const t = parseAttempt(r.total); if (t && t > 0) totals.push(t);
        const qs = [parseAttempt(r.qpoints), parseAttempt(r.q_youth), parseAttempt(r.q_masters)].filter(v => v !== null);
        if (qs.length > 0) qScores.push(Math.max(...qs));
        const s1 = parseAttempt(sn[0]), s2 = parseAttempt(sn[1]), s3 = parseAttempt(sn[2]);
        const c1 = parseAttempt(cj[0]), c2 = parseAttempt(cj[1]), c3 = parseAttempt(cj[2]);

        // Opening Strategy: (Opening Snatch + Opening CJ) / Previous Best Total
        const prev = results[idx + 1];
        if (prev) {
            const prevBest = parseAttempt(prev.total);
            const openingTotal = (s1 ? Math.abs(s1) : 0) + (c1 ? Math.abs(c1) : 0);
            if (prevBest && openingTotal > 0) openPercs.push((openingTotal / prevBest) * 100);
        }

        // Jumps: Percent increase between attempts (regardless of make/miss)
        if (s1 && s2) jumpPercs.push(((Math.abs(s2) - Math.abs(s1)) / Math.abs(s1)) * 100);
        if (s2 && s3) jumpPercs.push(((Math.abs(s3) - Math.abs(s2)) / Math.abs(s2)) * 100);
        if (c1 && c2) jumpPercs.push(((Math.abs(c2) - Math.abs(c1)) / Math.abs(c1)) * 100);
        if (c2 && c3) jumpPercs.push(((Math.abs(c3) - Math.abs(c2)) / Math.abs(c2)) * 100);
    });

    if (totalAtt > 0) metrics.successRate = (totalSucc / totalAtt) * 100;
    if (snAtt > 0) metrics.snatchSuccessRate = (snSucc / snAtt) * 100;
    if (cjAtt > 0) metrics.cleanJerkSuccessRate = (cjSucc / cjAtt) * 100;
    if (clutchSit > 0) metrics.clutchPerformance = (clutchSucc / clutchSit) * 100;
    if (sbbSit > 0) metrics.snatchBounceBackRate = (sbbSucc / sbbSit) * 100;
    if (cbbSit > 0) metrics.cleanJerkBounceBackRate = (cbbSucc / cbbSit) * 100;
    if (sbbSit + cbbSit > 0) metrics.bounceBackRate = ((sbbSucc + cbbSucc) / (sbbSit + cbbSit)) * 100;
    if (totals.length >= 2) {
        const mean = totals.reduce((a, b) => a + b, 0) / totals.length;
        const variance = totals.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / totals.length;
        metrics.consistencyScore = Math.max(0, 100 - (Math.sqrt(variance) / mean) * 100);
    }
    if (filtered.length >= 2) {
        const sortedDates = filtered
            .map(r => r.date ? new Date(r.date) : null)
            .filter(d => d && !isNaN(d.getTime()))
            .sort((a, b) => a - b);

        if (sortedDates.length >= 2) {
            const first = sortedDates[0];
            const last = sortedDates[sortedDates.length - 1];
            // Interval-based frequency: (Meets - 1) / Span. Floor span at 90 days to prevent spikes.
            const diffDays = Math.max(90, (last - first) / (1000 * 60 * 60 * 24));
            metrics.competitionFrequency = ((filtered.length - 1) / diffDays) * 365.25;
        } else {
            metrics.competitionFrequency = 0;
        }
    } else {
        metrics.competitionFrequency = 0;
    }
    if (qScores.length > 0) metrics.qScorePerformance = Math.max(...qScores);
    if (openPercs.length > 0) metrics.openingStrategy = openPercs.reduce((a, b) => a + b, 0) / openPercs.length;
    if (jumpPercs.length > 0) metrics.jumpPercentage = jumpPercs.reduce((a, b) => a + b, 0) / jumpPercs.length;

    return metrics;
}

function computePercentile(val, dist) {
    if (!dist || dist.length === 0 || val === null) return null;

    // Find the first index >= val (start of the tie)
    let low = 0, high = dist.length;
    while (low < high) {
        let mid = (low + high) >> 1;
        if (dist[mid] < val) low = mid + 1;
        else high = mid;
    }
    const start = low;

    // Find the first index > val (end of the tie)
    low = 0; high = dist.length;
    while (low < high) {
        let mid = (low + high) >> 1;
        if (dist[mid] <= val) low = mid + 1;
        else high = mid;
    }
    const end = low;

    // Standard statistical percentile: (Below + 0.5 * At) / Total
    const midPoint = start + (0.5 * (end - start));
    return Math.round((midPoint / dist.length) * 100);
}

function getQualifyingBuckets(source, gender, age) {
    if (age === null || age === undefined || !gender) return [];
    const g = gender.toString().toLowerCase().startsWith('f') ? 'F' : 'M';
    const buckets = [`${source}_${g}_all` || `${source}_${g}_all` ]; // Added synchronized _all bucket

    // IWF Age Group Rules
    if (age < 13) buckets.push(`${source}_${g}_U13`);
    if (age >= 13 && age <= 17) buckets.push(`${source}_${g}_Youth`);
    if (age >= 15 && age <= 20) buckets.push(`${source}_${g}_Junior`);
    if (age >= 15) buckets.push(`${source}_${g}_Senior`);
    if (age >= 35) buckets.push(`${source}_${g}_Masters`);

    return buckets;
}

function getBucketLabel(key) {
    const parts = key.split('_');
    const source = parts[0].toUpperCase();
    const gender = parts[1] === 'F' ? 'Female' : 'Male';
    const category = parts[2];
    return `${source} ${gender} ${category}`;
}

function getAthletePercentiles(results, gender, source, birthYear) {
    if (!results || results.length === 0) return null;
    const stats = getPopulationStats();

    const careerMetrics = calculateLifterMetrics(results, null);
    const recentMetrics = calculateLifterMetrics(results, 36);

    const latestRes = results.sort((a, b) => new Date(b.date) - new Date(a.date))[0];
    const compYear = new Date(latestRes.date).getFullYear();
    const age = birthYear ? compYear - birthYear : null;

    const buckets = getQualifyingBuckets(source, gender, age);
    const out = {};

    buckets.forEach(bKey => {
        const bStats = stats[bKey];
        if (bStats) {
            out[bKey] = {
                bucket: getBucketLabel(bKey),
                sampleSize: bStats.successRate?.sampleSize || 0,
                career: {},
                recent: {}
            };
            const keys = ['successRate', 'snatchSuccessRate', 'cleanJerkSuccessRate', 'consistencyScore', 'clutchPerformance', 'bounceBackRate', 'snatchBounceBackRate', 'cleanJerkBounceBackRate', 'competitionFrequency', 'qScorePerformance'];
            keys.forEach(k => {
                out[bKey].career[k] = computePercentile(careerMetrics[k], bStats[k]?.distribution);
                out[bKey].recent[k] = computePercentile(recentMetrics[k], bStats[k]?.distribution);
            });
            if (recentMetrics.openingStrategy !== null) out[bKey].recent.openingStrategyRaw = recentMetrics.openingStrategy;
            if (recentMetrics.jumpPercentage !== null) out[bKey].recent.jumpPercentageRaw = recentMetrics.jumpPercentage;
        }
    });

    return Object.keys(out).length > 0 ? out : null;
}

function computeHistoricalPercentile(val, metricMap) {
    if (!metricMap || !metricMap.map || val === null) return null;
    const map = metricMap.map;

    // Find the first index where map[i] >= val (start of tie)
    let low = 0, high = 100;
    while (low < high) {
        let mid = (low + high) >> 1;
        if (map[mid] < val) low = mid + 1;
        else high = mid;
    }
    const start = low;

    // Find the first index where map[i] > val (end of tie)
    low = 0; high = 100;
    while (low < high) {
        let mid = (low + high) >> 1;
        if (map[mid] <= val) low = mid + 1;
        else high = mid;
    }
    const end = low;

    const midPoint = start + (0.5 * (end - start));
    return Math.round(midPoint);
}

function getYearlySnapshots(results, gender, source, birthYear) {
    if (!results || results.length === 0) return null;
    const hist = getHistoricalBenchmarks();
    const snapshots = {};

    const years = [...new Set(results.map(r => r.date ? new Date(r.date).getFullYear() : null).filter(y => y !== null))].sort();

    years.forEach(year => {
        const yearResults = results.filter(r => r.date && new Date(r.date).getFullYear() <= year);
        const metrics = calculateLifterMetrics(yearResults, null);

        if (!hist[year]) return;

        const age = birthYear ? year - birthYear : null;
        const buckets = getQualifyingBuckets(source, gender, age);
        const snapshot = {};

        buckets.forEach(bKey => {
            if (hist[year][bKey]) {
                const bStats = hist[year][bKey];
                snapshot[bKey] = {
                    bucket: getBucketLabel(bKey),
                    sampleSize: bStats.successRate?.sampleSize || 0,
                    metrics: {}
                };
                const metricKeys = ['successRate', 'snatchSuccessRate', 'cleanJerkSuccessRate', 'qScorePerformance', 'competitionFrequency', 'clutchPerformance', 'bounceBackRate', 'snatchBounceBackRate', 'cleanJerkBounceBackRate'];
                metricKeys.forEach(k => {
                    snapshot[bKey].metrics[k] = { value: metrics[k], percentile: computeHistoricalPercentile(metrics[k], bStats[k]) };
                });
            }
        });

        if (Object.keys(snapshot).length > 0) snapshots[year] = snapshot;
    });

    return Object.keys(snapshots).length > 0 ? snapshots : null;
}

function buildUsawExternalLinks(usawProfiles = [], fallbackRow = {}) {
    const profiles = Array.isArray(usawProfiles) ? usawProfiles : [];
    const seenInternalIds = new Set();
    const links = [];

    for (const p of profiles) {
        if (p && p.internal_id !== null && p.internal_id !== undefined && String(p.internal_id).trim() !== '') {
            const internalKey = String(p.internal_id).trim();
            if (seenInternalIds.has(internalKey)) continue;
            seenInternalIds.add(internalKey);
            links.push({
                type: 'usaw',
                url: `https://usaweightlifting.sport80.com/public/rankings/member/${internalKey}`,
                lifter_id: p.lifter_id ?? null,
                membership_number: p.membership_number ?? null,
                internal_id: p.internal_id
            });
        }
    }

    if (
        fallbackRow &&
        fallbackRow.internal_id !== null &&
        fallbackRow.internal_id !== undefined &&
        String(fallbackRow.internal_id).trim() !== ''
    ) {
        const fallbackKey = String(fallbackRow.internal_id).trim();
        if (!seenInternalIds.has(fallbackKey)) {
            seenInternalIds.add(fallbackKey);
            links.push({
                type: 'usaw',
                url: `https://usaweightlifting.sport80.com/public/rankings/member/${fallbackKey}`,
                lifter_id: fallbackRow.usaw_internal_id ?? null,
                membership_number: fallbackRow.membership_number ?? null,
                internal_id: fallbackRow.internal_id
            });
        }
    }

    return links;
}

async function stageConflictingShardAlert(client, {
    shardKey,
    conflictReason,
    usawProfiles,
    conflictingLifterIds,
    conflictingInternalIds
}) {
    const keyStr = String(shardKey || '').trim();
    if (!keyStr || !Array.isArray(conflictingLifterIds) || conflictingLifterIds.length === 0) {
        return { staged: false, reason: 'missing_key_or_lifters' };
    }

    const existing = await client.query(
        `SELECT id
         FROM public.admin_review_queue
         WHERE category = 'conflicting_shard_write'
           AND status = 'PENDING'
           AND evidence->>'shard_key' = $1
           AND evidence->>'conflict_reason' = $2
         LIMIT 1`,
        [keyStr, conflictReason]
    );
    if (existing.rows && existing.rows.length > 0) {
        return { staged: false, reason: 'duplicate_pending', existingId: existing.rows[0].id };
    }

    const sortedLifterIds = [...new Set(conflictingLifterIds)].sort((a, b) => Number(a) - Number(b));
    const primaryId = sortedLifterIds[0];
    const candidateId = sortedLifterIds.length > 1 ? sortedLifterIds[sortedLifterIds.length - 1] : null;
    const title = conflictReason === 'shared_membership_shard_key'
        ? `Conflicting shard write on membership_number #${keyStr}: ${sortedLifterIds.length} distinct usaw_lifters (${sortedLifterIds.join(', ')})`
        : `Conflicting shard write on shard key #${keyStr}: ${conflictingInternalIds.length} distinct USAW internal_ids without manual merge`;

    const evidence = {
        shard_key: keyStr,
        conflict_reason: conflictReason,
        usaw_profiles: usawProfiles,
        conflicting_lifter_ids: sortedLifterIds,
        conflicting_internal_ids: conflictingInternalIds,
        detected_at: new Date().toISOString()
    };

    const inserted = await client.query(
        `INSERT INTO public.admin_review_queue (
            category,
            title,
            status,
            primary_entity_type,
            primary_entity_id,
            candidate_entity_type,
            candidate_entity_id,
            evidence
        ) VALUES (
            'conflicting_shard_write',
            $1,
            'PENDING',
            'usaw_lifters',
            $2,
            CASE WHEN $3::BIGINT IS NOT NULL THEN 'usaw_lifters' ELSE NULL END,
            $3::BIGINT,
            $4::jsonb
        )
        RETURNING id`,
        [title, primaryId, candidateId, JSON.stringify(evidence)]
    );

    return { staged: true, id: inserted.rows?.[0]?.id || null, conflictReason, shardKey: keyStr };
}

async function detectAndStageShardConflicts(client, { usawProfiles = [], shardIds = {}, hasManualUsawMerge = false } = {}) {
    const alerts = [];
    const usawShardKeys = Array.isArray(shardIds?.usaw_ids)
        ? [...new Set(shardIds.usaw_ids.filter(id => id !== null && id !== undefined && String(id).trim() !== '').map(id => String(id).trim()))]
        : [];

    // 1. Check whether multiple distinct usaw_lifters compete for the same <membership_number> shard key
    for (const memKey of usawShardKeys) {
        const res = await client.query(
            `SELECT lifter_id, athlete_name, internal_id, membership_number
             FROM public.usaw_lifters
             WHERE membership_number::text = $1
             ORDER BY lifter_id ASC`,
            [memKey]
        );
        const rows = res.rows || [];
        if (rows.length >= 2) {
            const conflictingLifterIds = rows.map(r => r.lifter_id);
            const conflictingInternalIds = [...new Set(
                rows
                    .map(r => r.internal_id)
                    .filter(v => v !== null && v !== undefined && String(v).trim() !== '')
                    .map(v => String(v).trim())
            )];
            const staged = await stageConflictingShardAlert(client, {
                shardKey: memKey,
                conflictReason: 'shared_membership_shard_key',
                usawProfiles: rows,
                conflictingLifterIds,
                conflictingInternalIds
            });
            alerts.push(staged);
        }
    }

    // 2. Check whether this shard aggregates multiple distinct USAW internal_ids without a verified manual merge
    const profiles = Array.isArray(usawProfiles) ? usawProfiles : [];
    const distinctInternalIds = [...new Set(
        profiles
            .map(p => p?.internal_id)
            .filter(v => v !== null && v !== undefined && String(v).trim() !== '')
            .map(v => String(v).trim())
    )];
    if (distinctInternalIds.length >= 2 && !hasManualUsawMerge) {
        const shardKey = usawShardKeys[0] || String(profiles[0]?.lifter_id || '');
        const staged = await stageConflictingShardAlert(client, {
            shardKey,
            conflictReason: 'unverified_multi_internal_id_shard',
            usawProfiles: profiles,
            conflictingLifterIds: profiles.map(p => p?.lifter_id).filter(v => v !== null && v !== undefined),
            conflictingInternalIds: distinctInternalIds
        });
        alerts.push(staged);
    }

    return alerts;
}

/**
 * THE ASSEMBLER - Phase 4.5 (UNIFIED SINGLE-QUERY)
 * Finalized logic to solve the 'relation not found' issue.
 */
async function generateAthlete(params, externalClient = null) {
    const { usaw_id, usaw_lifter_id, iwf_id, iwf_db_lifter_id, owlcms_id, _skipOrphanReconcile } = typeof params === 'object' ? params : { usaw_id: params };

    const client = externalClient || new Client(clientConfig);
    if (!externalClient) await client.connect();

    try {
        // Phase 1: Identity Resolution (Public Identifier -> Internal Join Key)
        let resolvedUsawId = usaw_lifter_id || null;
        if (usaw_id && !resolvedUsawId) {
            const idStr = usaw_id.toString();
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idStr);
            const isNumeric = /^\d+$/.test(idStr);

            let filter;
            if (isUuid) {
                filter = 'lifter_id = $1::uuid';
            } else if (isNumeric) {
                // Check both membership and numeric lifter_id using text casting for safety
                filter = 'membership_number::text = $1 OR lifter_id::text = $1';
            } else {
                filter = 'membership_number::text = $1';
            }

            const lookup = await client.query(`SELECT lifter_id FROM usaw_lifters WHERE ${filter} LIMIT 1`, [idStr]);
            resolvedUsawId = lookup.rows[0]?.lifter_id || null;
            
            if (usaw_id && !resolvedUsawId) {
                console.warn(`[ASSEMBLER] Warning: Failed to resolve USAW ID ${usaw_id} to an internal lifter_id`);
            }
        }

        let resolvedIwfId = iwf_db_lifter_id || null;
        if (iwf_id && !resolvedIwfId) {
            const idStr = iwf_id.toString();
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idStr);
            const isNumeric = /^\d+$/.test(idStr);

            let filter;
            if (isUuid) {
                filter = 'db_lifter_id = $1::uuid';
            } else if (isNumeric) {
                filter = 'iwf_lifter_id::text = $1 OR db_lifter_id::text = $1';
            } else {
                filter = 'iwf_lifter_id::text = $1';
            }

            const lookup = await client.query(`SELECT db_lifter_id FROM iwf_lifters WHERE ${filter} LIMIT 1`, [idStr]);
            resolvedIwfId = lookup.rows[0]?.db_lifter_id || null;

            if (iwf_id && !resolvedIwfId) {
                console.warn(`[ASSEMBLER] Warning: Failed to resolve IWF ID ${iwf_id} to an internal db_lifter_id`);
            }
        }

        let resolvedOwlcmsId = null;
        if (owlcms_id) {
            const idStr = owlcms_id.toString();
            const lookup = await client.query(`SELECT lifter_id FROM owlcms_lifters WHERE lifter_id::text = $1 LIMIT 1`, [idStr]);
            resolvedOwlcmsId = lookup.rows[0]?.lifter_id || null;

            if (owlcms_id && !resolvedOwlcmsId) {
                console.warn(`[ASSEMBLER] Warning: Failed to resolve OWLCMS ID ${owlcms_id} to an internal lifter_id`);
            }
        }

        const query = `
            WITH RECURSIVE athlete_identity AS (
                -- Anchor row
                SELECT usaw_lifter_id, iwf_db_lifter_id, iwf_db_lifter_id_2, owlcms_lifter_id, owlcms_lifter_id_2
                FROM athlete_aliases
                WHERE (usaw_lifter_id = $1 AND $1 IS NOT NULL)
                   OR (iwf_db_lifter_id = $2 AND $2 IS NOT NULL)
                   OR (iwf_db_lifter_id_2 = $2 AND $2 IS NOT NULL)
                   OR (owlcms_lifter_id = $3 AND $3 IS NOT NULL)
                   OR (owlcms_lifter_id_2 = $3 AND $3 IS NOT NULL)
                
                UNION
                
                -- Follow the alias chains across USAW, IWF, and OWLCMS
                SELECT aa.usaw_lifter_id, aa.iwf_db_lifter_id, aa.iwf_db_lifter_id_2, aa.owlcms_lifter_id, aa.owlcms_lifter_id_2
                FROM athlete_aliases aa
                JOIN athlete_identity ai ON (
                    (aa.iwf_db_lifter_id = ai.iwf_db_lifter_id AND aa.iwf_db_lifter_id IS NOT NULL) OR
                    (aa.iwf_db_lifter_id = ai.iwf_db_lifter_id_2 AND aa.iwf_db_lifter_id IS NOT NULL) OR
                    (aa.iwf_db_lifter_id_2 = ai.iwf_db_lifter_id AND aa.iwf_db_lifter_id_2 IS NOT NULL) OR
                    (aa.iwf_db_lifter_id_2 = ai.iwf_db_lifter_id_2 AND aa.iwf_db_lifter_id_2 IS NOT NULL) OR
                    (aa.usaw_lifter_id = ai.usaw_lifter_id AND aa.usaw_lifter_id IS NOT NULL) OR
                    (aa.owlcms_lifter_id = ai.owlcms_lifter_id AND aa.owlcms_lifter_id IS NOT NULL) OR
                    (aa.owlcms_lifter_id = ai.owlcms_lifter_id_2 AND aa.owlcms_lifter_id IS NOT NULL) OR
                    (aa.owlcms_lifter_id_2 = ai.owlcms_lifter_id AND aa.owlcms_lifter_id_2 IS NOT NULL) OR
                    (aa.owlcms_lifter_id_2 = ai.owlcms_lifter_id_2 AND aa.owlcms_lifter_id_2 IS NOT NULL)
                )
            ),
            all_iwf_db_ids AS (
                SELECT DISTINCT id FROM (
                    SELECT iwf_db_lifter_id as id FROM athlete_identity WHERE iwf_db_lifter_id IS NOT NULL
                    UNION
                    SELECT iwf_db_lifter_id_2 as id FROM athlete_identity WHERE iwf_db_lifter_id_2 IS NOT NULL
                    UNION
                    SELECT $2 as id WHERE $2 IS NOT NULL
                ) ids
            ),
            all_usaw_internal_ids AS (
                SELECT DISTINCT id FROM (
                    SELECT usaw_lifter_id as id FROM athlete_identity WHERE usaw_lifter_id IS NOT NULL
                    UNION
                    SELECT $1 as id WHERE $1 IS NOT NULL
                ) ids
            ),
            all_owlcms_internal_ids AS (
                SELECT DISTINCT id FROM (
                    SELECT owlcms_lifter_id as id FROM athlete_identity WHERE owlcms_lifter_id IS NOT NULL
                    UNION
                    SELECT owlcms_lifter_id_2 as id FROM athlete_identity WHERE owlcms_lifter_id_2 IS NOT NULL
                    UNION
                    SELECT $3::bigint as id WHERE $3 IS NOT NULL
                ) ids
            ),
            usaw_results_agg AS (
                SELECT 
                    jsonb_agg(
                        jsonb_build_object(
                            'id', r.result_id,
                            'meet_id', r.meet_id,
                            'lifter_name', r.lifter_name,
                            'date', r.date,
                            'meet_name', r.meet_name,
                            'meets', jsonb_build_object('Level', m."Level"), -- FIXED: Quotes for USAW table
                            'age_category', r.age_category,
                            'weight_class', r.weight_class,
                            'body_weight_kg', r.body_weight_kg,
                            'competition_age', r.competition_age,
                            'snatch_lift_1', r.snatch_lift_1,
                            'snatch_lift_2', r.snatch_lift_2,
                            'snatch_lift_3', r.snatch_lift_3,
                            'best_snatch', r.best_snatch,
                            'cj_lift_1', r.cj_lift_1,
                            'cj_lift_2', r.cj_lift_2,
                            'cj_lift_3', r.cj_lift_3,
                            'best_cj', r.best_cj,
                            'total', r.total,
                            'q_youth', r.q_youth,
                            'qpoints', r.qpoints,
                            'q_masters', r.q_masters,
                            'gamx_total', r.gamx_total,
                            'gamx_s', r.gamx_s,
                            'gamx_j', r.gamx_j,
                            'gamx_u', r.gamx_u,
                            'gamx_a', r.gamx_a,
                            'gamx_masters', r.gamx_masters,
                            'gamx_sm', r.gamx_sm,
                            'gamx_jm', r.gamx_jm,
                            'wso', r.wso,
                            'club_name', r.club_name,
                            'gender', r.gender,
                            'birth_year', r.birth_year
                        ) ORDER BY r.date::DATE DESC
                    ) as results
                FROM usaw_meet_results r
                LEFT JOIN usaw_meets m ON r.meet_id = m.meet_id
                WHERE r.lifter_id IN (SELECT id FROM all_usaw_internal_ids)
            ),
            iwf_results_agg AS (
                SELECT 
                    jsonb_agg(
                       jsonb_build_object(
                            'id', r.db_result_id,
                            'db_lifter_id', r.db_lifter_id,
                            'iwf_lifter_id', il.iwf_lifter_id,
                            'lifter_name', r.lifter_name,
                            'meet_id', r.db_meet_id,
                            'iwf_meet_id', m.iwf_meet_id,
                            'date', r.date,
                            'meet_name', r.meet_name,
                            'meets', jsonb_build_object('Level', m.level), -- FIXED: Lowercase for IWF table
                            'age_category', r.age_category,
                            'weight_class', r.weight_class,
                            'body_weight_kg', r.body_weight_kg,
                            'competition_age', r.competition_age,
                            'snatch_lift_1', r.snatch_lift_1,
                            'snatch_lift_2', r.snatch_lift_2,
                            'snatch_lift_3', r.snatch_lift_3,
                            'best_snatch', r.best_snatch,
                            'cj_lift_1', r.cj_lift_1,
                            'cj_lift_2', r.cj_lift_2,
                            'cj_lift_3', r.cj_lift_3,
                            'best_cj', r.best_cj,
                            'total', r.total,
                            'qpoints', r.qpoints,
                            'q_youth', r.q_youth,
                            'q_masters', r.q_masters,
                            'gamx_total', r.gamx_total,
                            'gamx_s', r.gamx_s,
                            'gamx_j', r.gamx_j,
                            'gamx_u', r.gamx_u,
                            'gamx_a', r.gamx_a,
                            'gamx_masters', r.gamx_masters,
                            'gamx_sm', r.gamx_sm,
                            'gamx_jm', r.gamx_jm,
                            'gender', r.gender,
                            'birth_year', r.birth_year
                        ) ORDER BY r.date::DATE DESC
                    ) as results
                FROM iwf_meet_results r
                LEFT JOIN iwf_meets m ON r.db_meet_id = m.db_meet_id
                LEFT JOIN iwf_lifters il ON r.db_lifter_id = il.db_lifter_id
                WHERE r.db_lifter_id IN (SELECT id FROM all_iwf_db_ids)
            ),
            owlcms_results_agg AS (
                SELECT 
                    jsonb_agg(
                        jsonb_build_object(
                            'id', r.result_id,
                            'result_id', r.result_id,
                            'lifter_name', ol_r.athlete_name,
                            'meet_id', r.meet_id,
                            'meet_name', m.meet_name,
                            'date', m.start_date,
                            'end_date', m.end_date,
                            'city', m.city,
                            'venue', m.country,
                            'country_code', r.country_code,
                            'federation_short_code', COALESCE(
                                NULLIF(BTRIM(fr_m.short_code), ''),
                                (
                                    SELECT NULLIF(BTRIM(fl_m.acronym), '')
                                    FROM public.federation_localizations fl_m
                                    WHERE fl_m.federation_id = fr_m.id
                                      AND fl_m.acronym IS NOT NULL
                                      AND BTRIM(fl_m.acronym) <> ''
                                      AND fl_m.valid_until IS NULL
                                    ORDER BY (fl_m.full_name = fr_m.canonical_name) DESC, fl_m.valid_from DESC NULLS LAST
                                    LIMIT 1
                                )
                            ),
                            'club_name', COALESCE(
                                CASE
                                    WHEN NULLIF(BTRIM(r.raw_payload->>'club'), '') IS NOT NULL
                                         AND BTRIM(r.raw_payload->>'club') !~ '^-?[0-9]+$'
                                    THEN BTRIM(r.raw_payload->>'club')
                                    ELSE NULL
                                END,
                                (
                                    SELECT NULLIF(BTRIM(mt.team_name), '')
                                    FROM public.owlcms_meet_teams mt
                                    WHERE mt.meet_id = r.meet_id
                                      AND mt.team_code = (r.raw_payload->>'team')
                                      AND mt.team_kind <> 'delegation'
                                      AND BTRIM(mt.team_name) !~ '^-?[0-9]+$'
                                    LIMIT 1
                                ),
                                CASE
                                    WHEN NULLIF(BTRIM(r.raw_payload->>'team'), '') IS NOT NULL
                                         AND BTRIM(r.raw_payload->>'team') !~ '^-?[0-9]+$'
                                         AND BTRIM(r.raw_payload->>'team') !~ '^[A-Z]{3}$'
                                    THEN BTRIM(r.raw_payload->>'team')
                                    ELSE NULL
                                END,
                                CASE
                                    WHEN NULLIF(BTRIM(ol_r.club_name), '') IS NOT NULL
                                         AND BTRIM(ol_r.club_name) !~ '^-?[0-9]+$'
                                    THEN BTRIM(ol_r.club_name)
                                    ELSE NULL
                                END
                            ),
                            'organizer', m.organizer,
                            'category', r.category,
                            'weight_class', r.category,
                            'body_weight_kg', r.body_weight_kg,
                            'scale_weight_kg', r.scale_weight_kg,
                            'gender', r.gender,
                            'birth_year', r.birth_year,
                            'competition_age', r.competition_age,
                            'session_name', r.session_name,
                            'lot_number', r.lot_number,
                            'start_number', r.start_number,
                            'snatch_lift_1', r.snatch_1,
                            'snatch_lift_2', r.snatch_2,
                            'snatch_lift_3', r.snatch_3,
                            'best_snatch', r.best_snatch,
                            'snatch_timestamps', jsonb_build_object('t1', r.snatch_1_time, 't2', r.snatch_2_time, 't3', r.snatch_3_time),
                            'cj_lift_1', r.cj_1,
                            'cj_lift_2', r.cj_2,
                            'cj_lift_3', r.cj_3,
                            'best_cj', r.best_cj,
                            'cj_timestamps', jsonb_build_object('t1', r.cj_1_time, 't2', r.cj_2_time, 't3', r.cj_3_time),
                            'total', r.total
                        ) || jsonb_build_object(
                            'sinclair', r.sinclair,
                            'robi', r.robi,
                            'gamx', r.gamx,
                            'gamx_total', r.gamx_total,
                            'gamx_u', r.gamx_u,
                            'gamx_a', r.gamx_a,
                            'gamx_s', r.gamx_s,
                            'gamx_j', r.gamx_j,
                            'gamx_masters', r.gamx_masters,
                            'gamx_sm', r.gamx_sm,
                            'gamx_jm', r.gamx_jm,
                            'qpoints', r.qpoints,
                            'q_youth', r.q_youth,
                            'q_masters', r.q_masters,
                            'attempts_summary', jsonb_build_object(
                                'snatch_made', r.snatch_successful_attempts,
                                'cj_made', r.cj_successful_attempts,
                                'total_made', r.total_successful_attempts
                            ),
                            'bounce_back', jsonb_build_object(
                                'snatch_2', r.bounce_back_snatch_2,
                                'snatch_3', r.bounce_back_snatch_3,
                                'cj_2', r.bounce_back_cj_2,
                                'cj_3', r.bounce_back_cj_3
                            ),
                            'ytd_bests', jsonb_build_object(
                                'snatch', r.best_snatch_ytd,
                                'cj', r.best_cj_ytd,
                                'total', r.best_total_ytd
                            ),
                            'eligible_for_ranking', r.eligible_for_individual_ranking,
                            'participations', r.participations
                        ) ORDER BY m.start_date DESC
                    ) as results
                FROM owlcms_meet_results r
                JOIN owlcms_meets m ON r.meet_id = m.meet_id
                LEFT JOIN public.federation_registry fr_m ON fr_m.id = m.federation_id
                LEFT JOIN owlcms_lifters ol_r ON r.lifter_id = ol_r.lifter_id
                WHERE r.lifter_id IN (SELECT id FROM all_owlcms_internal_ids)
            ),
            iwf_profiles_agg AS (
                SELECT 
                    jsonb_agg(
                        jsonb_build_object(
                            'id', il.iwf_lifter_id,
                            'url', il.iwf_athlete_url
                        )
                    ) as profiles
                FROM iwf_lifters il
                WHERE il.db_lifter_id IN (SELECT id FROM all_iwf_db_ids)
            ),
            usaw_rankings_agg AS (
                SELECT 
                    jsonb_agg(
                        jsonb_build_object(
                            'result_id', dr.result_id,
                            'division', dr.division_name,
                            'snatch_rank', dr.snatch_rank,
                            'cj_rank', dr.cj_rank,
                            'total_rank', dr.total_rank,
                            'meet_name', m."Meet",
                            'date', m."Date",
                            'level', m."Level"
                        )
                    ) as rankings
                FROM usaw_division_rankings dr
                JOIN usaw_meet_results r ON dr.result_id = r.result_id
                JOIN usaw_meets m ON r.meet_id = m.meet_id
                WHERE dr.athlete_id IN (SELECT id FROM all_usaw_internal_ids)
            ),
            usaw_profiles_agg AS (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'lifter_id', ul_all.lifter_id,
                        'athlete_name', ul_all.athlete_name,
                        'internal_id', ul_all.internal_id,
                        'membership_number', ul_all.membership_number
                    ) ORDER BY ul_all.lifter_id ASC
                ) as profiles
                FROM usaw_lifters ul_all
                WHERE ul_all.lifter_id IN (SELECT id FROM all_usaw_internal_ids)
            ),
            name_change_reviews_agg AS (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'category', arq.category,
                        'status', arq.status,
                        'primary_entity_type', arq.primary_entity_type,
                        'display_former_name', arq.evidence->'display_former_name',
                        'primary_name', arq.evidence->>'primary_name',
                        'candidate_name', arq.evidence->>'candidate_name',
                        'former_name', arq.evidence->'timeline'->>'former_name',
                        'former_start_year', arq.evidence->'timeline'->'former_start_year',
                        'former_end_year', arq.evidence->'timeline'->'former_end_year',
                        'former_meet_count', arq.evidence->'timeline'->'former_meet_count',
                        'resolution_action', arq.evidence->'name_typo_resolution'->>'action',
                        'canonical_display_name', arq.evidence->'name_typo_resolution'->>'canonical_display_name',
                        'original_name', arq.evidence->'name_typo_resolution'->>'original_name',
                        'current_name', arq.evidence->>'current_name',
                        'suppress_original_name', arq.evidence->'name_typo_resolution'->'suppress_original_name',
                        'suppressed_names', arq.evidence->'name_typo_resolution'->'suppressed_names',
                        'resolved_at', COALESCE(arq.evidence->'name_typo_resolution'->>'resolved_at', arq.resolved_at::text)
                    ) ORDER BY arq.resolved_at DESC NULLS LAST, arq.id DESC
                ) as reviews
                FROM public.admin_review_queue arq
                WHERE arq.category IN ('name_change_merge', 'data_hygiene_typo', 'duplicate_profile')
                  AND arq.status IN ('APPROVED', 'RESOLVED')
                  AND (
                      (
                          (arq.primary_entity_type = 'usaw_lifters' OR arq.primary_entity_type IS NULL)
                          AND (
                              arq.primary_entity_id IN (SELECT id FROM all_usaw_internal_ids)
                              OR arq.candidate_entity_id IN (SELECT id FROM all_usaw_internal_ids)
                          )
                      )
                      OR (
                          arq.category = 'data_hygiene_typo'
                          AND arq.primary_entity_type = 'iwf_lifters'
                          AND arq.primary_entity_id IN (SELECT id FROM all_iwf_db_ids)
                      )
                      OR (
                          arq.category = 'data_hygiene_typo'
                          AND arq.primary_entity_type = 'owlcms_lifters'
                          AND arq.primary_entity_id IN (SELECT id FROM all_owlcms_internal_ids)
                      )
                  )
            ),
            cluster_alias_policies AS (
                SELECT COALESCE(
                    jsonb_agg(
                        jsonb_build_object(
                            'alias_id', aa.id,
                            'canonical_display_name', aa.canonical_display_name,
                            'suppress_alternate_name', COALESCE(aa.suppress_alternate_name, false),
                            'updated_at', aa.updated_at,
                            'created_at', aa.created_at,
                            'federations', (
                                SELECT COALESCE(jsonb_agg(DISTINCT f.fed), '[]'::jsonb)
                                FROM (VALUES
                                    (CASE WHEN aa.usaw_lifter_id IS NOT NULL THEN 'usaw' END),
                                    (CASE WHEN aa.iwf_db_lifter_id IS NOT NULL OR aa.iwf_db_lifter_id_2 IS NOT NULL THEN 'iwf' END),
                                    (CASE WHEN aa.owlcms_lifter_id IS NOT NULL OR aa.owlcms_lifter_id_2 IS NOT NULL THEN 'owlcms' END)
                                ) AS f(fed)
                                WHERE f.fed IS NOT NULL
                            ),
                            'endpoint_names', (
                                SELECT COALESCE(jsonb_agg(v.name) FILTER (WHERE v.name IS NOT NULL AND btrim(v.name) <> ''), '[]'::jsonb)
                                FROM (VALUES
                                    (ul_e.athlete_name),
                                    (il1_e.athlete_name),
                                    (il2_e.athlete_name),
                                    (ol1_e.athlete_name),
                                    (ol2_e.athlete_name)
                                ) AS v(name)
                            )
                        ) ORDER BY aa.updated_at DESC NULLS LAST, aa.created_at DESC NULLS LAST, aa.id ASC
                    ),
                    '[]'::jsonb
                ) AS policies
                FROM public.athlete_aliases aa
                LEFT JOIN public.usaw_lifters ul_e ON ul_e.lifter_id = aa.usaw_lifter_id
                LEFT JOIN public.iwf_lifters il1_e ON il1_e.db_lifter_id = aa.iwf_db_lifter_id
                LEFT JOIN public.iwf_lifters il2_e ON il2_e.db_lifter_id = aa.iwf_db_lifter_id_2
                LEFT JOIN public.owlcms_lifters ol1_e ON ol1_e.lifter_id = aa.owlcms_lifter_id
                LEFT JOIN public.owlcms_lifters ol2_e ON ol2_e.lifter_id = aa.owlcms_lifter_id_2
                WHERE (
                    aa.usaw_lifter_id IN (SELECT id FROM all_usaw_internal_ids)
                    OR aa.iwf_db_lifter_id IN (SELECT id FROM all_iwf_db_ids)
                    OR aa.iwf_db_lifter_id_2 IN (SELECT id FROM all_iwf_db_ids)
                    OR aa.owlcms_lifter_id IN (SELECT id FROM all_owlcms_internal_ids)
                    OR aa.owlcms_lifter_id_2 IN (SELECT id FROM all_owlcms_internal_ids)
                )
                AND (
                    NULLIF(btrim(COALESCE(aa.canonical_display_name, '')), '') IS NOT NULL
                    OR COALESCE(aa.suppress_alternate_name, false) = true
                )
            ),
            name_overrides_agg AS (
                SELECT COALESCE(
                    jsonb_agg(
                        jsonb_build_object(
                            'entity_type', ano.entity_type,
                            'entity_id', ano.entity_id,
                            'canonical_display_name', ano.canonical_display_name,
                            'suppressed_names', to_jsonb(COALESCE(ano.suppressed_names, ARRAY[]::TEXT[])),
                            'manual_former_names', COALESCE(ano.manual_former_names, '[]'::jsonb),
                            'updated_at', ano.updated_at,
                            'created_at', ano.created_at
                        ) ORDER BY ano.updated_at DESC NULLS LAST, ano.created_at DESC NULLS LAST
                    ),
                    '[]'::jsonb
                ) AS overrides
                FROM public.athlete_name_overrides ano
                WHERE (ano.entity_type = 'usaw_lifters' AND ano.entity_id IN (SELECT id FROM all_usaw_internal_ids))
                   OR (ano.entity_type = 'iwf_lifters' AND ano.entity_id IN (SELECT id FROM all_iwf_db_ids))
                   OR (ano.entity_type = 'owlcms_lifters' AND ano.entity_id IN (SELECT id FROM all_owlcms_internal_ids))
            ),
            owlcms_memberships_agg AS (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'federation_id', dedup.federation_id,
                        'federation_name', dedup.federation_name,
                        'federation_code', dedup.federation_code,
                        'membership_number', dedup.membership_number,
                        'status', NULL
                    )
                    ORDER BY dedup.federation_name NULLS LAST, dedup.membership_number
                ) AS memberships
                FROM (
                    SELECT DISTINCT ON (resolved.federation_id, resolved.membership_number)
                        resolved.federation_id,
                        f.canonical_name AS federation_name,
                        COALESCE(
                            f.short_code,
                            (
                                SELECT fl.acronym
                                FROM public.federation_localizations fl
                                WHERE fl.federation_id = f.id
                                  AND fl.acronym IS NOT NULL
                                  AND fl.valid_until IS NULL
                                ORDER BY (fl.full_name = f.canonical_name) DESC, fl.valid_from DESC
                                LIMIT 1
                            )
                        ) AS federation_code,
                        resolved.membership_number
                    FROM (
                        SELECT
                            ol_m.lifter_id,
                            BTRIM(ol_m.membership_number) AS membership_number,
                            COALESCE(
                                ol_m.membership_federation_id,
                                (
                                    SELECT
                                        CASE
                                            WHEN org_f.level = 'regional_state_wso' THEN m_fb.organizer_federation_id
                                            WHEN fed_f.level IN ('national', 'regional_state_wso') THEN m_fb.federation_id
                                            ELSE NULL
                                        END
                                    FROM public.owlcms_meet_results r_fb
                                    JOIN public.owlcms_meets m_fb ON m_fb.meet_id = r_fb.meet_id
                                    LEFT JOIN public.federation_registry org_f ON org_f.id = m_fb.organizer_federation_id
                                    LEFT JOIN public.federation_registry fed_f ON fed_f.id = m_fb.federation_id
                                    WHERE r_fb.lifter_id = ol_m.lifter_id
                                    ORDER BY r_fb.result_id ASC
                                    LIMIT 1
                                )
                            ) AS federation_id
                        FROM public.owlcms_lifters ol_m
                        WHERE ol_m.lifter_id IN (SELECT id FROM all_owlcms_internal_ids)
                          AND ol_m.membership_number IS NOT NULL
                          AND BTRIM(ol_m.membership_number) <> ''
                    ) resolved
                    LEFT JOIN public.federation_registry f ON f.id = resolved.federation_id
                    ORDER BY resolved.federation_id, resolved.membership_number, resolved.lifter_id ASC
                ) dedup
            ),
            id_collector AS (
                -- Final collection of every ID type for shard generation
                SELECT jsonb_build_object(
                    'usaw_ids', (SELECT jsonb_agg(DISTINCT membership_number) FROM usaw_lifters WHERE lifter_id IN (SELECT id FROM all_usaw_internal_ids) AND membership_number IS NOT NULL),
                    'iwf_ids', (SELECT jsonb_agg(DISTINCT iwf_lifter_id) FROM iwf_lifters WHERE db_lifter_id IN (SELECT id FROM all_iwf_db_ids) AND iwf_lifter_id IS NOT NULL),
                    'internal_ids', (SELECT jsonb_agg(DISTINCT id) FROM all_usaw_internal_ids),
                    'owlcms_ids', (SELECT jsonb_agg(DISTINCT id) FROM all_owlcms_internal_ids)
                ) as ids
            )
            SELECT 
                ul.lifter_id as usaw_internal_id,
                ul.athlete_name as usaw_athlete_name,
                ul.membership_number,
                ul.internal_id, ul.internal_id_2, ul.internal_id_3, ul.internal_id_4,
                ul.internal_id_5, ul.internal_id_6, ul.internal_id_7, ul.internal_id_8,
                il.db_lifter_id as prime_iwf_db_id,
                il.iwf_lifter_id as prime_iwf_official_id,
                il.athlete_name as iwf_athlete_name,
                il.country_code as iwf_country_code,
                il.country_name as iwf_country_name,
                ol.lifter_id as prime_owlcms_id,
                ol.athlete_name as owlcms_athlete_name,
                COALESCE(
                    (
                        SELECT NULLIF(BTRIM(ol_c.country_code), '')
                        FROM public.owlcms_lifters ol_c
                        WHERE ol_c.lifter_id IN (SELECT id FROM all_owlcms_internal_ids)
                          AND ol_c.country_code IS NOT NULL
                          AND BTRIM(ol_c.country_code) ~ '^[A-Z]{3}$'
                        ORDER BY ol_c.updated_at DESC NULLS LAST, ol_c.lifter_id DESC
                        LIMIT 1
                    ),
                    (
                        SELECT NULLIF(BTRIM(r_c.country_code), '')
                        FROM public.owlcms_meet_results r_c
                        JOIN public.owlcms_meets m_c ON m_c.meet_id = r_c.meet_id
                        WHERE r_c.lifter_id IN (SELECT id FROM all_owlcms_internal_ids)
                          AND r_c.country_code IS NOT NULL
                          AND BTRIM(r_c.country_code) ~ '^[A-Z]{3}$'
                        ORDER BY m_c.start_date DESC NULLS LAST, r_c.result_id DESC
                        LIMIT 1
                    ),
                    (
                        SELECT NULLIF(BTRIM(mf_c.country_code), '')
                        FROM public.owlcms_lifters ol_mf
                        JOIN public.federation_registry mf_c ON mf_c.id = ol_mf.membership_federation_id
                        WHERE ol_mf.lifter_id IN (SELECT id FROM all_owlcms_internal_ids)
                          AND mf_c.country_code IS NOT NULL
                          AND BTRIM(mf_c.country_code) ~ '^[A-Z]{3}$'
                        ORDER BY ol_mf.lifter_id ASC
                        LIMIT 1
                    ),
                    (
                        SELECT COALESCE(
                            CASE WHEN org_fc.level IN ('national', 'regional_state_wso') THEN NULLIF(BTRIM(org_fc.country_code), '') END,
                            CASE WHEN fed_fc.level IN ('national', 'regional_state_wso') THEN NULLIF(BTRIM(fed_fc.country_code), '') END
                        )
                        FROM public.owlcms_meet_results r_fc
                        JOIN public.owlcms_meets m_fc ON m_fc.meet_id = r_fc.meet_id
                        LEFT JOIN public.federation_registry org_fc ON org_fc.id = m_fc.organizer_federation_id
                        LEFT JOIN public.federation_registry fed_fc ON fed_fc.id = m_fc.federation_id
                        WHERE r_fc.lifter_id IN (SELECT id FROM all_owlcms_internal_ids)
                          AND (
                              (org_fc.level IN ('national', 'regional_state_wso') AND org_fc.country_code ~ '^[A-Z]{3}$')
                              OR (fed_fc.level IN ('national', 'regional_state_wso') AND fed_fc.country_code ~ '^[A-Z]{3}$')
                          )
                        ORDER BY m_fc.start_date DESC NULLS LAST, r_fc.result_id DESC
                        LIMIT 1
                    )
                ) as owlcms_country_code,
                COALESCE(
                    (SELECT jsonb_agg(DISTINCT athlete_name) FROM owlcms_lifters WHERE lifter_id IN (SELECT id FROM all_owlcms_internal_ids) AND athlete_name IS NOT NULL),
                    '[]'::jsonb
                ) as owlcms_cluster_names,
                COALESCE(ura.results, '[]'::jsonb) as usaw_results,
                COALESCE(ira.results, '[]'::jsonb) as iwf_results,
                COALESCE(ora.results, '[]'::jsonb) as owlcms_results,
                COALESCE(oma.memberships, '[]'::jsonb) as owlcms_memberships,
                COALESCE(ipa.profiles, '[]'::jsonb) as iwf_profiles,
                COALESCE(upa.profiles, '[]'::jsonb) as usaw_profiles,
                EXISTS (
                    SELECT 1
                    FROM athlete_aliases aa
                    WHERE aa.usaw_lifter_id IN (SELECT id FROM all_usaw_internal_ids)
                      AND COALESCE(aa.manual_override, false) = true
                ) as has_manual_usaw_merge,
                COALESCE(urn.rankings, '[]'::jsonb) as usaw_rankings,
                COALESCE(ncr.reviews, '[]'::jsonb) as name_change_reviews,
                COALESCE(cap.policies, '[]'::jsonb) as alias_policies,
                COALESCE(noa.overrides, '[]'::jsonb) as name_overrides,
                idc.ids as shard_ids
            FROM (SELECT 1) dummy
            LEFT JOIN usaw_lifters ul ON ul.lifter_id = (SELECT id FROM all_usaw_internal_ids LIMIT 1)
            LEFT JOIN iwf_lifters il ON il.db_lifter_id = (SELECT id FROM all_iwf_db_ids LIMIT 1)
            LEFT JOIN owlcms_lifters ol ON ol.lifter_id = (SELECT id FROM all_owlcms_internal_ids ORDER BY id ASC LIMIT 1)
            LEFT JOIN usaw_results_agg ura ON true
            LEFT JOIN iwf_results_agg ira ON true
            LEFT JOIN owlcms_results_agg ora ON true
            LEFT JOIN owlcms_memberships_agg oma ON true
            LEFT JOIN iwf_profiles_agg ipa ON true
            LEFT JOIN usaw_profiles_agg upa ON true
            LEFT JOIN usaw_rankings_agg urn ON true
            LEFT JOIN name_change_reviews_agg ncr ON true
            LEFT JOIN cluster_alias_policies cap ON true
            LEFT JOIN name_overrides_agg noa ON true
            LEFT JOIN id_collector idc ON true;
        `;

        const res = await client.query(query, [resolvedUsawId || null, resolvedIwfId || null, resolvedOwlcmsId || null]);
        if (res.rows.length === 0) return { success: false, message: 'Lifter not found' };

        const row = res.rows[0];

        const deleteShardFile = (type, id) => {
            if (id === null || id === undefined || id === '') return 0;
            const idStr = id.toString().trim();
            if (!idStr) return 0;
            const shard = idStr.slice(-2).padStart(2, '0');
            const file = path.join(OUTPUT_DIR, type, shard, `${idStr}.json.gz`);
            try {
                if (fs.existsSync(file)) {
                    fs.unlinkSync(file);
                    return 1;
                }
            } catch (unlinkErr) {
                console.warn(`[ASSEMBLER] Could not delete stale shard ${file}: ${unlinkErr.message}`);
            }
            return 0;
        };

        const readExistingInternalShardMembership = (lifterId) => {
            if (lifterId === null || lifterId === undefined || lifterId === '') return null;
            const idStr = lifterId.toString().trim();
            if (!idStr) return null;
            const shard = idStr.slice(-2).padStart(2, '0');
            const file = path.join(OUTPUT_DIR, 'internal', shard, `${idStr}.json.gz`);
            try {
                if (!fs.existsSync(file)) return null;
                const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
                const mem = parsed?.linked_usaw_id;
                return (mem !== null && mem !== undefined && String(mem).trim() !== '') ? String(mem).trim() : null;
            } catch (readErr) {
                console.warn(`[ASSEMBLER] Could not inspect prior internal shard ${file}: ${readErr.message}`);
                return null;
            }
        };

        const reconcileOrphanedUsawMembershipShard = async (membershipNum) => {
            if (_skipOrphanReconcile || !membershipNum) return { deleted: 0, rebuilt: 0 };
            const memStr = String(membershipNum).trim();
            if (!memStr) return { deleted: 0, rebuilt: 0 };
            try {
                const survivorLookup = await client.query(
                    `SELECT lifter_id FROM public.usaw_lifters WHERE membership_number::text = $1 LIMIT 1`,
                    [memStr]
                );
                if (survivorLookup.rows.length > 0) {
                    const survivorId = survivorLookup.rows[0].lifter_id;
                    const rebuildRes = await generateAthlete({ usaw_lifter_id: survivorId, _skipOrphanReconcile: true }, client);
                    console.log(`[ASSEMBLER] ♻️ Rebuilt /usaw/ shard for membership_number=${memStr} from surviving usaw_lifters.lifter_id=${survivorId}`);
                    return { deleted: 0, rebuilt: rebuildRes?.shards_written || 0 };
                }
                const deletedCount = deleteShardFile('usaw', memStr);
                if (deletedCount > 0) {
                    console.log(`[ASSEMBLER] 🗑️ Purged orphaned /usaw/ shard for membership_number=${memStr} (no surviving usaw_lifters row)`);
                }
                return { deleted: deletedCount, rebuilt: 0 };
            } catch (reconcileErr) {
                console.warn(`[ASSEMBLER] Could not reconcile membership_number=${memStr}: ${reconcileErr.message}`);
                return { deleted: 0, rebuilt: 0 };
            }
        };

        // Capture any prior membership_number stored in /internal/{shard}/{lifter_id}.json.gz BEFORE deleting/overwriting it
        const priorInternalLifterId = usaw_lifter_id || resolvedUsawId || null;
        const priorMembershipNumber = priorInternalLifterId ? readExistingInternalShardMembership(priorInternalLifterId) : null;

        const hasLiveProfile = Boolean(row.usaw_internal_id || row.prime_iwf_db_id || row.prime_owlcms_id);
        if (!hasLiveProfile) {
            let shardsDeleted = 0;
            let shardsRebuilt = 0;
            if (usaw_lifter_id) shardsDeleted += deleteShardFile('internal', usaw_lifter_id);
            if (iwf_id) shardsDeleted += deleteShardFile('iwf', iwf_id);
            if (owlcms_id) shardsDeleted += deleteShardFile('owlcms', owlcms_id);

            const membershipCandidates = new Set();
            if (priorMembershipNumber) membershipCandidates.add(priorMembershipNumber);
            if (usaw_id && String(usaw_id).trim() !== '' && String(usaw_id).trim() !== String(usaw_lifter_id || '').trim()) {
                membershipCandidates.add(String(usaw_id).trim());
            }
            for (const memCandidate of membershipCandidates) {
                const rec = await reconcileOrphanedUsawMembershipShard(memCandidate);
                shardsDeleted += rec.deleted;
                shardsRebuilt += rec.rebuilt;
            }

            return {
                success: true,
                shards_written: shardsRebuilt,
                shards_deleted: shardsDeleted,
                deleted: true,
                message: 'Lifter not found; stale shard(s) reconciled'
            };
        }
        const usawRes = row.usaw_results || [];
        const iwfRes = row.iwf_results || [];
        const owlcmsRes = (row.owlcms_results || []).map(r => {
            const parsedCat = parseOwlcmsCategory(r.category);
            return {
                ...r,
                age_category: parsedCat.age_category,
                weight_class: parsedCat.weight_class
            };
        });

        // Greedy detection: Find most recent non-null birth year and gender across history
        const birthYear = usawRes.find(r => r.birth_year)?.birth_year 
            || iwfRes.find(r => r.birth_year)?.birth_year
            || owlcmsRes.find(r => r.birth_year)?.birth_year;
            
        const gender = usawRes.find(r => r.gender)?.gender 
            || iwfRes.find(r => r.gender)?.gender
            || owlcmsRes.find(r => r.gender)?.gender;

        const latestUsaw = usawRes.find(r => r.date);
        const latestIwf = iwfRes.find(r => r.date);

        const usawProfiles = Array.isArray(row.usaw_profiles) ? row.usaw_profiles : [];
        const usawExternalLinks = buildUsawExternalLinks(usawProfiles, row);

        const externalLinks = [
            ...(row.iwf_profiles || []).map(p => ({ type: 'iwf', url: p.url })),
            ...usawExternalLinks
        ].filter(Boolean);

        const aliasPolicies = Array.isArray(row.alias_policies) ? row.alias_policies : [];
        const nameChangeReviews = Array.isArray(row.name_change_reviews) ? row.name_change_reviews : [];
        const nameOverrides = Array.isArray(row.name_overrides) ? row.name_overrides : [];
        const {
            canonicalDisplayName,
            canonicalScope,
            suppressedAlternateNorms,
            suppressedNames,
            manualFormerNames
        } = resolveClusterNamePolicy({ aliasPolicies, nameChangeReviews, nameOverrides });

        const latestIwfLifterName = iwfRes.find(r => r.lifter_name && r.lifter_name.trim())?.lifter_name?.trim() || null;
        const rawCanonicalIwfName = latestIwfLifterName || row.iwf_athlete_name;
        const canonicalIwfName = (
            canonicalDisplayName &&
            (canonicalScope === 'iwf' || (rawCanonicalIwfName && suppressedAlternateNorms.has(normalizeName(rawCanonicalIwfName))))
        ) ? canonicalDisplayName : rawCanonicalIwfName;

        const rawCanonicalOwlcmsName = row.owlcms_athlete_name;
        const canonicalOwlcmsName = rawCanonicalOwlcmsName
            ? (canonicalDisplayName || rawCanonicalOwlcmsName)
            : null;

        const athleteName = canonicalDisplayName || row.usaw_athlete_name || canonicalIwfName || canonicalOwlcmsName;

        const historicalNamesByShard = buildHistoricalNamesByShard({
            usawAthleteName: row.usaw_athlete_name,
            iwfAthleteName: rawCanonicalIwfName,
            owlcmsAthleteName: rawCanonicalOwlcmsName,
            usawResults: usawRes,
            iwfResults: iwfRes,
            owlcmsResults: owlcmsRes,
            owlcmsClusterNames: row.owlcms_cluster_names || [],
            nameChangeReviews,
            aliasPolicies,
            nameOverrides
        });
        const defaultShardType = row.usaw_athlete_name ? 'usaw' : (canonicalIwfName ? 'iwf' : 'owlcms');
        const historicalNames = historicalNamesByShard[defaultShardType] || [];

        const { countryCode, countryName } = resolveShardCountry({
            usawInternalId: row.usaw_internal_id,
            iwfCountryCode: row.iwf_country_code,
            iwfCountryName: row.iwf_country_name,
            owlcmsCountryCode: row.owlcms_country_code,
            iwfResults: iwfRes,
            owlcmsResults: owlcmsRes
        });

        const owlcmsMemberships = Array.isArray(row.owlcms_memberships) ? row.owlcms_memberships : [];
        const membershipFederationCode = owlcmsMemberships.find(m => m && m.federation_code)?.federation_code || null;
        const recentClub = (
            usawRes.find(r => r && r.club_name && String(r.club_name).trim())?.club_name?.trim()
            || owlcmsRes.find(r => r && r.club_name && String(r.club_name).trim())?.club_name?.trim()
            || null
        );

        const data = {
            id: usaw_id || row.prime_iwf_official_id || owlcms_id || usaw_lifter_id,
            internal_id: row.internal_id,
            linked_usaw_id: row.membership_number,
            linked_iwf_id: row.prime_iwf_official_id,
            iwf_lifter_id: row.prime_iwf_official_id,
            db_lifter_id: row.prime_iwf_db_id,
            linked_owlcms_id: row.prime_owlcms_id,
            memberships: owlcmsMemberships,
            membership_federation_code: membershipFederationCode,
            recent_club: recentClub,
            usaw_athlete_name: row.usaw_athlete_name,
            iwf_athlete_name: canonicalIwfName,
            owlcms_athlete_name: canonicalOwlcmsName,
            athlete_name: athleteName,
            birthYear,
            country_code: countryCode,
            country_name: countryName,
            gender: gender,
            historical_names: historicalNames,
            name_overrides: {
                canonical_display_name: canonicalDisplayName,
                suppressed_names: suppressedNames,
                manual_former_names: manualFormerNames.map(({ name, start_year, end_year, kind }) => ({
                    name,
                    start_year,
                    end_year,
                    kind
                }))
            },
            usaw_profiles: usawProfiles,
            external_links: externalLinks,
            usaw_results: row.usaw_results,
            iwf_results: row.iwf_results,
            owlcms_results: owlcmsRes,
            achievements: aggregateAchievements(row.usaw_rankings),
            population_percentiles: {
                usaw: getAthletePercentiles(row.usaw_results, gender, 'usaw', birthYear),
                iwf: getAthletePercentiles(row.iwf_results, gender, 'iwf', birthYear),
                owlcms: getAthletePercentiles(owlcmsRes, gender, 'owlcms', birthYear)
            },
            historical_stats: {
                usaw: getYearlySnapshots(row.usaw_results, gender, 'usaw', birthYear),
                iwf: getYearlySnapshots(row.iwf_results, gender, 'iwf', birthYear),
                owlcms: getYearlySnapshots(owlcmsRes, gender, 'owlcms', birthYear)
            }
        };

        const writeFile = (type, id) => {
            if (!id) return;
            const idStr = id.toString();
            const shard = idStr.slice(-2).padStart(2, '0');
            const dir = path.join(OUTPUT_DIR, type, shard);
            const file = path.join(dir, `${idStr}.json.gz`);
            try {
                if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                const shardData = {
                    ...data,
                    id: id,
                    historical_names: historicalNamesByShard[type] || historicalNames
                };
                const compressed = zlib.gzipSync(JSON.stringify(shardData));
                fs.writeFileSync(file, compressed);
                try { fs.chmodSync(file, 0o644); } catch {}
            } catch (writeErr) {
                console.warn(`[ASSEMBLER] Could not write shard to ${file}: ${writeErr.message}`);
            }
        };

        // Quad-Writer Shard generation using IDs collected in the query
        const shardIds = row.shard_ids || {};
        try {
            await detectAndStageShardConflicts(client, {
                usawProfiles,
                shardIds,
                hasManualUsawMerge: Boolean(row.has_manual_usaw_merge)
            });
        } catch (conflictErr) {
            console.warn(`[ASSEMBLER] Conflicting shard alert check failed (non-fatal): ${conflictErr.message}`);
        }
        if (shardIds.usaw_ids) shardIds.usaw_ids.forEach(id => writeFile('usaw', id));
        if (shardIds.iwf_ids) shardIds.iwf_ids.forEach(id => writeFile('iwf', id));
        if (shardIds.internal_ids) shardIds.internal_ids.forEach(id => writeFile('internal', id));
        if (shardIds.owlcms_ids) shardIds.owlcms_ids.forEach(id => writeFile('owlcms', id));

        // If this lifter's membership_number was cleared or changed since the last compile, reconcile the old /usaw/ shard
        let shardsDeleted = 0;
        let shardsRebuilt = 0;
        const currentUsawIds = new Set((shardIds.usaw_ids || []).map(id => String(id).trim()));
        if (priorMembershipNumber && !currentUsawIds.has(priorMembershipNumber)) {
            const rec = await reconcileOrphanedUsawMembershipShard(priorMembershipNumber);
            shardsDeleted += rec.deleted;
            shardsRebuilt += rec.rebuilt;
        }

        return {
            success: true,
            shards_written: (shardIds.usaw_ids?.length || 0) +
                            (shardIds.iwf_ids?.length || 0) +
                            (shardIds.internal_ids?.length || 0) +
                            (shardIds.owlcms_ids?.length || 0) +
                            shardsRebuilt,
            shards_deleted: shardsDeleted
        };

    } catch (err) {
        console.error(`[ASSEMBLER] Universal Fatal Error for USAW:${usaw_id || usaw_lifter_id}, IWF:${iwf_id}, OWLCMS:${owlcms_id}:`, err);
        return { success: false, error: err.message };
    } finally {
        if (!externalClient) await client.end();
    }
}

// ── Meet Shard Assembler ─────────────────────────────────────────────────────

const MEET_SHARD_SCHEMA_VERSION = '1.0';
const MAX_RAW_PAYLOAD_BYTES = 5 * 1024 * 1024; // 5 MB uncompressed guard for OWLCMS raw_payload

/**
 * Compute 2-digit shard directory from a meet identifier.
 * Numeric IDs: zero-padded to at least 2 chars, last 2 digits. Non-numeric: '00'.
 */
function getMeetShardId(meetId) {
    const s = String(meetId ?? '').trim();
    if (!/^\d+$/.test(s)) return '00';
    return s.padStart(2, '0').slice(-2);
}

/**
 * Write a gzip-compressed UTF-8 JSON meet shard to OUTPUT_DIR/meets/{federation}/{shardId}/{meetId}.json.gz.
 */
function writeMeetShardFile(federation, meetId, payload) {
    const idStr = String(meetId).trim();
    const shardId = getMeetShardId(idStr);
    const dir = path.join(OUTPUT_DIR, 'meets', federation, shardId);
    const file = path.join(dir, `${idStr}.json.gz`);

    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const compressed = zlib.gzipSync(JSON.stringify(payload));
    fs.writeFileSync(file, compressed);
    try { fs.chmodSync(file, 0o644); } catch {}
    return file;
}

/**
 * Assemble USAW meet shard payload.
 */
async function assembleUsawMeetPayload(meetId, client) {
    const meetQuery = `
        SELECT
            m.meet_id,
            m."Meet",
            m."Date",
            m."Level",
            m.city,
            m.state,
            m.address,
            m.street_address,
            m.zip_code,
            m.elevation_meters,
            m.latitude,
            m.longitude,
            m."URL",
            COALESCE(
                (
                    SELECT jsonb_agg(
                        jsonb_build_object(
                            'street_address', l.street_address,
                            'city', l.city,
                            'state', l.state,
                            'zip_code', l.zip_code,
                            'address', l.address,
                            'location_text', l.location_text
                        )
                        ORDER BY l.listing_id ASC
                    )
                    FROM public.usaw_meet_listings l
                    WHERE l.meet_id = m.meet_id
                ),
                '[]'::jsonb
            ) AS listings
        FROM public.usaw_meets m
        WHERE m.meet_id = $1
        LIMIT 1;
    `;
    const meetRes = await client.query(meetQuery, [meetId]);
    if (meetRes.rows.length === 0) return null;

    const resultsQuery = `
        SELECT
            r.result_id,
            r.meet_id,
            r.lifter_name,
            r.lifter_id,
            r.weight_class,
            r.best_snatch,
            r.best_cj,
            r.total,
            r.snatch_lift_1,
            r.snatch_lift_2,
            r.snatch_lift_3,
            r.cj_lift_1,
            r.cj_lift_2,
            r.cj_lift_3,
            r.body_weight_kg,
            r.gender,
            r.birth_year,
            r.age_category,
            r.competition_age,
            r.wso,
            r.club_name,
            r.qpoints,
            r.q_youth,
            r.q_masters,
            r.gamx_total,
            r.gamx_s,
            r.gamx_j,
            r.gamx_u,
            r.gamx_a,
            r.gamx_masters,
            r.gamx_sm,
            r.gamx_jm,
            jsonb_build_object('membership_number', ul.membership_number) AS lifters
        FROM public.usaw_meet_results r
        LEFT JOIN public.usaw_lifters ul ON r.lifter_id = ul.lifter_id
        WHERE r.meet_id = $1
        ORDER BY r.weight_class ASC NULLS LAST, r.result_id ASC;
    `;
    const resultsRes = await client.query(resultsQuery, [meetId]);
    const results = resultsRes.rows || [];
    const [{ linkedOwlcmsMeets, owlcmsSessions }, linkedFederationMeets] = await Promise.all([
        enrichResultsWithConfirmedOwlcms(
            client,
            'usaw',
            String(meetId),
            results,
            'lifter_id'
        ),
        fetchConfirmedConnectedMeets(client, 'usaw', String(meetId))
    ]);

    return {
        schema_version: MEET_SHARD_SCHEMA_VERSION,
        generated_at: new Date().toISOString(),
        meet: meetRes.rows[0],
        linked_owlcms_meets: linkedOwlcmsMeets,
        owlcms_sessions: owlcmsSessions,
        linked_federation_meets: linkedFederationMeets,
        results
    };
}

/**
 * Preserve raw local ISO-like timestamp strings (YYYY-MM-DDTHH:mm:ss) from OWLCMS
 * without Date/UTC conversion. Returns null for empty or missing values.
 */
function toRawLocalTimestamp(value) {
    if (value === null || value === undefined) return null;
    if (Array.isArray(value) && value.length >= 3) {
        const [year, month, day, hour = 0, minute = 0, second = 0] = value.map(Number);
        if ([year, month, day, hour, minute, second].every(Number.isFinite)) {
            const pad2 = n => String(Math.trunc(n)).padStart(2, '0');
            return `${String(Math.trunc(year)).padStart(4, '0')}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
        }
    }
    const str = String(value).trim();
    if (!str) return null;
    const match = str.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/);
    return match ? match[1] : str;
}

/**
 * Build a map keyed by String(owlcms_meet_id) -> session_name containing session
 * descriptor and timing metadata sourced from owlcms_meets.raw_payload.sessions.
 * Sessions are sorted chronologically across the FULL meet by competitionTime to
 * assign 1-based session_number, then filtered to only sessions referenced by at
 * least one enriched result in the shard.
 */
function buildOwlcmsSessionsMap(rawLinkRows, referencedSessionsByMeetId) {
    const out = {};
    if (!Array.isArray(rawLinkRows) || !referencedSessionsByMeetId || referencedSessionsByMeetId.size === 0) {
        return out;
    }

    for (const row of rawLinkRows) {
        const meetKey = String(row.owlcms_meet_id);
        const referenced = referencedSessionsByMeetId.get(meetKey);
        if (!referenced || referenced.size === 0) continue;
        if (!Array.isArray(row.owlcms_sessions) || row.owlcms_sessions.length === 0) continue;

        const validSessions = row.owlcms_sessions
            .filter(s => s && typeof s === 'object' && typeof s.name === 'string' && s.name.trim() !== '')
            .map(s => ({
                name: s.name,
                platform_name: (s.platformName !== undefined && s.platformName !== null && String(s.platformName).trim() !== '')
                    ? String(s.platformName).trim()
                    : null,
                weigh_in_time: toRawLocalTimestamp(s.weighInTime),
                competition_time: toRawLocalTimestamp(s.competitionTime),
                first_snatch_time: toRawLocalTimestamp(s.firstSnatchTime),
                last_cj_decision_time: toRawLocalTimestamp(s.lastCJDecisionTime)
            }));

        if (validSessions.length === 0) continue;

        validSessions.sort((a, b) => {
            const ta = a.competition_time;
            const tb = b.competition_time;
            if (ta && tb) {
                if (ta < tb) return -1;
                if (ta > tb) return 1;
            } else if (ta && !tb) {
                return -1;
            } else if (!ta && tb) {
                return 1;
            }
            if (a.name < b.name) return -1;
            if (a.name > b.name) return 1;
            return 0;
        });

        const meetSessions = {};
        validSessions.forEach((session, idx) => {
            if (!referenced.has(session.name)) return;
            meetSessions[session.name] = {
                session_number: idx + 1,
                platform_name: session.platform_name,
                weigh_in_time: session.weigh_in_time,
                competition_time: session.competition_time,
                first_snatch_time: session.first_snatch_time,
                last_cj_decision_time: session.last_cj_decision_time
            };
        });

        if (Object.keys(meetSessions).length > 0) {
            out[meetKey] = meetSessions;
        }
    }

    return out;
}

/**
 * Coerce a finite numeric value (or numeric string) to a JS number; otherwise null.
 */
function toNullableFiniteNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}

/**
 * Normalize an OWLCMS participations array (from owlcms_meet_results.participations
 * or raw_payload.participations fallback) to consistent objects with numeric ranks.
 */
function normalizeOwlcmsParticipations(rawParticipations) {
    if (!Array.isArray(rawParticipations)) return [];
    const out = [];
    for (const p of rawParticipations) {
        if (!p || typeof p !== 'object') continue;
        const categoryCode = typeof p.categoryCode === 'string' ? p.categoryCode.trim() : '';
        if (!categoryCode) continue;
        const entry = {
            categoryCode,
            totalRank: toNullableFiniteNumber(p.totalRank),
            snatchRank: toNullableFiniteNumber(p.snatchRank),
            cleanJerkRank: toNullableFiniteNumber(p.cleanJerkRank)
        };
        if (p.championshipType !== undefined) {
            entry.championshipType = p.championshipType === null ? null : String(p.championshipType);
        }
        if (p.teamMember !== undefined) {
            entry.teamMember = Boolean(p.teamMember);
        }
        out.push(entry);
    }
    return out;
}

/**
 * Attach optional read-only OWLCMS enrichment strictly from status = 'confirmed'
 * rows in public.cross_federation_meet_links. Never overwrites source USAW/IWF fields.
 */
async function enrichResultsWithConfirmedOwlcms(client, targetFederation, targetMeetId, results, lifterIdKey) {
    let linksRes;
    try {
        linksRes = await client.query(
            `SELECT
                l.source_meet_id::bigint AS owlcms_meet_id,
                m.meet_name,
                TO_CHAR(m.start_date, 'YYYY-MM-DD') AS start_date,
                TO_CHAR(m.end_date, 'YYYY-MM-DD') AS end_date,
                l.relationship_type,
                l.date_delta_days,
                l.exact_snatch_cj_matches,
                m.latitude,
                m.longitude,
                m.city,
                m.country,
                m.venue,
                m.host_country_code,
                m.raw_payload->'sessions' AS owlcms_sessions
             FROM public.cross_federation_meet_links l
             JOIN public.owlcms_meets m
               ON m.meet_id = l.source_meet_id::bigint
             WHERE l.source_federation = 'owlcms'
               AND l.target_federation = $1
               AND l.target_meet_id = $2
               AND l.status = 'confirmed'
             ORDER BY l.exact_snatch_cj_matches DESC, l.source_meet_id ASC`,
            [targetFederation, String(targetMeetId)]
        );
    } catch (err) {
        if (err && err.code === '42P01') {
            return { linkedOwlcmsMeets: [], owlcmsSessions: {} };
        }
        throw err;
    }

    const rawLinks = linksRes.rows || [];
    const linkedOwlcmsMeets = rawLinks.map(({ owlcms_sessions, ...rest }) => rest);
    if (rawLinks.length === 0 || !Array.isArray(results) || results.length === 0) {
        return { linkedOwlcmsMeets, owlcmsSessions: {} };
    }

    const owlcmsMeetIds = rawLinks.map(m => m.owlcms_meet_id);
    const aliasJoinCol = targetFederation === 'usaw' ? 'aa.usaw_lifter_id' : 'aa.iwf_db_lifter_id';

    const enrichRes = await client.query(
        `SELECT
            ${aliasJoinCol}::text AS target_lifter_id,
            omr.meet_id AS owlcms_meet_id,
            omr.result_id AS owlcms_result_id,
            omr.best_snatch AS owlcms_best_snatch,
            omr.best_cj AS owlcms_best_cj,
            omr.snatch_1_time,
            omr.snatch_2_time,
            omr.snatch_3_time,
            omr.cj_1_time,
            omr.cj_2_time,
            omr.cj_3_time,
            omr.session_name,
            omr.lot_number,
            omr.start_number,
            omr.body_weight_kg,
            omr.scale_weight_kg,
            omr.category,
            omr.participations,
            omr.raw_payload,
            TO_CHAR(ol.exact_birth_date, 'YYYY-MM-DD') AS exact_birth_date
         FROM public.owlcms_meet_results omr
         JOIN public.owlcms_lifters ol
           ON ol.lifter_id = omr.lifter_id
         JOIN public.athlete_aliases aa
           ON ${aliasJoinCol} IS NOT NULL
          AND (aa.owlcms_lifter_id = omr.lifter_id OR aa.owlcms_lifter_id_2 = omr.lifter_id)
         WHERE omr.meet_id = ANY($1::bigint[])`,
        [owlcmsMeetIds]
    );

    const byTargetLifter = new Map();
    for (const row of (enrichRes.rows || [])) {
        const key = String(row.target_lifter_id);
        if (!byTargetLifter.has(key)) byTargetLifter.set(key, []);
        byTargetLifter.get(key).push(row);
    }

    const progressionKeyRe = /^(snatch|cleanJerk)[123](Declaration|Change1|Change2|ActualLift|LiftTime|Time)$/;
    const referencedSessionsByMeetId = new Map();

    for (const result of results) {
        const candidates = byTargetLifter.get(String(result[lifterIdKey]));
        if (!candidates || candidates.length === 0) continue;

        const rSnatch = parseFloat(result.best_snatch);
        const rCj = parseFloat(result.best_cj);
        const matched = candidates.find(c =>
            Number.isFinite(rSnatch) &&
            Number.isFinite(rCj) &&
            Number(c.owlcms_best_snatch) === rSnatch &&
            Number(c.owlcms_best_cj) === rCj
        );

        if (matched) {
            const rp = (matched.raw_payload && typeof matched.raw_payload === 'object') ? matched.raw_payload : null;
            let attemptProgression = null;
            if (rp) {
                const extracted = {};
                for (const [k, v] of Object.entries(rp)) {
                    if (progressionKeyRe.test(k) && v !== null && v !== undefined) {
                        extracted[k] = v;
                    }
                }
                if (Object.keys(extracted).length > 0) {
                    attemptProgression = extracted;
                }
            }

            const parsedBodyWeight = (matched.body_weight_kg !== null && matched.body_weight_kg !== undefined)
                ? Number(matched.body_weight_kg)
                : null;

            result.owlcms_enrichment = {
                owlcms_meet_id: matched.owlcms_meet_id,
                owlcms_result_id: matched.owlcms_result_id,
                snatch_1_time: matched.snatch_1_time,
                snatch_2_time: matched.snatch_2_time,
                snatch_3_time: matched.snatch_3_time,
                cj_1_time: matched.cj_1_time,
                cj_2_time: matched.cj_2_time,
                cj_3_time: matched.cj_3_time,
                session_name: matched.session_name,
                lot_number: matched.lot_number,
                start_number: matched.start_number,
                body_weight_kg: (parsedBodyWeight !== null && Number.isFinite(parsedBodyWeight)) ? parsedBodyWeight : null,
                scale_weight_kg: matched.scale_weight_kg,
                exact_birth_date: matched.exact_birth_date,
                entry_total: rp ? (rp.entryTotal ?? rp.entry_total ?? null) : null,
                category: (typeof matched.category === 'string' && matched.category.trim() !== '') ? matched.category.trim() : null,
                participations: normalizeOwlcmsParticipations(matched.participations ?? rp?.participations),
                attempt_progression: attemptProgression
            };

            if (typeof matched.session_name === 'string' && matched.session_name.trim() !== '') {
                const meetKey = String(matched.owlcms_meet_id);
                if (!referencedSessionsByMeetId.has(meetKey)) {
                    referencedSessionsByMeetId.set(meetKey, new Set());
                }
                referencedSessionsByMeetId.get(meetKey).add(matched.session_name);
            }
        }
    }

    const owlcmsSessions = buildOwlcmsSessionsMap(rawLinks, referencedSessionsByMeetId);
    return { linkedOwlcmsMeets, owlcmsSessions };
}

/**
 * Fetch confirmed connected cross-federation meets symmetrically via WITH RECURSIVE
 * over status = 'confirmed' rows in public.cross_federation_meet_links.
 * Enables transitive links (e.g., iwf:705 <-> owlcms:4 <-> usaw:7496).
 */
async function fetchConfirmedConnectedMeets(client, seedFederation, seedMeetId) {
    try {
        const res = await client.query(
            `WITH RECURSIVE edges AS (
                SELECT
                    source_federation AS fed_a,
                    source_meet_id AS id_a,
                    target_federation AS fed_b,
                    target_meet_id AS id_b,
                    relationship_type,
                    date_delta_days,
                    exact_snatch_cj_matches
                FROM public.cross_federation_meet_links
                WHERE status = 'confirmed'
                UNION ALL
                SELECT
                    target_federation AS fed_a,
                    target_meet_id AS id_a,
                    source_federation AS fed_b,
                    source_meet_id AS id_b,
                    relationship_type,
                    CASE WHEN date_delta_days IS NOT NULL THEN -date_delta_days ELSE NULL END AS date_delta_days,
                    exact_snatch_cj_matches
                FROM public.cross_federation_meet_links
                WHERE status = 'confirmed'
            ),
            walk AS (
                SELECT
                    e.fed_b AS federation,
                    e.id_b AS meet_id,
                    e.relationship_type,
                    e.date_delta_days,
                    e.exact_snatch_cj_matches,
                    1 AS hop_distance,
                    ARRAY[$1::text || ':' || $2::text, e.fed_b || ':' || e.id_b] AS visited
                FROM edges e
                WHERE e.fed_a = $1
                  AND e.id_a = $2

                UNION ALL

                SELECT
                    e.fed_b AS federation,
                    e.id_b AS meet_id,
                    e.relationship_type,
                    e.date_delta_days,
                    e.exact_snatch_cj_matches,
                    w.hop_distance + 1 AS hop_distance,
                    w.visited || (e.fed_b || ':' || e.id_b)
                FROM walk w
                JOIN edges e
                  ON e.fed_a = w.federation
                 AND e.id_a = w.meet_id
                WHERE w.hop_distance < 4
                  AND NOT ((e.fed_b || ':' || e.id_b) = ANY(w.visited))
            ),
            best_paths AS (
                SELECT DISTINCT ON (federation, meet_id)
                    federation,
                    meet_id,
                    relationship_type,
                    date_delta_days,
                    exact_snatch_cj_matches,
                    hop_distance
                FROM walk
                WHERE NOT (federation = $1 AND meet_id = $2)
                ORDER BY federation, meet_id, hop_distance ASC, exact_snatch_cj_matches DESC
            )
            SELECT
                bp.federation,
                bp.meet_id,
                CASE
                    WHEN bp.federation = 'owlcms' THEN om.meet_name
                    WHEN bp.federation = 'usaw' THEN um."Meet"
                    WHEN bp.federation = 'iwf' THEN im.meet
                    ELSE NULL
                END AS meet_name,
                CASE
                    WHEN bp.federation = 'owlcms' THEN TO_CHAR(om.start_date, 'YYYY-MM-DD')
                    WHEN bp.federation = 'usaw' THEN TO_CHAR(um."Date", 'YYYY-MM-DD')
                    WHEN bp.federation = 'iwf' THEN COALESCE(TO_CHAR(im.date_iso, 'YYYY-MM-DD'), im.date)
                    ELSE NULL
                END AS start_date,
                bp.relationship_type,
                bp.date_delta_days,
                bp.exact_snatch_cj_matches,
                bp.hop_distance
             FROM best_paths bp
             LEFT JOIN public.owlcms_meets om
               ON bp.federation = 'owlcms'
              AND om.meet_id::text = bp.meet_id
             LEFT JOIN public.usaw_meets um
               ON bp.federation = 'usaw'
              AND um.meet_id::text = bp.meet_id
             LEFT JOIN public.iwf_meets im
               ON bp.federation = 'iwf'
              AND im.iwf_meet_id = bp.meet_id
             ORDER BY bp.hop_distance ASC, bp.exact_snatch_cj_matches DESC, bp.federation ASC, bp.meet_id ASC`,
            [String(seedFederation), String(seedMeetId)]
        );
        return res.rows || [];
    } catch (err) {
        if (err && err.code === '42P01') {
            return [];
        }
        throw err;
    }
}

/**
 * Assemble IWF meet shard payload. Accepts either iwf_meet_id (preferred) or db_meet_id.
 */
async function assembleIwfMeetPayload(meetIdentifier, client, isDbMeetId = false) {
    const meetQuery = isDbMeetId
        ? `SELECT iwf_meet_id, db_meet_id, meet, date, level, url, results FROM public.iwf_meets WHERE db_meet_id = $1 LIMIT 1`
        : `SELECT iwf_meet_id, db_meet_id, meet, date, level, url, results FROM public.iwf_meets WHERE iwf_meet_id = $1 LIMIT 1`;

    const meetRes = await client.query(meetQuery, [isDbMeetId ? parseInt(meetIdentifier, 10) : String(meetIdentifier)]);
    if (meetRes.rows.length === 0) return null;

    const meetRow = meetRes.rows[0];
    const [locRes, resultsRes] = await Promise.all([
        client.query(
            `SELECT * FROM public.iwf_meet_locations WHERE iwf_meet_id = $1 ORDER BY db_location_id ASC`,
            [meetRow.iwf_meet_id]
        ),
        client.query(
            `SELECT
                r.db_result_id,
                r.db_lifter_id,
                r.db_meet_id,
                r.meet_name,
                r.date,
                r.lifter_name,
                r.weight_class,
                r.best_snatch,
                r.best_cj,
                r.total,
                r.snatch_lift_1,
                r.snatch_lift_2,
                r.snatch_lift_3,
                r.cj_lift_1,
                r.cj_lift_2,
                r.cj_lift_3,
                r.body_weight_kg,
                r.gender,
                r.age_category,
                r.competition_age,
                r.birth_year,
                r.country_code,
                r.country_name,
                r.competition_group,
                r.rank,
                r.qpoints,
                r.q_youth,
                r.q_masters,
                r.gamx_total,
                r.gamx_s,
                r.gamx_j,
                r.gamx_u,
                r.gamx_a,
                r.gamx_masters,
                r.gamx_sm,
                r.gamx_jm,
                r.best_snatch_ytd,
                r.best_cj_ytd,
                r.best_total_ytd,
                r.snatch_successful_attempts,
                r.cj_successful_attempts,
                r.total_successful_attempts,
                r.bounce_back_snatch_2,
                r.bounce_back_snatch_3,
                r.bounce_back_cj_2,
                r.bounce_back_cj_3,
                r.manual_override,
                r.created_at,
                r.updated_at,
                jsonb_build_object('iwf_lifter_id', il.iwf_lifter_id) AS iwf_lifters
             FROM public.iwf_meet_results r
             LEFT JOIN public.iwf_lifters il ON r.db_lifter_id = il.db_lifter_id
             WHERE r.db_meet_id = $1
             ORDER BY r.weight_class ASC NULLS LAST, r.rank ASC NULLS LAST, r.db_result_id ASC`,
            [meetRow.db_meet_id]
        )
    ]);

    const iwfResults = resultsRes.rows || [];
    const [{ linkedOwlcmsMeets, owlcmsSessions }, linkedFederationMeets] = await Promise.all([
        enrichResultsWithConfirmedOwlcms(
            client,
            'iwf',
            String(meetRow.iwf_meet_id),
            iwfResults,
            'db_lifter_id'
        ),
        fetchConfirmedConnectedMeets(client, 'iwf', String(meetRow.iwf_meet_id))
    ]);

    return {
        canonicalMeetId: meetRow.iwf_meet_id,
        payload: {
            schema_version: MEET_SHARD_SCHEMA_VERSION,
            generated_at: new Date().toISOString(),
            meet: meetRow,
            locations: locRes.rows || [],
            linked_owlcms_meets: linkedOwlcmsMeets,
            owlcms_sessions: owlcmsSessions,
            linked_federation_meets: linkedFederationMeets,
            results: iwfResults
        }
    };
}

/**
 * Resolve Point-in-Time federation_details (canonical name, short code, country code,
 * level, historical_sanction, and governance apex/continental/parent) for an OWLCMS meet.
 */
async function resolveOwlcmsFederationDetails(federationId, startDate, client) {
    if (!federationId) return null;

    const fedRes = await client.query(
        `SELECT id, canonical_name, short_code, country_code, level, parent_federation_id, is_verified
         FROM public.federation_registry
         WHERE id = $1
         LIMIT 1`,
        [federationId]
    );
    if (fedRes.rows.length === 0) return null;
    const fed = fedRes.rows[0];
    const asOfDate = startDate ? new Date(startDate).toISOString().slice(0, 10) : null;

    const [locRes, hqRes, lineageRes] = await Promise.all([
        client.query(
            `SELECT language_code, full_name, acronym, name_type, valid_from, valid_until
             FROM public.federation_localizations
             WHERE federation_id = $1
               AND ($2::date IS NULL OR ((valid_from IS NULL OR valid_from <= $2::date) AND (valid_until IS NULL OR valid_until >= $2::date)))
             ORDER BY CASE name_type WHEN 'primary' THEN 0 WHEN 'official_translation' THEN 1 WHEN 'historical' THEN 2 ELSE 3 END, full_name ASC`,
            [federationId, asOfDate]
        ),
        client.query(
            `SELECT city, country_code, valid_from, valid_until, is_current
             FROM public.federation_headquarters
             WHERE federation_id = $1
               AND ($2::date IS NULL OR ((valid_from IS NULL OR valid_from <= $2::date) AND (valid_until IS NULL OR valid_until >= $2::date)))
             ORDER BY is_current DESC, valid_from DESC NULLS LAST`,
            [federationId, asOfDate]
        ),
        client.query(
            `WITH RECURSIVE walk AS (
                SELECT 1 AS depth, fa.parent_id, fa.relationship_type, fa.is_verified,
                       ARRAY[fa.child_id, fa.parent_id] AS visited
                FROM public.federation_affiliations fa
                WHERE fa.child_id = $1
                  AND fa.is_active = true
                  AND ($2::date IS NULL OR ((fa.effective_start IS NULL OR fa.effective_start <= $2::date) AND (fa.effective_end IS NULL OR fa.effective_end >= $2::date)))
                UNION ALL
                SELECT w.depth + 1, fa.parent_id, fa.relationship_type, fa.is_verified,
                       w.visited || fa.parent_id
                FROM walk w
                JOIN public.federation_affiliations fa ON fa.child_id = w.parent_id
                WHERE w.depth < 6
                  AND NOT fa.parent_id = ANY(w.visited)
                  AND fa.is_active = true
                  AND ($2::date IS NULL OR ((fa.effective_start IS NULL OR fa.effective_start <= $2::date) AND (fa.effective_end IS NULL OR fa.effective_end >= $2::date)))
            )
            SELECT w.depth, w.relationship_type, w.is_verified,
                   f.id, f.canonical_name, f.short_code, f.country_code, f.level
            FROM walk w
            JOIN public.federation_registry f ON f.id = w.parent_id
            ORDER BY w.depth ASC, f.canonical_name ASC`,
            [federationId, asOfDate]
        )
    ]);

    const hops = lineageRes.rows || [];
    const primaryLoc = locRes.rows.find(l => l.name_type === 'primary') || locRes.rows[0] || null;
    const apex = hops.find(h => h.level === 'global_international' || h.level === 'international') || null;
    const continental = hops.find(h => h.level === 'continental') || null;
    const parent = hops.find(h => h.depth === 1 && h.relationship_type === 'regional_subdivision')
        || hops.find(h => h.depth === 1)
        || null;

    return {
        id: fed.id,
        canonical_name: fed.canonical_name,
        short_code: fed.short_code,
        country_code: fed.country_code,
        level: fed.level,
        is_verified: fed.is_verified,
        historical_sanction: {
            as_of_date: asOfDate,
            name: primaryLoc ? primaryLoc.full_name : fed.canonical_name,
            short_code: (primaryLoc && primaryLoc.acronym) ? primaryLoc.acronym : fed.short_code,
            localizations: locRes.rows,
            headquarters: hqRes.rows[0] || null
        },
        governance: {
            apex: apex ? { id: apex.id, canonical_name: apex.canonical_name, short_code: apex.short_code, level: apex.level } : null,
            continental: continental ? { id: continental.id, canonical_name: continental.canonical_name, short_code: continental.short_code, level: continental.level } : null,
            parent: parent ? { id: parent.id, canonical_name: parent.canonical_name, short_code: parent.short_code, level: parent.level, relationship_type: parent.relationship_type } : null,
            hops
        }
    };
}

/**
 * Assemble OWLCMS meet shard payload.
 */
async function assembleOwlcmsMeetPayload(meetId, client) {
    const meetRes = await client.query(
        `SELECT
            m.meet_id,
            m.meet_name,
            m.start_date,
            m.end_date,
            m.city,
            m.country,
            m.organizer,
            m.federation_id,
            m.organizer_federation_id,
            m.competition_scope,
            m.venue,
            m.latitude,
            m.longitude,
            m.host_country_code,
            m.format_version,
            m.raw_payload,
            fr.canonical_name AS federation_name,
            fr.short_code AS federation_short_code
         FROM public.owlcms_meets m
         LEFT JOIN public.federation_registry fr ON m.federation_id = fr.id
         WHERE m.meet_id = $1
         LIMIT 1`,
        [meetId]
    );
    if (meetRes.rows.length === 0) return null;

    const m = meetRes.rows[0];
    const [federationDetails, resultsRes] = await Promise.all([
        resolveOwlcmsFederationDetails(m.federation_id, m.start_date, client),
        client.query(
            `WITH RECURSIVE meet_lifters AS (
                SELECT DISTINCT lifter_id AS seed_lifter_id
                FROM public.owlcms_meet_results
                WHERE meet_id = $1 AND lifter_id IS NOT NULL
             ),
             connected AS (
                SELECT ml.seed_lifter_id,
                       aa.id AS alias_id,
                       aa.usaw_lifter_id,
                       aa.iwf_db_lifter_id,
                       aa.iwf_db_lifter_id_2,
                       aa.owlcms_lifter_id,
                       aa.owlcms_lifter_id_2
                FROM meet_lifters ml
                JOIN public.athlete_aliases aa
                  ON aa.owlcms_lifter_id = ml.seed_lifter_id
                  OR aa.owlcms_lifter_id_2 = ml.seed_lifter_id
                UNION
                SELECT c.seed_lifter_id,
                       aa.id AS alias_id,
                       aa.usaw_lifter_id,
                       aa.iwf_db_lifter_id,
                       aa.iwf_db_lifter_id_2,
                       aa.owlcms_lifter_id,
                       aa.owlcms_lifter_id_2
                FROM connected c
                JOIN public.athlete_aliases aa
                  ON (aa.usaw_lifter_id IS NOT NULL AND aa.usaw_lifter_id = c.usaw_lifter_id)
                  OR (aa.iwf_db_lifter_id IS NOT NULL AND aa.iwf_db_lifter_id IN (c.iwf_db_lifter_id, c.iwf_db_lifter_id_2))
                  OR (aa.iwf_db_lifter_id_2 IS NOT NULL AND aa.iwf_db_lifter_id_2 IN (c.iwf_db_lifter_id, c.iwf_db_lifter_id_2))
                  OR (aa.owlcms_lifter_id IS NOT NULL AND aa.owlcms_lifter_id IN (c.owlcms_lifter_id, c.owlcms_lifter_id_2))
                  OR (aa.owlcms_lifter_id_2 IS NOT NULL AND aa.owlcms_lifter_id_2 IN (c.owlcms_lifter_id, c.owlcms_lifter_id_2))
             ),
             alias_flags AS (
                SELECT seed_lifter_id,
                       bool_or(usaw_lifter_id IS NOT NULL) AS has_usaw_alias,
                       bool_or(iwf_db_lifter_id IS NOT NULL OR iwf_db_lifter_id_2 IS NOT NULL) AS has_iwf_alias
                FROM connected
                GROUP BY seed_lifter_id
             )
             SELECT
                r.*,
                jsonb_build_object(
                    'lifter_id', ol.lifter_id,
                    'athlete_name', ol.athlete_name,
                    'first_name', ol.first_name,
                    'last_name', ol.last_name,
                    'gender', ol.gender,
                    'birth_year', ol.birth_year,
                    'exact_birth_date', ol.exact_birth_date,
                    'country_code', ol.country_code,
                    'club_name', ol.club_name,
                    'membership_number', ol.membership_number
                ) AS lifter,
                COALESCE(af.has_usaw_alias, false) AS has_usaw_alias,
                COALESCE(af.has_iwf_alias, false) AS has_iwf_alias
             FROM public.owlcms_meet_results r
             JOIN public.owlcms_lifters ol ON r.lifter_id = ol.lifter_id
             LEFT JOIN alias_flags af ON af.seed_lifter_id = r.lifter_id
             WHERE r.meet_id = $1
             ORDER BY r.category ASC NULLS LAST, r.total DESC NULLS LAST, r.result_id ASC`,
            [meetId]
        )
    ]);

    const rawResults = resultsRes.rows || [];
    const clubs = new Set();
    const sessions = new Set();
    const categories = new Set();
    let totalAttempts = 0;
    let successfulAttempts = 0;

    const enrichedResults = rawResults.map(row => {
        const { has_usaw_alias, has_iwf_alias, lifter, ...resultFields } = row;
        const l = lifter || {};
        if (l.club_name) clubs.add(l.club_name);
        if (row.session_name) sessions.add(row.session_name);
        if (row.category) categories.add(row.category);

        const attempts = [row.snatch_1, row.snatch_2, row.snatch_3, row.cj_1, row.cj_2, row.cj_3];
        for (const a of attempts) {
            if (a !== null && a !== undefined && Number(a) !== 0) {
                totalAttempts++;
                if (Number(a) > 0) successfulAttempts++;
            }
        }

        const linkedFederation = has_usaw_alias ? 'USAW' : (has_iwf_alias ? 'IWF' : null);

        return {
            ...resultFields,
            lifter: l,
            athlete_name: l.athlete_name || null,
            first_name: l.first_name || null,
            last_name: l.last_name || null,
            gender: row.gender || l.gender || null,
            birth_year: row.birth_year || l.birth_year || null,
            club_name: l.club_name || null,
            country_code: row.country_code || l.country_code || null,
            membership_number: l.membership_number || null,
            profile_url: `/athlete/owlcms/${row.lifter_id}`,
            linked_federation: linkedFederation
        };
    });

    // Guard against oversized raw_payload (> 5 MB uncompressed)
    let rawPayload = m.raw_payload || null;
    if (rawPayload) {
        const rawSize = Buffer.byteLength(JSON.stringify(rawPayload), 'utf8');
        if (rawSize > MAX_RAW_PAYLOAD_BYTES && typeof rawPayload === 'object') {
            const { athletes, competitors, ...metaOnly } = rawPayload;
            rawPayload = metaOnly;
        }
    }

    const summary = {
        total_athletes: enrichedResults.length,
        total_clubs: clubs.size,
        total_attempts: totalAttempts,
        successful_attempts: successfulAttempts,
        success_rate: totalAttempts > 0 ? Math.round((successfulAttempts / totalAttempts) * 1000) / 10 : 0,
        sessions: Array.from(sessions),
        categories: Array.from(categories)
    };

    const linkedFederationMeets = await fetchConfirmedConnectedMeets(client, 'owlcms', String(meetId));

    return {
        schema_version: MEET_SHARD_SCHEMA_VERSION,
        generated_at: new Date().toISOString(),
        success: true,
        meet: {
            meet_id: m.meet_id,
            meet_name: m.meet_name,
            start_date: m.start_date,
            end_date: m.end_date,
            city: m.city,
            country: m.country,
            organizer: m.organizer,
            federation: (federationDetails && federationDetails.short_code) || m.federation_short_code || m.federation_name || null,
            federation_id: m.federation_id,
            organizer_federation_id: m.organizer_federation_id,
            competition_scope: m.competition_scope,
            federation_details: federationDetails,
            venue: m.venue,
            latitude: m.latitude,
            longitude: m.longitude,
            host_country_code: m.host_country_code,
            format_version: m.format_version,
            raw_payload: rawPayload,
            summary
        },
        linked_federation_meets: linkedFederationMeets,
        results: enrichedResults
    };
}

/**
 * Generate and write a static .json.gz meet shard for USAW, IWF, or OWLCMS.
 *
 * @param {Object} params
 * @param {'usaw'|'iwf'|'owlcms'} params.federation
 * @param {string|number} params.meet_id - Canonical meet ID (iwf_meet_id for IWF unless is_db_meet_id=true)
 * @param {boolean} [params.is_db_meet_id=false] - When true for IWF, resolves iwf_meet_id from db_meet_id
 * @param {Object|null} [externalClient=null] - Optional pg Client/PoolClient
 */
async function generateMeet(params, externalClient = null) {
    const federation = String(params?.federation || '').trim().toLowerCase();
    const meetId = params?.meet_id ?? params?.meetId;
    const isDbMeetId = Boolean(params?.is_db_meet_id);

    if (!['usaw', 'iwf', 'owlcms'].includes(federation)) {
        return { success: false, error: `Unsupported federation "${federation}". Expected usaw, iwf, or owlcms.` };
    }
    if (meetId === null || meetId === undefined || String(meetId).trim() === '') {
        return { success: false, error: 'meet_id is required.' };
    }

    const client = externalClient || new Client(clientConfig);
    if (!externalClient) await client.connect();

    try {
        let canonicalMeetId = String(meetId).trim();
        let payload = null;

        if (federation === 'usaw') {
            payload = await assembleUsawMeetPayload(parseInt(canonicalMeetId, 10), client);
        } else if (federation === 'iwf') {
            const assembled = await assembleIwfMeetPayload(canonicalMeetId, client, isDbMeetId);
            if (assembled) {
                canonicalMeetId = String(assembled.canonicalMeetId);
                payload = assembled.payload;
            }
        } else if (federation === 'owlcms') {
            payload = await assembleOwlcmsMeetPayload(parseInt(canonicalMeetId, 10), client);
        }

        if (!payload) {
            return { success: false, error: `Meet not found (${federation}:${meetId})` };
        }

        const filePath = writeMeetShardFile(federation, canonicalMeetId, payload);
        return {
            success: true,
            federation,
            meet_id: canonicalMeetId,
            shard_id: getMeetShardId(canonicalMeetId),
            file_path: filePath,
            result_count: payload.results?.length || 0
        };
    } catch (err) {
        console.error(`[ASSEMBLER] Meet Shard Error (${federation}:${meetId}):`, err);
        return { success: false, error: err.message };
    } finally {
        if (!externalClient) await client.end();
    }
}

module.exports = {
    generateAthlete,
    generateMeet,
    getMeetShardId,
    buildUsawExternalLinks,
    detectAndStageShardConflicts,
    parseResultDateToIso,
    resolveShardCountry,
    resolveClusterNamePolicy,
    buildHistoricalNamesByShard,
    parseOwlcmsCategory,
    buildOwlcmsSessionsMap,
    enrichResultsWithConfirmedOwlcms
};
