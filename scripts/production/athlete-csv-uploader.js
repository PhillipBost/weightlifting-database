// Load environment variables from .env file
require('dotenv').config();

const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const Papa = require('papaparse');
const path = require('path');
const args = require('minimist')(process.argv.slice(2));

const DRY_RUN = args['dry-run'] || args.d || process.env.DRY_RUN === 'true';

// Initialize Supabase client - SIMPLE VERSION
const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SECRET_KEY
);

// Import ranking engine for re-calculating rankings after biographical updates
const { generateDivisionRankings } = require('./ranking-engine.js');

// MINIMAL timeout wrapper - only for the most critical operations
function withTimeout(promise, timeoutMs = 30000) {
    return Promise.race([
        promise,
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`Operation timed out after ${timeoutMs}ms`)), timeoutMs)
        )
    ]);
}

async function readAthleteCSVFile(filePath) {
    console.log(`📖 Reading athlete CSV file: ${path.basename(filePath)}`);

    if (!fs.existsSync(filePath)) {
        throw new Error(`CSV file not found: ${filePath}`);
    }

    const csvContent = fs.readFileSync(filePath, 'utf8');
    const parsed = Papa.parse(csvContent, {
        header: true,
        dynamicTyping: true,
        skipEmptyLines: true
    });

    if (parsed.errors.length > 0) {
        console.log(`⚠️ CSV parsing warnings for ${path.basename(filePath)}:`, parsed.errors.slice(0, 3));
    }

    // Filter out rows without athlete_name (essential for matching)
    const validRows = parsed.data.filter(row =>
        row && row.athlete_name && row.athlete_name.toString().trim() !== ''
    );

    console.log(`📊 Parsed ${validRows.length} valid records from ${path.basename(filePath)}`);
    return validRows;
}

async function getAllAthleteCSVFiles() {
    const athletesDir = 'output/athletes';
    console.log(`🔍 Scanning for athlete CSV files in: ${athletesDir}`);

    if (!fs.existsSync(athletesDir)) {
        throw new Error(`Athletes directory not found: ${athletesDir}`);
    }

    const files = fs.readdirSync(athletesDir)
        .filter(file => file.startsWith('athlete_') && file.endsWith('.csv'))
        .map(file => path.join(athletesDir, file));

    console.log(`📁 Found ${files.length} athlete CSV files`);
    return files;
}

function createErrorLogger() {
    const errorFilePath = './athlete_upload_errors.csv';
    const newLiftersFilePath = './new_lifters_created.csv';

    // Create error file with headers if it doesn't exist
    if (!fs.existsSync(errorFilePath)) {
        const headers = ['timestamp', 'athlete_name', 'membership_number', 'error_type', 'error_message'];
        fs.writeFileSync(errorFilePath, headers.join(',') + '\n');
    }

    // Create new lifters file with headers if it doesn't exist
    if (!fs.existsSync(newLiftersFilePath)) {
        const headers = ['timestamp', 'athlete_name', 'membership_number', 'scraped_gender', 'scraped_club_name', 'scraped_wso', 'scraped_birth_year', 'scraped_national_rank', 'division', 'note'];
        fs.writeFileSync(newLiftersFilePath, headers.join(',') + '\n');
    }

    return {
        logError: (athleteName, membershipNumber, errorType, errorMessage) => {
            const timestamp = new Date().toISOString();
            const row = [
                timestamp,
                `"${athleteName || ''}"`,
                membershipNumber || '',
                errorType,
                `"${errorMessage}"`
            ];
            fs.appendFileSync(errorFilePath, row.join(',') + '\n');
        },
        logNewLifter: (athleteData) => {
            const timestamp = new Date().toISOString();
            const row = [
                timestamp,
                `"${athleteData.athlete_name || ''}"`,
                athleteData.membership_number || '',
                `"${athleteData.gender || ''}"`,
                `"${athleteData.club_name || ''}"`,
                `"${athleteData.wso || ''}"`,
                athleteData.birth_year || '',
                athleteData.national_rank || '',
                `"${athleteData.division || ''}"`,
                '"Created from division scraper - no meet results found"'
            ];
            fs.appendFileSync(newLiftersFilePath, row.join(',') + '\n');
        }
    };
}

async function createNewLifter(athleteData) {
    const lifterData = {
        athlete_name: athleteData.athlete_name.toString().trim(),
        membership_number: athleteData.membership_number ? parseInt(athleteData.membership_number) : null,
        internal_id: null, // Will be populated later by internal_id script
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
    };

    if (DRY_RUN) {
        console.log(`  [DRY RUN] Would create new lifter: ${athleteData.athlete_name}`);
        return 'DRY_RUN_LIFTER_ID';
    }

    const { data: newLifter, error } = await supabase
        .from('usaw_lifters')
        .insert(lifterData)
        .select('lifter_id')
        .single();

    if (error) {
        throw new Error(`Error creating new lifter: ${error.message}`);
    }

    console.log(`  ➕ Created new lifter: ${athleteData.athlete_name} (ID: ${newLifter.lifter_id})`);
    return newLifter.lifter_id;
}

async function findLifterByName(athleteName) {
    const cleanName = String(athleteName || '').replace(/\s+/g, ' ').trim();
    if (!cleanName) return [];

    const doubleSpaced = cleanName.replace(/ /g, '  ');
    const nameFilter = doubleSpaced !== cleanName
        ? `athlete_name.ilike.${cleanName},athlete_name.ilike.${doubleSpaced}`
        : `athlete_name.ilike.${cleanName}`;

    const { data: lifters, error } = await supabase
        .from('usaw_lifters')
        .select('lifter_id, athlete_name, membership_number, internal_id')
        .or(nameFilter)
        .order('lifter_id', { ascending: true });

    if (error) {
        throw new Error(`Error finding lifter: ${error.message}`);
    }

    return lifters || [];
}

async function hasMembershipCollisionWithOtherLifter(lifterId, membershipNumber, targetInternalId = null) {
    const { data: collidingRows, error } = await supabase
        .from('usaw_lifters')
        .select('lifter_id, athlete_name, internal_id')
        .eq('membership_number', membershipNumber)
        .neq('lifter_id', lifterId);

    if (error) {
        throw new Error(`Error checking membership_number collision: ${error.message}`);
    }

    for (const row of (collidingRows || [])) {
        const rowInt = row.internal_id != null ? Number(row.internal_id) : null;
        const tgtInt = targetInternalId != null ? Number(targetInternalId) : null;
        if (rowInt != null && tgtInt != null && rowInt === tgtInt) {
            continue;
        }
        return row;
    }
    return null;
}

async function hasMeetResultNearLiftDate(lifterId, liftDateRaw) {
    if (!liftDateRaw) return false;
    const liftDate = new Date(liftDateRaw.toString().trim());
    if (Number.isNaN(liftDate.getTime())) return false;

    const dateMinus5 = new Date(liftDate);
    dateMinus5.setDate(liftDate.getDate() - 5);
    const datePlus5 = new Date(liftDate);
    datePlus5.setDate(liftDate.getDate() + 5);

    const startDate = dateMinus5.toISOString().split('T')[0];
    const endDate = datePlus5.toISOString().split('T')[0];

    const { count, error } = await supabase
        .from('usaw_meet_results')
        .select('*', { count: 'exact', head: true })
        .eq('lifter_id', lifterId)
        .gte('date', startDate)
        .lte('date', endDate);

    if (error) {
        throw new Error(`Error checking meet result corroboration: ${error.message}`);
    }

    return (count || 0) > 0;
}

async function batchUpdateLifters(lifterUpdates) {
    if (lifterUpdates.length === 0) return;

    console.log(`  🔄 Batch updating ${lifterUpdates.length} lifters...`);

    const batchSize = 50;
    for (let i = 0; i < lifterUpdates.length; i += batchSize) {
        const batch = lifterUpdates.slice(i, i + batchSize);
        const batchNumber = Math.floor(i / batchSize) + 1;
        const totalBatches = Math.ceil(lifterUpdates.length / batchSize);

        console.log(`    📦 Processing update batch ${batchNumber}/${totalBatches} (${batch.length} lifters)...`);

        if (DRY_RUN) {
            console.log(`    [DRY RUN] Would batch update ${batch.length} lifters`);
        } else {
            // Update each lifter in the batch
            const updatePromises = batch.map(update =>
                supabase
                    .from('usaw_lifters')
                    .update({
                        membership_number: update.membership_number,
                        updated_at: new Date().toISOString()
                    })
                    .eq('lifter_id', update.lifter_id)
            );

            await Promise.all(updatePromises);
        }

        // Small delay between batches
        if (i + batchSize < lifterUpdates.length) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    console.log(`    ✅ Completed updating ${lifterUpdates.length} lifters`);
}

async function updateRecentMeetResultsWithBiographicalData(lifterId, athleteData, errorLogger) {
    // Update recent meet results with biographical data from division scraper

    // Skip if no useful biographical data to update
    if (!athleteData.wso && !athleteData.club_name && !athleteData.gender && !athleteData.birth_year && !athleteData.national_rank) {
        return { updated: 0, errors: 0 };
    }

    try {
        // Use the lift_date from the CSV to find the specific meet result (within ±5 days)
        if (!athleteData.lift_date) {
            console.log(`  ⚠️ No lift_date in CSV - cannot match specific meet result`);
            return { updated: 0, errors: 0 };
        }

        const liftDate = new Date(athleteData.lift_date.toString().trim());
        const dateMinus5 = new Date(liftDate);
        dateMinus5.setDate(liftDate.getDate() - 5);
        const datePlus5 = new Date(liftDate);
        datePlus5.setDate(liftDate.getDate() + 5);

        const startDate = dateMinus5.toISOString().split('T')[0];
        const endDate = datePlus5.toISOString().split('T')[0];

        console.log(`  🔄 Looking for meet_result for lifter ${lifterId} between ${startDate} and ${endDate}`);

        // Find meet results within ±5 days, also fetch current field values to check if empty
        const { data: meetResults, error: findError } = await supabase
            .from('usaw_meet_results')
            .select('result_id, meet_id, date, meet_name, competition_age, wso, club_name, gender, birth_year, national_rank')
            .eq('lifter_id', lifterId)
            .gte('date', startDate)
            .lte('date', endDate);

        if (findError) {
            throw new Error(`Error finding meet results: ${findError.message}`);
        }

        if (!meetResults || meetResults.length === 0) {
            console.log(`  ℹ️ No meet result found within ±5 days of ${athleteData.lift_date}`);
            return { updated: 0, errors: 0 };
        }

        console.log(`  📊 Found ${meetResults.length} meet_result(s) within date range`);

        // Update each meet result - overwrite biographical fields from rankings page
        let updatedCount = 0;
        
        for (const result of meetResults) {
            const updateData = {
                updated_at: new Date().toISOString()
            };
            
            let hasUpdates = false;

            // Always update biographical fields if they exist in CSV (rankings page is authoritative)
            if (athleteData.wso) {
                updateData.wso = athleteData.wso.toString().trim();
                hasUpdates = true;
            }
            if (athleteData.club_name) {
                updateData.club_name = athleteData.club_name.toString().trim();
                hasUpdates = true;
            }
            if (athleteData.gender) {
                updateData.gender = athleteData.gender.toString().trim();
                hasUpdates = true;
            }
            if (athleteData.national_rank) {
                updateData.national_rank = parseInt(athleteData.national_rank) || null;
                hasUpdates = true;
            }
            if (athleteData.birth_year) {
                updateData.birth_year = parseInt(athleteData.birth_year) || null;
                hasUpdates = true;
            }
            if (athleteData.competition_age) {
                const compAge = parseInt(athleteData.competition_age);
                if (!isNaN(compAge)) {
                    updateData.competition_age = compAge;
                    hasUpdates = true;
                    console.log(`  📅 Updating competition_age to ${compAge} for result ${result.result_id} (date: ${result.date})`);
                }
            }

            // Update if we have any data from the rankings page
            if (hasUpdates) {
                if (DRY_RUN) {
                    console.log(`  [DRY RUN] Would update result ${result.result_id} with biographical data`);
                    updatedCount++;
                } else {
                    const { error: updateError } = await supabase
                        .from('usaw_meet_results')
                        .update(updateData)
                        .eq('result_id', result.result_id);

                    if (updateError) {
                        console.log(`  ⚠️ Failed to update result ${result.result_id}: ${updateError.message}`);
                    } else {
                        updatedCount++;
                    }
                }
            } else {
                console.log(`  ℹ️ No biographical data in CSV for result ${result.result_id} - skipping`);
            }
        }

        console.log(`  ✅ Updated ${updatedCount}/${meetResults.length} meet_result(s) with biographical data`);
        
        // Return the meet_ids that were affected so they can be re-ranked
        const affectedMeetIds = updatedCount > 0 ? [...new Set(meetResults.map(r => r.meet_id))] : [];
        
        return { updated: updatedCount, errors: 0, affectedMeetIds };

    } catch (error) {
        console.error(`  💥 Error updating meet_results:`, error.message);
        errorLogger.logError(
            athleteData.athlete_name,
            athleteData.membership_number,
            'MEET_RESULTS_UPDATE_ERROR',
            error.message
        );
        return { updated: 0, errors: 1 };
    }
}

async function processAthleteCSVFile(filePath, errorLogger) {
    const fileName = path.basename(filePath);
    console.log(`\n📄 Processing: ${fileName}`);

    try {
        const athleteRecords = await readAthleteCSVFile(filePath);

        if (athleteRecords.length === 0) {
            console.log(`  ⚠️ No valid records found in ${fileName}`);
            return {
                updated: 0,
                created: 0,
                meetResultsUpdated: 0,
                notFound: 0,
                duplicates: 0,
                errors: 0,
                success: true
            };
        }

        // Process records and prepare updates
        const lifterUpdates = [];
        const newLifters = [];
        const affectedMeets = new Set();
        let meetResultsUpdated = 0;
        let notFoundCount = 0;
        let duplicateCount = 0;
        let errorCount = 0;

        console.log(`  🔍 Looking up ${athleteRecords.length} athletes...`);

        let processedCount = 0;
        for (const athleteData of athleteRecords) {
            processedCount++;

            if (processedCount % 25 === 0) {
                console.log(`  📊 Progress: ${processedCount}/${athleteRecords.length} athletes processed`);
            }

            try {
                const athleteName = athleteData.athlete_name.toString().trim();
                const matchingLifters = await findLifterByName(athleteName);

                if (matchingLifters.length === 0) {
                    // Create new lifter
                    console.log(`  ➕ Will create new lifter: ${athleteName}`);
                    newLifters.push(athleteData);
                    continue;
                }

                // Declare lifter and lifterId before if/else to avoid scoping issues
                let lifter;
                let lifterId;

                if (matchingLifters.length > 1) {
                    // Try to disambiguate using additional criteria
                    console.log(`  🔍 Found ${matchingLifters.length} lifters named "${athleteName}" - attempting disambiguation...`);

                    let bestMatch = null;
                    let exactMatches = [];

                    // Strategy 1: Match by membership number if available
                    if (athleteData.membership_number) {
                        const membershipMatches = matchingLifters.filter(l =>
                            l.membership_number && l.membership_number.toString() === athleteData.membership_number.toString()
                        );
                        if (membershipMatches.length === 1) {
                            bestMatch = membershipMatches[0];
                            console.log(`    ✅ Matched by membership number: ${athleteData.membership_number}`);
                        } else if (membershipMatches.length > 1) {
                            console.log(`    ⚠️  Multiple lifters with same membership ${athleteData.membership_number}`);
                        }
                    }

                    // Note: WSO/Club matching removed due to schema migration
                    // WSO and club_name are now in meet_results table, not lifters table

                    // Strategy 4: Skip if no clear match found.
                    // The division scraper should ONLY enrich existing lifters — never create new ones.
                    // Creating a new record when disambiguation fails is what causes weekly duplicate growth.
                    if (!bestMatch) {
                        console.log(`    ⏭️ Cannot disambiguate ${matchingLifters.length} lifters named "${athleteName}" - skipping (will not create duplicate)`);
                        console.log(`       Membership=${athleteData.membership_number}. Fix duplicates in DB to allow future matching.`);
                        errorLogger.logError(athleteName, athleteData.membership_number, 'AMBIGUOUS_SKIP',
                            `Found ${matchingLifters.length} lifters, could not disambiguate by membership number. Skipped to prevent duplicate creation.`);
                        duplicateCount++;
                        continue;
                    }

                    // Use the best match we found
                    lifter = bestMatch;
                    lifterId = lifter.lifter_id;
                    console.log(`    ✅ Using lifter_id ${lifterId} for ${athleteName}`);
                } else {
                    // Found exactly one lifter — guard against overwriting an existing homonym
                    lifter = matchingLifters[0];
                    lifterId = lifter.lifter_id;

                    const parsedCsvMem = athleteData.membership_number != null && String(athleteData.membership_number).trim() !== ''
                        ? parseInt(String(athleteData.membership_number).replace(/[^\d]/g, ''), 10)
                        : null;
                    const csvMemNum = parsedCsvMem && !Number.isNaN(parsedCsvMem) ? parsedCsvMem : null;
                    const existingMemNum = lifter.membership_number != null && String(lifter.membership_number).trim() !== ''
                        ? parseInt(String(lifter.membership_number).replace(/[^\d]/g, ''), 10)
                        : null;

                    if (csvMemNum && existingMemNum && existingMemNum !== csvMemNum) {
                        console.log(
                            `  ⛔ HOMONYM_MEMBERSHIP_CONFLICT: Refusing to overwrite usaw_lifters.lifter_id=${lifterId} ("${lifter.athlete_name}", ` +
                            `internal_id=${lifter.internal_id || 'null'}) membership_number=${existingMemNum} with ${csvMemNum}`
                        );
                        errorLogger.logError(
                            athleteName,
                            csvMemNum,
                            'HOMONYM_MEMBERSHIP_CONFLICT',
                            `Existing lifter_id=${lifterId} already holds membership_number=${existingMemNum}; refused overwrite with ${csvMemNum}.`
                        );
                        duplicateCount++;
                        continue;
                    }

                    if (csvMemNum && !existingMemNum) {
                        const collidingOwner = await hasMembershipCollisionWithOtherLifter(lifterId, csvMemNum, lifter.internal_id);
                        if (collidingOwner) {
                            console.log(
                                `  ⛔ MEMBERSHIP_COLLISION_SKIP: membership_number=${csvMemNum} already owned by usaw_lifters.lifter_id=${collidingOwner.lifter_id} ` +
                                `("${collidingOwner.athlete_name}", internal_id=${collidingOwner.internal_id || 'null'}); skipping usaw_lifters.lifter_id=${lifterId}`
                            );
                            errorLogger.logError(
                                athleteName,
                                csvMemNum,
                                'MEMBERSHIP_COLLISION_SKIP',
                                `membership_number=${csvMemNum} already assigned to lifter_id=${collidingOwner.lifter_id}; skipped lifter_id=${lifterId}.`
                            );
                            duplicateCount++;
                            continue;
                        }

                        const hasCorroboratingResult = await hasMeetResultNearLiftDate(lifterId, athleteData.lift_date);
                        if (!hasCorroboratingResult) {
                            console.log(
                                `  ⏭️ UNCORROBORATED_MEMBERSHIP_SKIP: usaw_lifters.lifter_id=${lifterId} ("${lifter.athlete_name}") has no usaw_meet_results ` +
                                `within ±5 days of lift_date=${athleteData.lift_date || 'null'}; skipping membership_number=${csvMemNum}`
                            );
                            errorLogger.logError(
                                athleteName,
                                csvMemNum,
                                'UNCORROBORATED_MEMBERSHIP_SKIP',
                                `No usaw_meet_results row for lifter_id=${lifterId} within ±5 days of ${athleteData.lift_date || 'null'}; skipped membership_number write.`
                            );
                            duplicateCount++;
                            continue;
                        }
                    }
                }

                // Only enqueue lifter membership_number update when filling a NULL membership_number
                const parsedUpdateMem = athleteData.membership_number != null && String(athleteData.membership_number).trim() !== ''
                    ? parseInt(String(athleteData.membership_number).replace(/[^\d]/g, ''), 10)
                    : null;
                const validUpdateMem = parsedUpdateMem && !Number.isNaN(parsedUpdateMem) ? parsedUpdateMem : null;
                const hasExistingMem = lifter.membership_number != null && String(lifter.membership_number).trim() !== '';

                if (validUpdateMem && !hasExistingMem) {
                    console.log(`  💾 Filling NULL membership_number on usaw_lifters.lifter_id=${lifterId} ("${athleteName}"): ${validUpdateMem}`);
                    lifterUpdates.push({
                        lifter_id: lifterId,
                        membership_number: validUpdateMem,
                        athlete_name: athleteName
                    });
                }

                // Update recent meet_results with biographical data
                const meetResultsUpdate = await updateRecentMeetResultsWithBiographicalData(
                    lifterId,
                    athleteData,
                    errorLogger
                );
                meetResultsUpdated += meetResultsUpdate.updated;
                errorCount += meetResultsUpdate.errors;

                // Track affected meets for re-ranking
                if (meetResultsUpdate.affectedMeetIds) {
                    meetResultsUpdate.affectedMeetIds.forEach(id => affectedMeets.add(id));
                }

            } catch (error) {
                errorLogger.logError(athleteData.athlete_name, athleteData.membership_number, 'LOOKUP_ERROR', error.message);
                errorCount++;
            }
        }

        // Batch update existing lifters
        if (lifterUpdates.length > 0) {
            await batchUpdateLifters(lifterUpdates);
        }

        // Create new lifters one by one
        let newLiftersCreated = 0;
        if (newLifters.length > 0) {
            console.log(`  ➕ Creating ${newLifters.length} new lifters...`);
            for (let i = 0; i < newLifters.length; i++) {
                const athleteData = newLifters[i];

                if (i > 0 && i % 10 === 0) {
                    console.log(`    📈 Created ${i}/${newLifters.length} new lifters so far...`);
                }

                try {
                    const newLifterId = await createNewLifter(athleteData);

                    // Also update meet_results for the new lifter
                    const meetResultsUpdate = await updateRecentMeetResultsWithBiographicalData(
                        newLifterId,
                        athleteData,
                        errorLogger
                    );
                    meetResultsUpdated += meetResultsUpdate.updated;
                    errorCount += meetResultsUpdate.errors;

                    // Track affected meets for re-ranking
                    if (meetResultsUpdate.affectedMeetIds) {
                        meetResultsUpdate.affectedMeetIds.forEach(id => affectedMeets.add(id));
                    }

                    // Create division string from Age Category and Weight Class for logging
                    const divisionString = `${athleteData['Age Category'] || ''} ${athleteData['Weight Class'] || ''}`.trim();
                    const enrichedAthleteData = {
                        ...athleteData,
                        division: divisionString
                    };
                    errorLogger.logNewLifter(enrichedAthleteData);
                    newLiftersCreated++;
                } catch (error) {
                    errorLogger.logError(athleteData.athlete_name, athleteData.membership_number, 'CREATE_ERROR', error.message);
                    errorCount++;
                }

                // Add brief pause after every 5 new lifters created
                if (newLiftersCreated > 0 && newLiftersCreated % 5 === 0) {
                    await new Promise(resolve => setTimeout(resolve, 200));
                }
            }
        }

        console.log(`  📊 Results: ${lifterUpdates.length} updated, ${newLiftersCreated} created, ${meetResultsUpdated} meet_results updated, ${duplicateCount} duplicates, ${errorCount} errors`);

        // ROUTINE INTEGRATION: Re-calculate rankings for all affected meets
        if (affectedMeets.size > 0) {
            console.log(`\n[PIPELINE] 🏆 Biographical data updated for ${affectedMeets.size} meets. Re-calculating rankings...`);
            for (const meetId of affectedMeets) {
                try {
                    await generateDivisionRankings(meetId);
                } catch (rankErr) {
                    console.error(`  ⚠️ Ranking engine failed for meet ${meetId}:`, rankErr.message);
                }
            }
            console.log(`[PIPELINE] ✅ All affected meet rankings refreshed.`);
        }

        return {
            updated: lifterUpdates.length,
            created: newLiftersCreated,
            meetResultsUpdated: meetResultsUpdated,
            notFound: notFoundCount,
            duplicates: duplicateCount,
            errors: errorCount,
            success: errorCount === 0
        };

    } catch (error) {
        console.error(`💥 Error processing file ${fileName}:`, error.message);
        return {
            updated: 0,
            created: 0,
            meetResultsUpdated: 0,
            notFound: 0,
            duplicates: 0,
            errors: 1,
            success: false
        };
    }
}

async function main() {
    console.log('🏋️ Athlete CSV to Supabase Upload Started (Nightly Version)');
    if (DRY_RUN) {
        console.log('🔍 DRY RUN MODE ENABLED - No database changes will be made.');
    }
    console.log('========================================================');
    console.log(`🕐 Start time: ${new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })}`);

    try {
        // Check Supabase connection
        console.log('🔗 Testing Supabase connection...');

        if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
            throw new Error('Missing Supabase environment variables (SUPABASE_URL, SUPABASE_SECRET_KEY)');
        }

        // Test connection - ONLY add timeout here where it's most likely to hang
        const { data: testData, error: testError } = await withTimeout(
            supabase
                .from('usaw_lifters')
                .select('lifter_id')
                .limit(1),
            10000
        );

        if (testError) {
            throw new Error(`Supabase connection failed: ${testError.message}`);
        }
        console.log('✅ Supabase connection successful');

        // Create error logger
        const errorLogger = createErrorLogger();

        // Get all athlete CSV files
        const csvFiles = await getAllAthleteCSVFiles();

        if (csvFiles.length === 0) {
            console.log('⚠️ No athlete CSV files found');
            return;
        }

        console.log(`\n📥 Processing ${csvFiles.length} athlete CSV files...`);

        let totalUpdated = 0;
        let totalCreated = 0;
        let totalMeetResultsUpdated = 0;
        let totalNotFound = 0;
        let totalDuplicates = 0;
        let totalErrors = 0;
        let filesProcessed = 0;

        // Process files one at a time
        for (const filePath of csvFiles) {
            const fileName = path.basename(filePath);
            console.log(`\n🔄 Starting file: ${fileName} (${filesProcessed + 1}/${csvFiles.length})`);

            try {
                const result = await processAthleteCSVFile(filePath, errorLogger);
                totalUpdated += result.updated;
                totalCreated += result.created || 0;
                totalMeetResultsUpdated += result.meetResultsUpdated || 0;
                totalNotFound += result.notFound;
                totalDuplicates += result.duplicates;
                totalErrors += result.errors;
                filesProcessed++;

                console.log(`✅ Completed file: ${fileName}`);

                // Delete CSV file if processing was successful (no errors)
                if (result.success) {
                    try {
                        fs.unlinkSync(filePath);
                        console.log(`🗑️ Deleted: ${fileName}`);
                    } catch (deleteError) {
                        console.log(`⚠️ Could not delete ${fileName}: ${deleteError.message}`);
                    }
                } else {
                    console.log(`📄 Kept: ${fileName} (had errors)`);
                }

            } catch (fileError) {
                console.log(`💥 Error processing file ${fileName}:`, fileError.message);
                totalErrors++;
                filesProcessed++;
            }

            // Progress indicator
            if (filesProcessed % 25 === 0) {
                console.log(`\n📄 Progress: ${filesProcessed}/${csvFiles.length} files processed`);
            }
        }

        // Report results
        console.log('\n📊 Athlete Update Summary:');
        console.log(`📁 CSV files processed: ${filesProcessed}`);
        console.log(`✅ Lifters updated: ${totalUpdated}`);
        console.log(`➕ New lifters created: ${totalCreated}`);
        console.log(`🏋️ Meet_results updated: ${totalMeetResultsUpdated}`);
        console.log(`❓ Not found: ${totalNotFound}`);
        console.log(`👥 Duplicate names: ${totalDuplicates}`);
        console.log(`❌ Errors: ${totalErrors}`);
        console.log(`📄 Error log: ./athlete_upload_errors.csv`);
        if (totalCreated > 0) {
            console.log(`🆕 New lifters log: ./new_lifters_created.csv`);
        }

        if (totalErrors + totalNotFound + totalDuplicates > 0) {
            console.log('⚠️ Some records had issues. Check error logs for details.');
        } else {
            console.log('✅ All records processed successfully!');
        }

        console.log(`🕐 End time: ${new Date().toLocaleString()}`);

    } catch (error) {
        console.error('💥 Athlete CSV upload failed:', error.message);
        process.exit(1);
    }
}

// Run if called directly
if (require.main === module) {
    main();
}

module.exports = {
    main
};