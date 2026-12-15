/**
 * IWF Lifter Manager Module
 *
 * Manages International Weightlifting Federation (IWF) athlete records in the database.
 * Handles finding existing lifters and creating new ones based on name + country matching.
 *
 * Key Features:
 * - Name normalization (uppercase, trim whitespace)
 * - Country matching for unique identification
 * - New lifter creation with biographical data
 * - Prevents duplicate lifters
 *
 * @module iwf-lifter-manager
 */

const config = require('./iwf-config');

// ============================================================================
// NORMALIZATION FUNCTIONS
// ============================================================================

/**
 * Map country codes to full country names
 * Covers most common IWF competing nations
 *
 * @param {string} code - 3-letter country code (USA, CHN, GBR, etc.)
 * @returns {string|null} - Full country name or null if not found
 */
function mapCountryCodeToName(code) {
    const countryMap = {
        // European countries
        'ALB': 'Albania',
        'AND': 'Andorra',
        'ARM': 'Armenia',
        'AUT': 'Austria',
        'AZE': 'Azerbaijan',
        'BEL': 'Belgium',
        'BIH': 'Bosnia and Herzegovina',
        'BUL': 'Bulgaria',
        'CRO': 'Croatia',
        'CYP': 'Cyprus',
        'CZE': 'Czech Republic',
        'DEN': 'Denmark',
        'EST': 'Estonia',
        'FIN': 'Finland',
        'FRA': 'France',
        'GEO': 'Georgia',
        'GER': 'Germany',
        'GRE': 'Greece',
        'GBR': 'United Kingdom',
        'HUN': 'Hungary',
        'ISL': 'Iceland',
        'IRL': 'Ireland',
        'ITA': 'Italy',
        'KOS': 'Kosovo',
        'LAT': 'Latvia',
        'LIE': 'Liechtenstein',
        'LTU': 'Lithuania',
        'LUX': 'Luxembourg',
        'MDA': 'Moldova',
        'MON': 'Monaco',
        'MNE': 'Montenegro',
        'NED': 'Netherlands',
        'NOR': 'Norway',
        'POL': 'Poland',
        'POR': 'Portugal',
        'ROU': 'Romania',
        'RUS': 'Russia',
        'SMR': 'San Marino',
        'SRB': 'Serbia',
        'SVK': 'Slovakia',
        'SVN': 'Slovenia',
        'ESP': 'Spain',
        'SWE': 'Sweden',
        'SUI': 'Switzerland',
        'TUR': 'Turkey',
        'UKR': 'Ukraine',

        // Asian countries
        'AFG': 'Afghanistan',
        'BAN': 'Bangladesh',
        'CAM': 'Cambodia',
        'CHN': 'China',
        'HKG': 'Hong Kong',
        'IND': 'India',
        'IDN': 'Indonesia',
        'IRN': 'Iran',
        'JPN': 'Japan',
        'JOR': 'Jordan',
        'KAZ': 'Kazakhstan',
        'KOR': 'South Korea',
        'KWT': 'Kuwait',
        'KGZ': 'Kyrgyzstan',
        'LAO': 'Laos',
        'LBN': 'Lebanon',
        'MAS': 'Malaysia',
        'MGL': 'Mongolia',
        'MYA': 'Myanmar',
        'NEP': 'Nepal',
        'PAK': 'Pakistan',
        'PHI': 'Philippines',
        'QAT': 'Qatar',
        'SGP': 'Singapore',
        'THA': 'Thailand',
        'TJK': 'Tajikistan',
        'TPE': 'Taiwan',
        'TKM': 'Turkmenistan',
        'UZB': 'Uzbekistan',
        'VIE': 'Vietnam',

        // Americas
        'ARG': 'Argentina',
        'BAR': 'Barbados',
        'BRA': 'Brazil',
        'CAN': 'Canada',
        'CHI': 'Chile',
        'COL': 'Colombia',
        'CRC': 'Costa Rica',
        'CUB': 'Cuba',
        'DOM': 'Dominican Republic',
        'ECU': 'Ecuador',
        'SLV': 'El Salvador',
        'GUA': 'Guatemala',
        'HAI': 'Haiti',
        'HND': 'Honduras',
        'JAM': 'Jamaica',
        'MEX': 'Mexico',
        'PAN': 'Panama',
        'PAR': 'Paraguay',
        'PER': 'Peru',
        'PUR': 'Puerto Rico',
        'URU': 'Uruguay',
        'USA': 'United States',
        'VEN': 'Venezuela',

        // Oceania
        'AUS': 'Australia',
        'FIJ': 'Fiji',
        'NZL': 'New Zealand',
        'PNG': 'Papua New Guinea',
        'SAM': 'Samoa',
        'TON': 'Tonga',

        // Africa
        'ALG': 'Algeria',
        'ANG': 'Angola',
        'BOT': 'Botswana',
        'BWA': 'Botswana',
        'CMR': 'Cameroon',
        'EGY': 'Egypt',
        'ETH': 'Ethiopia',
        'GHA': 'Ghana',
        'KEN': 'Kenya',
        'LIB': 'Libya',
        'MAR': 'Morocco',
        'MRI': 'Mauritius',
        'MOZ': 'Mozambique',
        'NAM': 'Namibia',
        'NGA': 'Nigeria',
        'RWA': 'Rwanda',
        'RSA': 'South Africa',
        'SUD': 'Sudan',
        'TAN': 'Tanzania',
        'TUN': 'Tunisia',
        'UGA': 'Uganda',
        'ZIM': 'Zimbabwe',

        // Special/Neutral codes
        'VAN': 'Vanuatu',
        'AIN': 'Individual Neutral Athletes',
        'WRT': 'Weightlifting Refugee Team',
        'ISR': 'Israel',
        'KUW': 'Kuwait',
        'MLT': 'Malta',
        'INA': 'Indonesia',
        'BRN': 'Bahrain',
        'UAE': 'United Arab Emirates',
        'TGA': 'Tonga',
        'PRK': 'North Korea',
        'PLE': 'Palestine',
        'NMI': 'Northern Mariana Islands',
        'NGR': 'Nigeria',
        'KSA': 'Saudi Arabia',
        'IRI': 'Iran',
        'ARU': 'Aruba',
        'ASA': 'American Samoa',
        'BDI': 'Burundi',
        'BLR': 'Belarus',
        'BOL': 'Bolivia',
        'BRU': 'Brunei',
        'CGO': 'Republic of the Congo',
        'COD': 'Democratic Republic of the Congo',
        'COK': 'Cook Islands',
        'COM': 'Comoros',
        'CPV': 'Cape Verde',
        'CUR': 'Curaçao',
        'ENG': 'England',
        'ESA': 'El Salvador',
        'FSM': 'Federated States of Micronesia',
        'GAM': 'The Gambia',
        'GEQ': 'Equatorial Guinea',
        'GIB': 'Gibraltar',
        'GUI': 'Guinea',
        'GUM': 'Guam',
        'GUY': 'Guyana',
        'HON': 'Honduras',
        'IOA': 'Independent Olympic Athletes',
        'IRQ': 'Iraq',
        'KIR': 'Kiribati',
        'KRI': 'Kiribati',
        'LBA': 'Libya',
        'LBR': 'Liberia',
        'LES': 'Lesotho',
        'MAC': 'Macao',
        'MAD': 'Madagascar',
        'MAW': 'Malawi',
        'MHL': 'Marshall Islands',
        'MTN': 'Mauritania',
        'NCA': 'Nicaragua',
        'NCL': 'New Caledonia',
        'NIC': 'Nicaragua',
        'NIR': 'Northern Ireland',
        'NIU': 'Niue',
        'NRU': 'Nauru',
        'NT': 'Northern Territory Australia',
        'OMA': 'Oman',
        'PLW': 'Palau',
        'ROC': 'Russian Olympic Committee',
        'RWF': 'Russian Weightlifting Federation',
        'SCO': 'Scotland',
        'SEN': 'Senegal',
        'SEY': 'Seychelles',
        'SLE': 'Sierra Leone',
        'SLO': 'Slovenia',
        'SOL': 'Solomon Islands',
        'SRI': 'Sri Lanka',
        'SWZ': 'Eswatini',
        'SYR': 'Syria',
        'TAH': 'Tahiti',
        'TCA': 'Turks and Caicos Islands',
        'TLS': 'Timor-Leste',
        'TTO': 'Trinidad and Tobago',
        'TUV': 'Tuvalu',
        'VIN': 'Saint Vincent and the Grenadines',
        'WAL': 'Wales',
        'WLF': 'Wallis and Futuna',
        'YEM': 'Yemen',
        'ZAM': 'Zambia',
        'ZAN': 'Zanzibar',
    };
    return countryMap[code] || null;
}

/**
 * Clean scraped IWF athlete name for verbatim storage.
 * Preserves exact IWF token order, casing, punctuation, and suffixes as printed on IWF results.
 * Only trims outer whitespace, collapses repeated internal whitespace, and strips any leaked
 * parenthesized 3-letter country code suffix (e.g., "(USA)").
 *
 * @param {string} name - Raw athlete name from IWF results (e.g., "WANG Hao", "PEARN KRISTEN LEANNE")
 * @returns {string} - Verbatim cleaned name
 */
function normalizeName(name) {
    if (!name || typeof name !== 'string') {
        return '';
    }

    let cleaned = name.replace(/\s+/g, ' ').trim();
    if (!cleaned) {
        return '';
    }

    // Strip only explicit parenthesized 3-letter country code artifacts (e.g. "NAME (USA)")
    cleaned = cleaned.replace(/\s+\([A-Z]{3}\)\s*$/, '').trim();
    return cleaned;
}

/**
 * Get uppercase version of name for case-insensitive matching
 * Used only for database queries
 *
 * @param {string} name - Formatted name
 * @returns {string} - Uppercase version for matching
 */
function getMatchKey(name) {
    if (!name || typeof name !== 'string') {
        return '';
    }
    return name.replace(/\s+/g, ' ').trim().toUpperCase();
}

/**
 * Order-independent token key for matching verbatim IWF names ("WANG Hao")
 * against legacy reordered database rows ("Hao WANG") without creating duplicates.
 *
 * @param {string} name
 * @returns {string}
 */
function getTokenSetKey(name) {
    const key = getMatchKey(name);
    if (!key) return '';
    return key.split(/\s+/).filter(Boolean).sort().join(' ');
}

/**
 * Check if all tokens of the shorter name appear in the longer name.
 * Requires at least 2 tokens in the shorter name to avoid single-token collisions.
 *
 * @param {string} nameA - First normalized name
 * @param {string} nameB - Second normalized name
 * @returns {boolean}
 */
function isTokenSubsetMatch(nameA, nameB) {
    const tokensA = getMatchKey(nameA).split(/\s+/).filter(Boolean);
    const tokensB = getMatchKey(nameB).split(/\s+/).filter(Boolean);
    if (tokensA.length < 2 || tokensB.length < 2) {
        return false;
    }
    const [shorter, longer] = tokensA.length <= tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA];
    return shorter.every(tok => longer.includes(tok));
}

// ============================================================================
// CORE FUNCTIONS
// ============================================================================

/**
 * Find existing lifter or create new one using IWF ID, with fallback to name+country matching
 *
 * Matching priority:
 * 1. IWF Lifter ID (iwf_lifter_id) - globally unique, primary key
 * 2. Athlete name + country code combination - fallback for athletes without IWF profile
 *
 * Names are stored in "Firstname LASTNAME" format and matched case-insensitively.
 * Same name in different countries = different lifters (correct behavior).
 *
 * Example:
 *   - "WANG Hao" (CHN) from IWF profile ID 14318 → matched by ID, stored as "Hao WANG"
 *   - "WANG Hao" (USA) with no IWF ID → matched by name+country, different lifter
 *
 * @param {string} name - Athlete name as appears in IWF results
 * @param {string} country - 3-letter country code (USA, CHN, GBR, etc.)
 * @param {number} birthYear - Year of birth (integer, optional)
 * @param {string} gender - 'M' or 'F' (optional)
 * @param {number} iWFLifterId - IWF official athlete ID from profile URL (optional, primary key)
 * @param {string} iWFAthleteUrl - Full URL to IWF athlete profile (optional)
 * @returns {Object|null} - Lifter object with db_lifter_id or null on error
 */
async function syncExistingLifterMetadata(existingLifter, normalizedName, matchKey, iWFLifterId, iWFAthleteUrl) {
    const updateData = {};
    if ((existingLifter.athlete_name || '').trim() !== normalizedName) {
        updateData.athlete_name = normalizedName;
        console.log(`[Lifter Manager] Updated athlete name (ID: ${existingLifter.db_lifter_id}): "${existingLifter.athlete_name}" -> "${normalizedName}"`);
        existingLifter.athlete_name = normalizedName;
    }
    if (iWFLifterId && !existingLifter.iwf_lifter_id) {
        updateData.iwf_lifter_id = iWFLifterId;
        existingLifter.iwf_lifter_id = iWFLifterId;
        console.log(`[Lifter Manager] Updating lifter ${existingLifter.db_lifter_id} with IWF ID: ${iWFLifterId}`);
    }
    if (iWFAthleteUrl && !existingLifter.iwf_athlete_url) {
        updateData.iwf_athlete_url = iWFAthleteUrl;
        existingLifter.iwf_athlete_url = iWFAthleteUrl;
    }

    if (Object.keys(updateData).length > 0) {
        const { error: updateError } = await config.supabaseIWF
            .from('iwf_lifters')
            .update(updateData)
            .eq('db_lifter_id', existingLifter.db_lifter_id);
        if (updateError) {
            console.warn(`[Lifter Manager] Warning updating lifter ${existingLifter.db_lifter_id}: ${updateError.message}`);
        }
    }
    return existingLifter;
}

async function findOrCreateLifter(name, country, birthYear, gender, iWFLifterId, iWFAthleteUrl) {
    // Validate required parameters
    if (!name || !country) {
        console.error('[Lifter Manager] Error: Missing required parameters (name, country)');
        return null;
    }

    // Clean name verbatim (preserves exact IWF token order and casing)
    const normalizedName = normalizeName(name);

    if (!normalizedName) {
        console.error('[Lifter Manager] Error: Invalid name after normalization');
        return null;
    }

    // Get uppercase and order-independent token-set keys for matching
    const matchKey = getMatchKey(normalizedName);
    const tokenSetKey = getTokenSetKey(normalizedName);

    // Get country name from code
    const countryName = mapCountryCodeToName(country);

    try {
        // Step 1: If we have an IWF lifter ID, use that as primary key (globally unique)
        if (iWFLifterId) {
            const { data: liftersByIWFId, error: iwfSearchError } = await config.supabaseIWF
                .from('iwf_lifters')
                .select('*')
                .eq('iwf_lifter_id', iWFLifterId)
                .limit(1);

            if (iwfSearchError) {
                console.warn(`[Lifter Manager] Warning querying by IWF ID (${iWFLifterId}): ${iwfSearchError.message}`);
            } else if (liftersByIWFId && liftersByIWFId.length > 0) {
                const lifterByIWFId = liftersByIWFId[0];
                console.log(`[Lifter Manager] Found existing by IWF ID: ${normalizedName} (${country}) [ID: ${lifterByIWFId.db_lifter_id}]`);
                return await syncExistingLifterMetadata(lifterByIWFId, normalizedName, matchKey, iWFLifterId, iWFAthleteUrl);
            }
        }

        // Step 2: Fallback to name + country matching with birth_year consideration
        // Matching hierarchy: name+country+birth_year → name+country → token-subset+country+birth_year
        const { data: liftersInCountry, error: searchError } = await config.supabaseIWF
            .from('iwf_lifters')
            .select('*')
            .eq('country_code', country);

        if (searchError) {
            console.error(`[Lifter Manager] Database error searching for lifter: ${searchError.message}`);
            return null;
        }

        let existingLifter = null;

        // Guard: when the incoming athlete carries a known official iwf_lifter_id,
        // NEVER fall back onto an existing row that already has a DIFFERENT non-null
        // iwf_lifter_id (e.g., incoming 10482 born 1999 must not merge onto 9510 born 1998).
        // Only legacy rows with iwf_lifter_id == null are eligible for fallback backfill.
        const eligibleCountryLifters = (liftersInCountry || []).filter(lifter => {
            if (iWFLifterId && lifter.iwf_lifter_id !== null && lifter.iwf_lifter_id !== undefined) {
                return Number(lifter.iwf_lifter_id) === Number(iWFLifterId);
            }
            return true;
        });

        if (eligibleCountryLifters.length > 0) {
            // First priority: match by exact name (or exact token permutation) + country + birth_year
            if (birthYear) {
                existingLifter = eligibleCountryLifters.find(
                    lifter => getMatchKey(lifter.athlete_name) === matchKey && lifter.birth_year === birthYear
                ) || eligibleCountryLifters.find(
                    lifter => getTokenSetKey(lifter.athlete_name) === tokenSetKey && lifter.birth_year === birthYear
                );

                if (existingLifter) {
                    console.log(`[Lifter Manager] Found existing by name+country+birth_year: ${normalizedName} (${country}, born ${birthYear})`);
                }
            }

            // Fallback: match by exact name (or exact token permutation) + country only (if no birth_year match found)
            if (!existingLifter) {
                let nameMatches = eligibleCountryLifters.filter(
                    lifter => getMatchKey(lifter.athlete_name) === matchKey
                );
                if (nameMatches.length === 0 && tokenSetKey) {
                    nameMatches = eligibleCountryLifters.filter(
                        lifter => getTokenSetKey(lifter.athlete_name) === tokenSetKey
                    );
                }

                // When incoming athlete has a known iwf_lifter_id and birthYear, never attach to
                // a legacy row with a conflicting birth_year.
                if (iWFLifterId && birthYear) {
                    nameMatches = nameMatches.filter(
                        lifter => !lifter.birth_year || lifter.birth_year === birthYear
                    );
                }

                if (nameMatches.length > 0) {
                    existingLifter = nameMatches[0];

                    // Warn if multiple athletes with same name in same country (potential collision)
                    if (nameMatches.length > 1) {
                        const otherBirthYears = nameMatches
                            .map(l => l.birth_year || 'unknown')
                            .join(', ');
                        console.warn(`[Lifter Manager] WARNING: ${nameMatches.length} athletes named "${normalizedName}" in ${country}. ` +
                            `Matched by name only. Birth years: ${otherBirthYears}. ` +
                            `Current athlete birth year: ${birthYear || 'unknown'}. ` +
                            `Consider providing more distinguishing data.`);
                    } else if (birthYear && existingLifter.birth_year && existingLifter.birth_year !== birthYear) {
                        // Single match but birth year differs - potential mismatch
                        console.warn(`[Lifter Manager] WARNING: Name match but birth year differs. ` +
                            `Expected ${birthYear}, found ${existingLifter.birth_year} for ${normalizedName} (${country}). ` +
                            `Matched by name only due to missing IWF ID.`);
                    }

                    console.log(`[Lifter Manager] Found existing by name+country: ${normalizedName} (${country})`);
                }
            }

            // Third priority: token-subset match within same country + birth_year (+ gender if known)
            // Handles name expansions/contractions (e.g. added middle names) when IWF ID is absent
            if (!existingLifter && birthYear) {
                const tokenMatches = eligibleCountryLifters.filter(lifter => {
                    if (lifter.birth_year !== birthYear) return false;
                    if (gender && lifter.gender && lifter.gender !== gender) return false;
                    return isTokenSubsetMatch(normalizedName, lifter.athlete_name);
                });

                if (tokenMatches.length === 1) {
                    existingLifter = tokenMatches[0];
                    console.log(`[Lifter Manager] Found existing by token-subset+country+birth_year: "${existingLifter.athlete_name}" -> "${normalizedName}" (${country}, born ${birthYear}, ID: ${existingLifter.db_lifter_id})`);
                } else if (tokenMatches.length > 1) {
                    console.warn(`[Lifter Manager] WARNING: ${tokenMatches.length} token-subset candidates for "${normalizedName}" (${country}, born ${birthYear}). Skipping auto-merge.`);
                }
            }

            if (existingLifter) {
                return await syncExistingLifterMetadata(existingLifter, normalizedName, matchKey, iWFLifterId, iWFAthleteUrl);
            }
        }

        // Step 3: If not found by IWF ID or name+country, create new lifter
        const newLifterData = {
            athlete_name: normalizedName,      // Store verbatim IWF name
            gender: gender || null,
            birth_year: birthYear || null,
            country_code: country,              // 3-letter code (USA, CHN, etc.)
            country_name: countryName,          // Full country name (United States, China, etc.)
            iwf_lifter_id: iWFLifterId || null,      // IWF official athlete ID from profile URL
            iwf_athlete_url: iWFAthleteUrl || null   // Full URL to IWF athlete profile
        };

        const { data: newLifter, error: insertError } = await config.supabaseIWF
            .from('iwf_lifters')
            .insert([newLifterData])
            .select('*')
            .single();

        if (insertError) {
            // If duplicate key collision on iwf_lifter_id, recover by fetching the existing lifter
            if (iWFLifterId && (insertError.code === '23505' || (insertError.message && insertError.message.includes('uq_iwf_lifters_iwf_lifter_id')))) {
                console.log(`[Lifter Manager] Duplicate IWF ID collision detected for ${iWFLifterId}. Recovering existing lifter record...`);
                const { data: recoveredLifters, error: recoverErr } = await config.supabaseIWF
                    .from('iwf_lifters')
                    .select('*')
                    .eq('iwf_lifter_id', iWFLifterId)
                    .limit(1);

                if (!recoverErr && recoveredLifters && recoveredLifters.length > 0) {
                    console.log(`[Lifter Manager] Successfully recovered existing lifter by IWF ID: ${recoveredLifters[0].athlete_name} (ID: ${recoveredLifters[0].db_lifter_id})`);
                    return recoveredLifters[0];
                }
            }

            console.error(`[Lifter Manager] Error creating lifter: ${insertError.message}`);
            return null;
        }

        if (!newLifter) {
            console.error(`[Lifter Manager] Insert succeeded but no data returned for: ${normalizedName}`);
            return null;
        }

        if (!newLifter.db_lifter_id) {
            console.warn(`[Lifter Manager] Warning: db_lifter_id is null for ${normalizedName}. Full lifter object:`, JSON.stringify(newLifter));
        }

        console.log(`[Lifter Manager] Created new: ${normalizedName} (${country}${countryName ? ' - ' + countryName : ''}) - ID: ${newLifter.db_lifter_id}`);
        return newLifter;

    } catch (error) {
        console.error(`[Lifter Manager] Error in findOrCreateLifter: ${error.message}`);
        return null;
    }
}

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
    findOrCreateLifter,
    normalizeName,
    getMatchKey,
    getTokenSetKey,
    mapCountryCodeToName
};
