const fs = require('fs');
const path = require('path');
const {
    runBase64UrlLookupProtocol,
    verifyLifterParticipationInMeet,
    findOrCreateLifter
} = require('../../../production/database-importer-custom');

class WsoBackfillEngine {
    constructor(supabase, config, logger) {
        this.supabase = supabase;
        this.config = config;
        this.logger = logger;
        this.skipList = new Set();
    }

    async run(session) {
        this.logger.info('Starting WSO Backfill Engine');

        if (this.config.internalIdDuplicates) {
            await this.runInternalIdDuplicatesMode(session);
            return;
        }

        // Load skip list
        this.loadUnresolvedList();

        // Query results
        const results = await this.queryIncompleteResults();

        if (results.length === 0) {
            this.logger.info('No results found needing WSO backfill');
            return;
        }

        // Process positive-total results before zero/null-total results so Tier 1.5 discovers
        // and provisions all homonym usaw_lifters rows before total=0 results run Tier 2.
        results.sort((a, b) => {
            const aPos = parseFloat(a.total) > 0 ? 1 : 0;
            const bPos = parseFloat(b.total) > 0 ? 1 : 0;
            return bPos - aPos;
        });

        this.logger.info(`Processing ${results.length} results...`);

        for (const result of results) {
            console.log(''); // Separator between athletes
            try {
                // Determine potential lifter IDs (if we need them for Tier 1.5/2)
                const potentialLifterIds = result.lifter_id ? [result.lifter_id] : [];
                const hasPositiveTotal = parseFloat(result.total) > 0;

                // Check for duplicates
                const hasDuplicates = await this.hasDuplicateNames(result.lifter_name);

                let success = false;

                // TIER 1 & 1.5: Division Rankings via Base64 URL
                // We use the shared implementation which does batch enrichment
                if (!hasPositiveTotal) {
                    this.logger.info(`Zero/missing total for "${result.lifter_name}" (usaw_meet_results.result_id=${result.result_id}, meet_id=${result.meet_id}); skipping Tier 1 rankings lookup and proceeding directly to Tier 2`);
                } else if (!hasDuplicates) {
                    this.logger.info(`Running Tier 1 for ${result.lifter_name}...`);
                    const tier1Result = await runBase64UrlLookupProtocol(
                        result.lifter_name,
                        potentialLifterIds,
                        result.meet_id,
                        result.date,
                        result.age_category,
                        result.weight_class,
                        result.body_weight_kg,
                        false, // isFallbackCheck
                        result.total,
                        result.best_snatch,
                        result.best_cj,
                        null, // browser (optional)
                        this.config.force, // forceUpdate
                        this.config.dryRun, // dryRun
                        true // returnUnmatchedScraped: surface homonym mismatches instead of overwriting existing internal_id
                    );

                    if (tier1Result && (tier1Result.isNewLifterCandidate || tier1Result.resolvedGloballyByInternalId)) {
                        success = await this.handleDiscoveredLifterFromTier1(result, tier1Result, session);
                    } else if (tier1Result) {
                        if (tier1Result.scrapedData && tier1Result.scrapedData.internalId) {
                            await this.consolidateDuplicateInternalId(tier1Result.scrapedData.internalId, session);
                        }
                        success = true;
                        session.completed++;
                        this.logger.info(`✅ Tier 1 success for ${result.lifter_name}`);
                    }
                } else {
                    this.logger.info(`Duplicate names detected for ${result.lifter_name}, skipping Tier 1`);
                }

                // TIER 2: Member Page Verification (if T1 failed or duplicates)
                let lifters = [];
                if (!success) {
                    this.logger.info(`Attempting Tier 2 (Member Page) for ${result.lifter_name}...`);

                    // We need the internal_id to run Tier 2
                    // Fetch lifter(s) with this name (normalized across single/double spaces)
                    lifters = await this.findLiftersWithSameName(result.lifter_name);
                    const checkedInternalIds = new Set();

                    for (const lifter of lifters) {
                        if (!lifter.internal_id) continue;
                        const internalIdKey = String(lifter.internal_id);
                        if (checkedInternalIds.has(internalIdKey)) continue;
                        checkedInternalIds.add(internalIdKey);

                        const resultVerification = await verifyLifterParticipationInMeet(
                            lifter.internal_id,
                            result.meet_id,
                            result.lifter_name,
                            result.weight_class, // Pass weight class for enhanced verification
                            result.total,
                            result.best_snatch,
                            result.best_cj
                        );

                        if (resultVerification.verified) {
                            // Identity Verified via Tier 2
                            this.logger.info(`✅ Tier 2 verified participation for "${result.lifter_name}" (usaw_lifters.lifter_id=${lifter.lifter_id}, internal_id=${lifter.internal_id})`);

                            // Safely consolidate any whitespace/case duplicate usaw_lifters rows sharing this verified internal_id
                            const consolidation = await this.consolidateDuplicateInternalId(lifter.internal_id, session);
                            if (consolidation.canonicalLifterId && consolidation.canonicalLifterId !== lifter.lifter_id) {
                                lifter.lifter_id = consolidation.canonicalLifterId;
                            }
                            if (!this.config.dryRun && consolidation.mergedFromIds.has(result.lifter_id)) {
                                result.lifter_id = consolidation.canonicalLifterId;
                            }

                            // METADATA UPDATE: Membership Number
                            let clearedLifters = [];
                            if (resultVerification.metadata && resultVerification.metadata.membershipNumber) {
                                const memNum = resultVerification.metadata.membershipNumber;
                                this.logger.info(`  📝 Found membership_number=${memNum}`);

                                if (this.config.dryRun) {
                                    this.logger.info(`  [DRY RUN] Would update usaw_lifters.lifter_id=${lifter.lifter_id}: membership_number=${memNum}`);
                                    clearedLifters = await this.clearCollidingMembershipNumber(lifter.lifter_id, lifter.internal_id, memNum, session);
                                } else {
                                    const { error: memError } = await this.supabase
                                        .from('usaw_lifters')
                                        .update({ membership_number: memNum })
                                        .eq('lifter_id', lifter.lifter_id);

                                    if (memError) {
                                        this.logger.warn(`  ⚠️ Failed to update usaw_lifters.lifter_id=${lifter.lifter_id} membership_number=${memNum}: ${memError.message}`);
                                    } else {
                                        this.logger.info(`  💾 Updated usaw_lifters.lifter_id=${lifter.lifter_id}: membership_number=${memNum}`);
                                        clearedLifters = await this.clearCollidingMembershipNumber(lifter.lifter_id, lifter.internal_id, memNum, session);
                                    }
                                }
                            }

                            // DECONTAMINATION: Check if the verified lifter matches the current result's lifter_id
                            let resultDeleted = false;
                            const deletedLifterIds = new Set();
                            if (result.lifter_id && lifter.lifter_id && result.lifter_id !== lifter.lifter_id) {
                                if (this.config.dryRun) {
                                    this.logger.info(`  [DRY RUN] Would update usaw_meet_results.result_id=${result.result_id}: lifter_id ${result.lifter_id} -> ${lifter.lifter_id} (internal_id=${lifter.internal_id}) and clean up conflicts/orphaned usaw_lifters row if 0 results remain`);
                                    if (session.decontaminationActions) {
                                        session.decontaminationActions.push(`[DRY RUN] ${result.lifter_name} (meet_id=${result.meet_id}): Would update usaw_meet_results.result_id=${result.result_id} (lifter_id ${result.lifter_id} -> ${lifter.lifter_id}, internal_id=${lifter.internal_id}) and clean up conflicts/empty usaw_lifters row`);
                                    }
                                } else {
                                    this.logger.info(`  ♻️ Decontamination: Updating usaw_meet_results.result_id=${result.result_id}: lifter_id ${result.lifter_id} -> ${lifter.lifter_id} (internal_id=${lifter.internal_id})`);

                                    const { error: reassignmentError } = await this.supabase
                                        .from('usaw_meet_results')
                                        .update({ lifter_id: lifter.lifter_id })
                                        .eq('result_id', result.result_id);

                                    let cleanupNeeded = false;

                                    if (reassignmentError) {
                                        if (reassignmentError.message && reassignmentError.message.includes('unique constraint')) {
                                            this.logger.warn(`  ⚠️ Unique constraint conflict: usaw_lifters.lifter_id=${lifter.lifter_id} already has a row in usaw_meet_results for meet_id=${result.meet_id}/weight_class=${result.weight_class}.`);
                                            this.logger.info(`  🗑️ Resolution: Deleting conflicting usaw_meet_results.result_id=${result.result_id} (lifter_id=${result.lifter_id}).`);

                                            const { error: conflictDeleteError } = await this.supabase
                                                .from('usaw_meet_results')
                                                .delete()
                                                .eq('result_id', result.result_id);

                                            if (conflictDeleteError) {
                                                this.logger.error(`  ❌ Failed to delete conflicting usaw_meet_results.result_id=${result.result_id}: ${conflictDeleteError.message}`);
                                            } else {
                                                this.logger.info(`  ✅ Deleted conflicting usaw_meet_results.result_id=${result.result_id}.`);
                                                cleanupNeeded = true;
                                                resultDeleted = true;
                                                session.duplicatesDeleted = (session.duplicatesDeleted || 0) + 1;
                                                if (session.decontaminationActions) {
                                                    session.decontaminationActions.push(`${result.lifter_name} (meet_id=${result.meet_id}): Deleted conflicting usaw_meet_results.result_id=${result.result_id} (lifter_id=${result.lifter_id}; verified lifter_id=${lifter.lifter_id})`);
                                                }
                                            }
                                        } else {
                                            this.logger.error(`  ❌ Failed to update usaw_meet_results.result_id=${result.result_id} lifter_id: ${reassignmentError.message}`);
                                        }
                                    } else {
                                        this.logger.info(`  ✅ Updated usaw_meet_results.result_id=${result.result_id}: lifter_id ${result.lifter_id} -> ${lifter.lifter_id}`);
                                        cleanupNeeded = true;
                                        session.reassigned = (session.reassigned || 0) + 1;
                                        if (session.decontaminationActions) {
                                            session.decontaminationActions.push(`${result.lifter_name} (meet_id=${result.meet_id}): Updated usaw_meet_results.result_id=${result.result_id} (lifter_id ${result.lifter_id} -> ${lifter.lifter_id})`);
                                        }
                                    }

                                    if (cleanupNeeded) {
                                        // PHANTOM CLEANUP: Check if old lifter has any remaining results
                                        // If not, delete the orphaned usaw_lifters row to keep DB clean
                                        const oldLifterId = result.lifter_id;
                                        const { count } = await this.supabase
                                            .from('usaw_meet_results')
                                            .select('*', { count: 'exact', head: true })
                                            .eq('lifter_id', oldLifterId);

                                        if (count === 0) {
                                            this.logger.info(`  🗑️ Orphan Cleanup: usaw_lifters.lifter_id=${oldLifterId} has 0 remaining rows in usaw_meet_results. Deleting...`);
                                            const { error: deleteError } = await this.supabase
                                                .from('usaw_lifters')
                                                .delete()
                                                .eq('lifter_id', oldLifterId);

                                            if (deleteError) {
                                                this.logger.error(`  ❌ Failed to delete orphaned usaw_lifters.lifter_id=${oldLifterId}: ${deleteError.message}`);
                                            } else {
                                                this.logger.info(`  ✅ Deleted orphaned usaw_lifters.lifter_id=${oldLifterId} (0 remaining rows in usaw_meet_results).`);
                                                deletedLifterIds.add(oldLifterId);
                                                session.profilesDeleted = (session.profilesDeleted || 0) + 1;
                                                if (session.decontaminationActions) {
                                                    session.decontaminationActions.push(`${result.lifter_name}: Deleted orphaned usaw_lifters.lifter_id=${oldLifterId} (0 remaining rows in usaw_meet_results)`);
                                                }
                                            }
                                        } else {
                                            this.logger.info(`  ℹ️ Retaining usaw_lifters.lifter_id=${oldLifterId} (${count} remaining row(s) in usaw_meet_results).`);
                                        }
                                    }
                                }
                            }

                            if (clearedLifters.length > 0) {
                                await this.recoverMembershipForClearedLifters(clearedLifters, session, deletedLifterIds, result.result_id);
                            }

                            if (resultDeleted) {
                                success = true;
                                break;
                            }

                            // Check metadata for gender to infer category if unknown
                            let lookupCategory = result.age_category;
                            let metaMsg = '';

                            const isUnknownCategory = !result.age_category || result.age_category === '-' || result.age_category === 'Unknown';
                            if (isUnknownCategory && resultVerification.metadata && resultVerification.metadata.gender) {
                                const gender = resultVerification.metadata.gender;
                                lookupCategory = (gender === 'M') ? "Open Men's" : "Open Women's";
                                metaMsg = ` (Inferred Category: ${lookupCategory})`;
                                this.logger.info(`  🔄 Inferred Age Category from Tier 2 metadata: ${lookupCategory}`);
                            }

                            if (!hasPositiveTotal) {
                                success = true;
                                session.completedWithoutMetadata++;
                                this.logger.info(`ℹ️ Identity verified via Tier 2 for "${result.lifter_name}" (usaw_lifters.lifter_id=${lifter.lifter_id}); skipping Tier 1 metadata lookup because total=0 is not listed in Sport80 division rankings`);
                                break;
                            }

                            // NOW: Re-run Tier 1 (rankings) with the specific verified lifter_id to get metadata
                            this.logger.info(`Running Tier 1 (Base64) with verified usaw_lifters.lifter_id=${lifter.lifter_id}${metaMsg}...`);

                            const tier1Result = await runBase64UrlLookupProtocol(
                                result.lifter_name,
                                [lifter.lifter_id], // Pass verified ID
                                result.meet_id,
                                resultVerification.foundDate || result.date,
                                lookupCategory, // Use inferred or original category
                                result.weight_class,
                                result.body_weight_kg,
                                false, // isFallbackCheck
                                result.total,
                                result.best_snatch,
                                result.best_cj,
                                null, // browser
                                this.config.force, // forceUpdate
                                this.config.dryRun // dryRun
                            );

                            if (tier1Result) {
                                success = true;
                                session.completed++;
                                this.logger.info(`✅ Tier 1 success (after Identity Verification) for ${result.lifter_name}`);
                            } else {
                                // We verified identity but failed to scrape metadata (no total or not in rankings)
                                success = true;
                                session.completedWithoutMetadata++;
                                this.logger.info(`ℹ️ Identity verified, but metadata enrichment skipped (no total or not in rankings) for ${result.lifter_name}`);
                            }
                            break;
                        }
                    }
                }

                if (!success && lifters.length > 0 && hasPositiveTotal) {
                    this.logger.info(`⚠️ Tier 2 failed/skipped. Attempting Tier 1 Discovery for ${lifters.length} candidates...`);

                    // Use the result's category or infer from gender if possible (defaulting to Open if desperate)
                    let discoveryCategory = result.age_category;
                    if ((!discoveryCategory || discoveryCategory === 'Unknown') && result.gender) {
                        discoveryCategory = (result.gender === 'M') ? "Open Men's" : "Open Women's";
                    }

                    const potentialIds = lifters.map(l => l.lifter_id);
                    const tier1Result = await runBase64UrlLookupProtocol(
                        result.lifter_name,
                        potentialIds,
                        result.meet_id,
                        result.date,
                        discoveryCategory,
                        result.weight_class,
                        result.body_weight_kg,
                        false,
                        result.total,
                        result.best_snatch,
                        result.best_cj,
                        null,
                        this.config.force,
                        this.config.dryRun,
                        true // returnUnmatchedScraped: surface newly discovered internal_ids for lifter provisioning
                    );

                    if (tier1Result && (tier1Result.isNewLifterCandidate || tier1Result.resolvedGloballyByInternalId)) {
                        success = await this.handleDiscoveredLifterFromTier1(result, tier1Result, session);
                    } else if (tier1Result) {
                        success = true;
                        session.completed++;
                        this.logger.info(`✅ Tier 1 Discovery Success: Disambiguated/Verified via Rankings Search`);
                    }
                }

                if (!success) {
                    this.logger.warn(`❌ Failed to recover data for ${result.lifter_name}`);
                    session.failed++;
                    this.addToUnresolvedList({
                        result_id: result.result_id,
                        lifter_name: result.lifter_name,
                        date: result.date
                    });
                } else {
                    session.updated++; // Assuming success means update happened in Tier 1
                }

            } catch (error) {
                this.logger.error(`Error processing ${result.lifter_name}: ${error.message}`);
                session.errors.push({ resultId: result.result_id, error: error.message });
            }
        }
    }

    async queryIncompleteResults() {
        // ... (Logic from surgical-strike-wso-scraper.js)

        // Base select with necessary joins
        const selectString = `
            result_id, lifter_id, lifter_name, meet_id, gender, age_category, weight_class, body_weight_kg, competition_age, wso, club_name, total, best_snatch, best_cj, date,
            usaw_lifters (membership_number, internal_id),
            usaw_meets (Level)
        `;

        // TARGET SELECTION
        const targetWso = this.config.missingWso;
        const targetClub = this.config.missingClub;
        const targetAge = this.config.missingAge;
        const targetGender = this.config.missingGender;
        const targetRank = this.config.missingRank;
        const targetMembership = this.config.missingMembership;
        const targetInternalId = this.config.missingInternalId;

        const isExplicitTargeting = targetWso || targetClub || targetAge || targetGender || targetRank || targetMembership || targetInternalId;

        // We will build a list of "Query Generators" to run in parallel and merge
        // This avoids the complex "OR across tables" limitation in PostgREST
        const queriesToRun = [];

        const baseFilter = (q) => {
            q = q.select(selectString).not('meet_id', 'is', null);

            // Zero Total Filter
            if (!this.config.force || this.config.excludeZeroTotal) {
                q = q.filter('total', 'gt', '0');
            }

            // Standard Filters
            if (this.config.meetIds) q = q.in('meet_id', this.config.meetIds);
            if (this.config.athleteNames && this.config.athleteNames.length > 0) {
                const queries = [];
                this.config.athleteNames.forEach(name => {
                    const doubleSpaced = name.replace(/ /g, '  ');
                    if (name !== doubleSpaced) {
                        queries.push(`lifter_name.ilike.${name}`);
                        queries.push(`lifter_name.ilike.${doubleSpaced}`);
                    } else {
                        queries.push(`lifter_name.ilike.${name}`);
                    }
                });
                if (queries.length > 0) {
                    q = q.or(queries.join(','));
                }
            }
            if (this.config.genderFilter) q = q.eq('gender', this.config.genderFilter);
            if (this.config.startDate) q = q.gte('date', this.config.startDate);
            if (this.config.endDate) q = q.lte('date', this.config.endDate);
            if (this.config.maxResults) q = q.limit(this.config.maxResults);

            return q;
        };

        // 1. FORCE MODE WITH SCOPE OR MEMBERSHIP DUPLICATES MODE
        // If --force is used with specific targets (meet or athlete), or if --membership-duplicates is set,
        // process ALL results matching the scope regardless of whether they have missing data.
        const isForcedScope = (this.config.force && (this.config.meetIds || this.config.athleteName)) || this.config.membershipDuplicates;

        if (isForcedScope) {
            if (this.config.membershipDuplicates) {
                this.logger.info('🎯 Membership Duplicates Mode: Identifying usaw_lifters rows with colliding membership_number values...');

                // Paginate all non-null membership_number rows to avoid the 1,000-row PostgREST cap
                const lifterData = [];
                const PAGE_SIZE = 1000;
                let offset = 0;
                let lifterError = null;
                while (true) {
                    const { data, error } = await this.supabase
                        .from('usaw_lifters')
                        .select('lifter_id, membership_number')
                        .not('membership_number', 'is', null)
                        .filter('membership_number', 'gt', 0)
                        .order('lifter_id', { ascending: true })
                        .range(offset, offset + PAGE_SIZE - 1);

                    if (error) {
                        lifterError = error;
                        break;
                    }
                    if (!data || data.length === 0) break;
                    lifterData.push(...data);
                    if (data.length < PAGE_SIZE) break;
                    offset += PAGE_SIZE;
                }

                if (lifterError) {
                    this.logger.error(`Failed to query usaw_lifters for membership_number collisions: ${lifterError.message}`);
                } else {
                    this.logger.info(`  📊 Scanned ${lifterData.length} usaw_lifters row(s) with positive membership_number.`);
                    const membershipGroups = {};
                    lifterData.forEach(l => {
                        const mn = l.membership_number;
                        if (!membershipGroups[mn]) membershipGroups[mn] = [];
                        membershipGroups[mn].push(l.lifter_id);
                    });

                    const subordinateIds = [];
                    let duplicateCount = 0;
                    Object.entries(membershipGroups).forEach(([mn, ids]) => {
                        if (ids.length > 1) {
                            subordinateIds.push(...ids);
                            duplicateCount++;
                        }
                    });

                    this.logger.info(`  🔍 Found ${duplicateCount} colliding membership_number value(s) shared across ${subordinateIds.length} usaw_lifters row(s).`);

                    if (subordinateIds.length > 0) {
                        const batchSize = 100;
                        for (let i = 0; i < subordinateIds.length; i += batchSize) {
                            const batch = subordinateIds.slice(i, i + batchSize);
                            let q = this.supabase.from('usaw_meet_results');
                            q = baseFilter(q);
                            q = q.in('lifter_id', batch);
                            queriesToRun.push({ name: `Duplicate Batch ${i/batchSize + 1}`, query: q });
                        }
                    }
                }
            } else {
                this.logger.info('💪 Force Mode with Scope detected: Bypassing "missing data" checks.');
                let q = this.supabase.from('usaw_meet_results');
                q = baseFilter(q);

                // We still need to select the right columns to make the processing logic work
                q = q.select(`
                    result_id, lifter_id, lifter_name, meet_id, gender, age_category, weight_class, body_weight_kg, competition_age, wso, club_name, total, best_snatch, best_cj, date,
                    usaw_lifters (membership_number, internal_id),
                    usaw_meets (Level)
                `);

                queriesToRun.push({ name: 'Forced Scope Query', query: q });
            }

        } else {
            // STANDARD MODE (Existing Logic)

            // 1. LOCAL MISSING COLUMNS QUERY
            // Include if ANY local target is set OR if we are in Default Mode
            const runLocalQuery = !isExplicitTargeting || (targetWso || targetClub || targetAge || targetGender || targetRank);

            if (runLocalQuery) {
                let q = this.supabase.from('usaw_meet_results');
                q = baseFilter(q);

                const filterParts = [];
                if (!isExplicitTargeting) {
                    // DEFAULT SET (Local)
                    this.logger.info('🎯 No specific targets set. Using Default Set: WSO, Age, Gender, Membership, Internal ID');
                    filterParts.push('wso.is.null');
                    filterParts.push('wso.eq.');
                    filterParts.push('competition_age.is.null');
                    filterParts.push('gender.is.null');
                } else {
                    // EXPLICIT LOCAL
                    if (targetWso) {
                        filterParts.push('wso.is.null');
                        filterParts.push('wso.eq.');
                    }
                    if (targetClub) filterParts.push('club_name.is.null');
                    if (targetAge) filterParts.push('competition_age.is.null');
                    if (targetGender) filterParts.push('gender.is.null');
                    if (targetRank) filterParts.push('national_rank.is.null');
                }

                if (filterParts.length > 0) {
                    q = q.or(filterParts.join(','));
                    queriesToRun.push({ name: 'Local Missing', query: q });
                }
            }

            // 2. REMOTE MISSING QUERY: MEMBERSHIP
            // Explicit or Default
            if (!isExplicitTargeting || targetMembership) {
                let q = this.supabase.from('usaw_meet_results');
                q = baseFilter(q);

                q = q.select(`
                    result_id, lifter_id, lifter_name, meet_id, gender, age_category, weight_class, body_weight_kg, competition_age, wso, club_name, total, best_snatch, best_cj, date,
                    usaw_lifters!inner(membership_number, internal_id),
                    usaw_meets(Level)
                `);

                q = q.filter('usaw_lifters.membership_number', 'is', 'null');
                queriesToRun.push({ name: 'Missing Membership', query: q });
            }

            // 3. REMOTE MISSING QUERY: INTERNAL ID
            // Explicit or Default
            if (!isExplicitTargeting || targetInternalId) {
                let q = this.supabase.from('usaw_meet_results');
                q = baseFilter(q);

                q = q.select(`
                    result_id, lifter_id, lifter_name, meet_id, gender, age_category, weight_class, body_weight_kg, competition_age, wso, club_name, total, best_snatch, best_cj, date,
                    usaw_lifters!inner(membership_number, internal_id),
                    usaw_meets(Level)
                `);

                q = q.filter('usaw_lifters.internal_id', 'is', 'null');
                queriesToRun.push({ name: 'Missing Internal ID', query: q });
            }
        }

        // EXECUTE ALL QUERIES
        this.logger.info(`🚀 Executing ${queriesToRun.length} parallel queries...`);
        const resultsArray = await Promise.all(queriesToRun.map(async (item) => {
            const { data, error } = await item.query;
            if (error) {
                this.logger.error(`Query '${item.name}' failed: ${error.message}`);
                return [];
            }
            return data || [];
        }));

        // MERGE AND DEDUPLICATE
        const distinctMap = new Map();
        resultsArray.flat().forEach(r => {
            if (!distinctMap.has(r.result_id)) {
                distinctMap.set(r.result_id, r);
            }
        });

        let finalData = Array.from(distinctMap.values());

        // Filter out skip list (unless forced or targeting membership duplicates)
        if (!this.config.force && !this.config.membershipDuplicates) {
            finalData = finalData.filter(r => !this.skipList.has(r.result_id));
        }

        this.logger.info(`✅ Found ${finalData.length} unique results needing processing.`);
        return finalData;
    }

    async handleDiscoveredLifterFromTier1(result, tier1Result, session) {
        const scraped = tier1Result.scrapedData || {};
        const newInternalId = scraped.internalId;
        let memNum = scraped.membershipNumber || null;

        // If rankings row did not include membership_number, check the newly discovered member page once
        if (!memNum && newInternalId) {
            const memberVerification = await verifyLifterParticipationInMeet(
                newInternalId,
                result.meet_id,
                result.lifter_name,
                result.weight_class,
                result.total,
                result.best_snatch,
                result.best_cj
            );
            if (memberVerification?.metadata?.membershipNumber) {
                memNum = memberVerification.metadata.membershipNumber;
                this.logger.info(`  📝 Recovered membership_number=${memNum} from Sport80 member/${newInternalId}`);
            }
        }

        const metadataUpdate = {};
        if (scraped.club) metadataUpdate.club_name = scraped.club;
        if (scraped.wso) metadataUpdate.wso = scraped.wso;
        if (scraped.gender) metadataUpdate.gender = scraped.gender;
        if (scraped.nationalRank) metadataUpdate.national_rank = parseInt(scraped.nationalRank, 10);
        if (scraped.competitionAge) metadataUpdate.competition_age = parseInt(scraped.competitionAge, 10);

        if (tier1Result.isNewLifterCandidate) {
            if (this.config.dryRun) {
                this.logger.info(`  [DRY RUN] Would insert usaw_lifters row for "${result.lifter_name}" (internal_id=${newInternalId}, membership_number=${memNum || 'null'})`);
                this.logger.info(`  [DRY RUN] Would update usaw_meet_results.result_id=${result.result_id}: lifter_id ${result.lifter_id} -> <new lifter_id>, columns=[${Object.keys(metadataUpdate).join(', ') || 'none'}]`);
                if (session.decontaminationActions) {
                    session.decontaminationActions.push(`[DRY RUN] ${result.lifter_name} (meet_id=${result.meet_id}): Would insert usaw_lifters row (internal_id=${newInternalId}, membership_number=${memNum || 'null'}) and update usaw_meet_results.result_id=${result.result_id} from lifter_id=${result.lifter_id}`);
                }
                if (memNum) {
                    const clearedLifters = await this.clearCollidingMembershipNumber(null, newInternalId, memNum, session);
                    if (clearedLifters.length > 0) {
                        await this.recoverMembershipForClearedLifters(clearedLifters, session, new Set(), result.result_id);
                    }
                }
                session.completed++;
                return true;
            }

            const { data: createdLifter, error: createErr } = await this.supabase
                .from('usaw_lifters')
                .insert({
                    athlete_name: result.lifter_name,
                    internal_id: newInternalId,
                    membership_number: memNum
                })
                .select('lifter_id')
                .single();

            if (createErr || !createdLifter) {
                this.logger.error(`  ❌ Failed to insert usaw_lifters row for "${result.lifter_name}" (internal_id=${newInternalId}): ${createErr?.message || 'unknown error'}`);
                return false;
            }

            this.logger.info(`  🆕 Created usaw_lifters.lifter_id=${createdLifter.lifter_id} for "${result.lifter_name}" (internal_id=${newInternalId}, membership_number=${memNum || 'null'})`);
            let clearedLifters = [];
            if (memNum) {
                clearedLifters = await this.clearCollidingMembershipNumber(createdLifter.lifter_id, newInternalId, memNum, session);
            }
            const resultUpdate = { ...metadataUpdate, lifter_id: createdLifter.lifter_id };
            const { error: resUpdErr } = await this.supabase
                .from('usaw_meet_results')
                .update(resultUpdate)
                .eq('result_id', result.result_id);

            if (resUpdErr) {
                this.logger.error(`  ❌ Failed to update usaw_meet_results.result_id=${result.result_id} (lifter_id=${createdLifter.lifter_id}): ${resUpdErr.message}`);
                return false;
            }

            this.logger.info(`  ✅ Updated usaw_meet_results.result_id=${result.result_id}: lifter_id ${result.lifter_id} -> ${createdLifter.lifter_id}, columns=[${Object.keys(metadataUpdate).join(', ') || 'none'}]`);
            session.reassigned = (session.reassigned || 0) + 1;
            if (session.decontaminationActions) {
                session.decontaminationActions.push(`${result.lifter_name} (meet_id=${result.meet_id}): Updated usaw_meet_results.result_id=${result.result_id} (lifter_id ${result.lifter_id} -> ${createdLifter.lifter_id}, internal_id=${newInternalId})`);
            }
            const deletedLifterIds = new Set();
            if (result.lifter_id && result.lifter_id !== createdLifter.lifter_id) {
                const { count } = await this.supabase
                    .from('usaw_meet_results')
                    .select('*', { count: 'exact', head: true })
                    .eq('lifter_id', result.lifter_id);
                if (count === 0) {
                    const { error: delErr } = await this.supabase
                        .from('usaw_lifters')
                        .delete()
                        .eq('lifter_id', result.lifter_id);
                    if (delErr) {
                        this.logger.error(`  ❌ Failed to delete orphaned usaw_lifters.lifter_id=${result.lifter_id}: ${delErr.message}`);
                    } else {
                        this.logger.info(`  🗑️ Deleted orphaned usaw_lifters.lifter_id=${result.lifter_id} (0 remaining rows in usaw_meet_results)`);
                        deletedLifterIds.add(result.lifter_id);
                        session.profilesDeleted = (session.profilesDeleted || 0) + 1;
                        if (session.decontaminationActions) {
                            session.decontaminationActions.push(`${result.lifter_name}: Deleted orphaned usaw_lifters.lifter_id=${result.lifter_id} (0 remaining rows in usaw_meet_results)`);
                        }
                    }
                }
            }
            if (clearedLifters.length > 0) {
                await this.recoverMembershipForClearedLifters(clearedLifters, session, deletedLifterIds, result.result_id);
            }
            session.completed++;
            return true;
        }

        if (tier1Result.resolvedGloballyByInternalId) {
            const targetLifterId = tier1Result.lifterId;
            if (this.config.dryRun) {
                this.logger.info(`  [DRY RUN] Would update usaw_meet_results.result_id=${result.result_id}: lifter_id ${result.lifter_id} -> ${targetLifterId} (internal_id=${newInternalId}), columns=[${Object.keys(metadataUpdate).join(', ') || 'none'}]`);
                if (session.decontaminationActions) {
                    session.decontaminationActions.push(`[DRY RUN] ${result.lifter_name} (meet_id=${result.meet_id}): Would update usaw_meet_results.result_id=${result.result_id} (lifter_id ${result.lifter_id} -> ${targetLifterId}, internal_id=${newInternalId})`);
                }
                if (memNum) {
                    this.logger.info(`  [DRY RUN] Would update usaw_lifters.lifter_id=${targetLifterId}: membership_number=${memNum}`);
                    const clearedLifters = await this.clearCollidingMembershipNumber(targetLifterId, newInternalId, memNum, session);
                    if (clearedLifters.length > 0) {
                        await this.recoverMembershipForClearedLifters(clearedLifters, session, new Set(), result.result_id);
                    }
                }
                session.completed++;
                return true;
            }

            let clearedLifters = [];
            if (memNum) {
                const { error: memErr } = await this.supabase
                    .from('usaw_lifters')
                    .update({ membership_number: memNum })
                    .eq('lifter_id', targetLifterId);
                if (memErr) {
                    this.logger.warn(`  ⚠️ Failed to update usaw_lifters.lifter_id=${targetLifterId} membership_number=${memNum}: ${memErr.message}`);
                } else {
                    this.logger.info(`  💾 Updated usaw_lifters.lifter_id=${targetLifterId}: membership_number=${memNum}`);
                    clearedLifters = await this.clearCollidingMembershipNumber(targetLifterId, newInternalId, memNum, session);
                }
            }

            const resultUpdate = { ...metadataUpdate, lifter_id: targetLifterId };
            const { error: resUpdErr } = await this.supabase
                .from('usaw_meet_results')
                .update(resultUpdate)
                .eq('result_id', result.result_id);

            if (resUpdErr) {
                this.logger.error(`  ❌ Failed to update usaw_meet_results.result_id=${result.result_id} (lifter_id=${targetLifterId}): ${resUpdErr.message}`);
                return false;
            }

            this.logger.info(`  ✅ Updated usaw_meet_results.result_id=${result.result_id}: lifter_id ${result.lifter_id} -> ${targetLifterId}, columns=[${Object.keys(metadataUpdate).join(', ') || 'none'}]`);
            session.reassigned = (session.reassigned || 0) + 1;
            if (session.decontaminationActions) {
                session.decontaminationActions.push(`${result.lifter_name} (meet_id=${result.meet_id}): Updated usaw_meet_results.result_id=${result.result_id} (lifter_id ${result.lifter_id} -> ${targetLifterId}, internal_id=${newInternalId})`);
            }
            const deletedLifterIds = new Set();
            if (result.lifter_id && result.lifter_id !== targetLifterId) {
                const { count } = await this.supabase
                    .from('usaw_meet_results')
                    .select('*', { count: 'exact', head: true })
                    .eq('lifter_id', result.lifter_id);
                if (count === 0) {
                    const { error: delErr } = await this.supabase
                        .from('usaw_lifters')
                        .delete()
                        .eq('lifter_id', result.lifter_id);
                    if (delErr) {
                        this.logger.error(`  ❌ Failed to delete orphaned usaw_lifters.lifter_id=${result.lifter_id}: ${delErr.message}`);
                    } else {
                        this.logger.info(`  🗑️ Deleted orphaned usaw_lifters.lifter_id=${result.lifter_id} (0 remaining rows in usaw_meet_results)`);
                        deletedLifterIds.add(result.lifter_id);
                        session.profilesDeleted = (session.profilesDeleted || 0) + 1;
                        if (session.decontaminationActions) {
                            session.decontaminationActions.push(`${result.lifter_name}: Deleted orphaned usaw_lifters.lifter_id=${result.lifter_id} (0 remaining rows in usaw_meet_results)`);
                        }
                    }
                }
            }
            if (clearedLifters.length > 0) {
                await this.recoverMembershipForClearedLifters(clearedLifters, session, deletedLifterIds, result.result_id);
            }
            session.completed++;
            return true;
        }

        return false;
    }

    async clearCollidingMembershipNumber(verifiedLifterId, verifiedInternalId, membershipNumber, session) {
        const clearedLifters = [];
        if (!membershipNumber) return clearedLifters;

        let lookupQuery = this.supabase
            .from('usaw_lifters')
            .select('lifter_id, athlete_name, internal_id, membership_number')
            .eq('membership_number', membershipNumber);

        if (verifiedLifterId !== null && verifiedLifterId !== undefined) {
            lookupQuery = lookupQuery.neq('lifter_id', verifiedLifterId);
        }

        const { data: collidingRows, error: lookupError } = await lookupQuery;

        if (lookupError) {
            this.logger.warn(`  ⚠️ Failed to check colliding usaw_lifters.membership_number=${membershipNumber}: ${lookupError.message}`);
            return clearedLifters;
        }

        if (!collidingRows || collidingRows.length === 0) return clearedLifters;

        const ownerLabel = verifiedLifterId !== null && verifiedLifterId !== undefined
            ? `lifter_id=${verifiedLifterId}`
            : 'new lifter_id';

        for (const row of collidingRows) {
            // Only clear if the colliding row has a different internal_id (or null internal_id)
            if (verifiedInternalId && row.internal_id && String(row.internal_id) === String(verifiedInternalId)) {
                continue;
            }

            if (this.config.dryRun) {
                this.logger.info(`  [DRY RUN] Would clear colliding usaw_lifters.membership_number=${membershipNumber} from lifter_id=${row.lifter_id} (internal_id=${row.internal_id || 'null'}); verified owner is ${ownerLabel} (internal_id=${verifiedInternalId || 'null'})`);
                if (session && session.decontaminationActions) {
                    session.decontaminationActions.push(`[DRY RUN] usaw_lifters.lifter_id=${row.lifter_id} (internal_id=${row.internal_id || 'null'}): Would clear colliding membership_number=${membershipNumber} (verified owner: ${ownerLabel}, internal_id=${verifiedInternalId || 'null'})`);
                }
                clearedLifters.push({
                    lifter_id: row.lifter_id,
                    athlete_name: row.athlete_name,
                    internal_id: row.internal_id
                });
                continue;
            }

            const { error: clearError } = await this.supabase
                .from('usaw_lifters')
                .update({ membership_number: null })
                .eq('lifter_id', row.lifter_id);

            if (clearError) {
                this.logger.warn(`  ⚠️ Failed to clear colliding usaw_lifters.membership_number=${membershipNumber} from lifter_id=${row.lifter_id}: ${clearError.message}`);
            } else {
                this.logger.info(`  🧹 Cleared colliding usaw_lifters.membership_number=${membershipNumber} from lifter_id=${row.lifter_id} (internal_id=${row.internal_id || 'null'}); verified owner is ${ownerLabel} (internal_id=${verifiedInternalId || 'null'})`);
                if (session && session.decontaminationActions) {
                    session.decontaminationActions.push(`usaw_lifters.lifter_id=${row.lifter_id} (internal_id=${row.internal_id || 'null'}): Cleared colliding membership_number=${membershipNumber} (verified owner: ${ownerLabel}, internal_id=${verifiedInternalId || 'null'})`);
                }
                clearedLifters.push({
                    lifter_id: row.lifter_id,
                    athlete_name: row.athlete_name,
                    internal_id: row.internal_id
                });
            }
        }

        return clearedLifters;
    }

    async recoverMembershipForClearedLifters(clearedLifters, session, deletedLifterIds = new Set(), excludeResultId = null, visitedLifterIds = new Set()) {
        for (const clearedLifter of clearedLifters) {
            if (!clearedLifter || !clearedLifter.lifter_id) continue;
            if (deletedLifterIds && deletedLifterIds.has(clearedLifter.lifter_id)) continue;
            if (visitedLifterIds.has(clearedLifter.lifter_id)) continue;
            visitedLifterIds.add(clearedLifter.lifter_id);

            await this.recoverMembershipForClearedLifter(clearedLifter, session, excludeResultId, visitedLifterIds);
        }
    }

    async recoverMembershipForClearedLifter(clearedLifter, session, excludeResultId = null, visitedLifterIds = new Set()) {
        const lifterId = clearedLifter.lifter_id;
        const internalId = clearedLifter.internal_id;

        const { data: remainingResults, error: resError } = await this.supabase
            .from('usaw_meet_results')
            .select('result_id, lifter_id, lifter_name, meet_id, gender, age_category, weight_class, body_weight_kg, total, best_snatch, best_cj, date')
            .eq('lifter_id', lifterId)
            .not('meet_id', 'is', null)
            .order('date', { ascending: false });

        if (resError) {
            this.logger.warn(`  ⚠️ Failed to query remaining usaw_meet_results for usaw_lifters.lifter_id=${lifterId}: ${resError.message}`);
            return;
        }

        let candidates = (remainingResults || []).filter(r => !this.config.dryRun || r.result_id !== excludeResultId);
        if (candidates.length === 0) {
            this.logger.info(`  ℹ️ No remaining rows in usaw_meet_results for usaw_lifters.lifter_id=${lifterId}; skipping membership_number recovery.`);
            return;
        }

        // Prioritize positive-total results first (Sport80 division rankings only list total > 0)
        candidates.sort((a, b) => {
            const aPos = parseFloat(a.total) > 0 ? 1 : 0;
            const bPos = parseFloat(b.total) > 0 ? 1 : 0;
            if (aPos !== bPos) return bPos - aPos;
            return String(b.date || '').localeCompare(String(a.date || ''));
        });

        this.logger.info(`  🔎 Attempting membership_number recovery for usaw_lifters.lifter_id=${lifterId} (internal_id=${internalId || 'null'}) across up to ${candidates.length} remaining usaw_meet_results row(s)...`);

        for (let i = 0; i < candidates.length; i++) {
            const res = candidates[i];
            let recoveredMemNum = null;

            if (internalId) {
                const verification = await verifyLifterParticipationInMeet(
                    internalId,
                    res.meet_id,
                    res.lifter_name,
                    res.weight_class,
                    res.total,
                    res.best_snatch,
                    res.best_cj
                );

                if (!verification || !verification.verified) {
                    this.logger.info(`  ℹ️ Recovery scan [${i + 1}/${candidates.length}]: usaw_meet_results.result_id=${res.result_id} (meet_id=${res.meet_id}) not found on Sport80 member/${internalId}; checking next result...`);
                    continue;
                }

                if (verification.metadata && verification.metadata.membershipNumber) {
                    recoveredMemNum = verification.metadata.membershipNumber;
                } else {
                    let lookupCategory = res.age_category;
                    const isUnknownCategory = !res.age_category || res.age_category === '-' || res.age_category === 'Unknown';
                    if (isUnknownCategory && verification.metadata && verification.metadata.gender) {
                        lookupCategory = verification.metadata.gender === 'M' ? "Open Men's" : "Open Women's";
                    }

                    const tier1Recovery = await runBase64UrlLookupProtocol(
                        res.lifter_name,
                        [lifterId],
                        res.meet_id,
                        verification.foundDate || res.date,
                        lookupCategory,
                        res.weight_class,
                        res.body_weight_kg,
                        false,
                        res.total,
                        res.best_snatch,
                        res.best_cj,
                        null,
                        true,
                        this.config.dryRun
                    );

                    if (tier1Recovery && tier1Recovery.scrapedData && tier1Recovery.scrapedData.membershipNumber) {
                        recoveredMemNum = tier1Recovery.scrapedData.membershipNumber;
                    } else if (!this.config.dryRun) {
                        const { data: refreshed } = await this.supabase
                            .from('usaw_lifters')
                            .select('membership_number')
                            .eq('lifter_id', lifterId)
                            .single();
                        if (refreshed && refreshed.membership_number) {
                            recoveredMemNum = refreshed.membership_number;
                        }
                    }
                }
            } else {
                let lookupCategory = res.age_category;
                if ((!lookupCategory || lookupCategory === '-' || lookupCategory === 'Unknown') && res.gender) {
                    lookupCategory = res.gender === 'M' ? "Open Men's" : "Open Women's";
                }

                const tier1Recovery = await runBase64UrlLookupProtocol(
                    res.lifter_name,
                    [lifterId],
                    res.meet_id,
                    res.date,
                    lookupCategory,
                    res.weight_class,
                    res.body_weight_kg,
                    false,
                    res.total,
                    res.best_snatch,
                    res.best_cj,
                    null,
                    true,
                    this.config.dryRun
                );

                if (tier1Recovery && tier1Recovery.scrapedData && tier1Recovery.scrapedData.membershipNumber) {
                    recoveredMemNum = tier1Recovery.scrapedData.membershipNumber;
                } else if (!this.config.dryRun) {
                    const { data: refreshed } = await this.supabase
                        .from('usaw_lifters')
                        .select('membership_number')
                        .eq('lifter_id', lifterId)
                        .single();
                    if (refreshed && refreshed.membership_number) {
                        recoveredMemNum = refreshed.membership_number;
                    }
                }
            }

            if (recoveredMemNum) {
                if (this.config.dryRun) {
                    this.logger.info(`  [DRY RUN] Would recover usaw_lifters.lifter_id=${lifterId} (internal_id=${internalId || 'null'}): membership_number=${recoveredMemNum} via usaw_meet_results.result_id=${res.result_id} (meet_id=${res.meet_id}); stopping scan (${candidates.length - i - 1} remaining result(s) skipped)`);
                    if (session && session.decontaminationActions) {
                        session.decontaminationActions.push(`[DRY RUN] usaw_lifters.lifter_id=${lifterId} (internal_id=${internalId || 'null'}): Would recover membership_number=${recoveredMemNum} via result_id=${res.result_id} (meet_id=${res.meet_id})`);
                    }
                    const cascadingCleared = await this.clearCollidingMembershipNumber(lifterId, internalId, recoveredMemNum, session);
                    if (cascadingCleared.length > 0) {
                        await this.recoverMembershipForClearedLifters(cascadingCleared, session, new Set(), res.result_id, visitedLifterIds);
                    }
                    return;
                }

                const { error: updErr } = await this.supabase
                    .from('usaw_lifters')
                    .update({ membership_number: recoveredMemNum })
                    .eq('lifter_id', lifterId);

                if (updErr) {
                    this.logger.warn(`  ⚠️ Failed to persist recovered usaw_lifters.lifter_id=${lifterId} membership_number=${recoveredMemNum}: ${updErr.message}`);
                    continue;
                }

                this.logger.info(`  ✅ Recovered usaw_lifters.lifter_id=${lifterId} (internal_id=${internalId || 'null'}): membership_number=${recoveredMemNum} via usaw_meet_results.result_id=${res.result_id} (meet_id=${res.meet_id}); stopping scan (${candidates.length - i - 1} remaining result(s) skipped)`);
                if (session && session.decontaminationActions) {
                    session.decontaminationActions.push(`usaw_lifters.lifter_id=${lifterId} (internal_id=${internalId || 'null'}): Recovered membership_number=${recoveredMemNum} via result_id=${res.result_id} (meet_id=${res.meet_id})`);
                }

                const cascadingCleared = await this.clearCollidingMembershipNumber(lifterId, internalId, recoveredMemNum, session);
                if (cascadingCleared.length > 0) {
                    await this.recoverMembershipForClearedLifters(cascadingCleared, session, new Set(), res.result_id, visitedLifterIds);
                }
                return;
            }

            this.logger.info(`  ℹ️ Recovery scan [${i + 1}/${candidates.length}]: no membership_number found for usaw_lifters.lifter_id=${lifterId} via usaw_meet_results.result_id=${res.result_id} (meet_id=${res.meet_id}); checking next result...`);
        }

        this.logger.warn(`  ⚠️ Exhausted ${candidates.length} remaining usaw_meet_results row(s) for usaw_lifters.lifter_id=${lifterId} (internal_id=${internalId || 'null'}) without recovering membership_number.`);
    }

    normalizeNameForComparison(name) {
        return String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();
    }

    buildNameVariants(lifterName) {
        const collapsed = String(lifterName || '').replace(/\s+/g, ' ').trim();
        if (!collapsed) return [];
        const variants = new Set([collapsed]);
        const doubleSpaced = collapsed.replace(/ /g, '  ');
        if (doubleSpaced !== collapsed) variants.add(doubleSpaced);
        if (lifterName && lifterName.trim()) variants.add(lifterName.trim());
        return Array.from(variants);
    }

    async runInternalIdDuplicatesMode(session) {
        this.logger.info('🎯 Internal ID Duplicates Mode: Scanning public.usaw_lifters for colliding internal_id values...');

        // Paginate all non-null internal_id rows to avoid the 1,000-row query cap
        const allLifters = [];
        const PAGE_SIZE = 1000;
        let offset = 0;
        while (true) {
            const { data, error } = await this.supabase
                .from('usaw_lifters')
                .select('lifter_id, athlete_name, internal_id, membership_number')
                .not('internal_id', 'is', null)
                .order('lifter_id', { ascending: true })
                .range(offset, offset + PAGE_SIZE - 1);

            if (error) {
                throw new Error(`Failed to query public.usaw_lifters for duplicate internal_id scan: ${error.message}`);
            }
            if (!data || data.length === 0) break;
            allLifters.push(...data);
            if (data.length < PAGE_SIZE) break;
            offset += PAGE_SIZE;
        }

        const groupsByInternalId = new Map();
        for (const row of allLifters) {
            const key = String(row.internal_id);
            if (!groupsByInternalId.has(key)) groupsByInternalId.set(key, []);
            groupsByInternalId.get(key).push(row);
        }

        let duplicateGroups = Array.from(groupsByInternalId.entries())
            .filter(([, rows]) => rows.length > 1)
            .map(([internalId, rows]) => ({ internalId: Number(internalId), rows }));

        // Optional --athlete-name scoping
        if (this.config.athleteNames && this.config.athleteNames.length > 0) {
            const targetNorms = new Set(this.config.athleteNames.map(n => this.normalizeNameForComparison(n)));
            duplicateGroups = duplicateGroups.filter(g =>
                g.rows.some(r => targetNorms.has(this.normalizeNameForComparison(r.athlete_name)))
            );
        }

        // Sort largest groups first, then internal_id ascending
        duplicateGroups.sort((a, b) => (b.rows.length - a.rows.length) || (a.internalId - b.internalId));

        session.groupsFound = duplicateGroups.length;
        this.logger.info(`  🔍 Found ${duplicateGroups.length} duplicate internal_id group(s) across ${allLifters.length} usaw_lifters row(s).`);

        if (this.config.maxResults && duplicateGroups.length > this.config.maxResults) {
            this.logger.info(`  ⚙️ Applying --max-results=${this.config.maxResults} limit to duplicate internal_id groups.`);
            duplicateGroups = duplicateGroups.slice(0, this.config.maxResults);
        }

        for (const group of duplicateGroups) {
            this.logger.info(`\n--- Processing internal_id=${group.internalId} (${group.rows.length} usaw_lifters rows) ---`);
            await this.consolidateDuplicateInternalId(group.internalId, session, group.rows);
        }
    }

    async migrateAthleteAliases(fromLifterId, toLifterId) {
        const { data: aliases, error: aliasFetchErr } = await this.supabase
            .from('athlete_aliases')
            .select('id, iwf_db_lifter_id, owlcms_lifter_id')
            .eq('usaw_lifter_id', fromLifterId);

        if (aliasFetchErr) {
            this.logger.warn(`  ⚠️ Failed to query public.athlete_aliases for usaw_lifter_id=${fromLifterId}: ${aliasFetchErr.message}`);
            return;
        }
        if (!aliases || aliases.length === 0) return;

        for (const alias of aliases) {
            const { error: updErr } = await this.supabase
                .from('athlete_aliases')
                .update({ usaw_lifter_id: toLifterId })
                .eq('id', alias.id);

            if (updErr) {
                if (updErr.message && (updErr.message.includes('unique') || updErr.message.includes('duplicate'))) {
                    await this.supabase.from('athlete_aliases').delete().eq('id', alias.id);
                    this.logger.info(`  🗑️ Deleted colliding public.athlete_aliases.id=${alias.id} during usaw_lifter_id ${fromLifterId} -> ${toLifterId} migration`);
                } else {
                    this.logger.warn(`  ⚠️ Failed to migrate public.athlete_aliases.id=${alias.id}: ${updErr.message}`);
                }
            } else {
                this.logger.info(`  🔗 Migrated public.athlete_aliases.id=${alias.id}: usaw_lifter_id ${fromLifterId} -> ${toLifterId}`);
            }
        }
    }

    async stageDuplicateInternalIdForReview(canonical, dup, internalId, memConflicts, session) {
        const category = memConflicts ? 'duplicate_profile' : 'name_change_merge';
        const displayFormerName = !memConflicts;
        const canonicalMem = canonical.membership_number ? String(canonical.membership_number).trim() : null;
        const dupMem = dup.membership_number ? String(dup.membership_number).trim() : null;
        const memDisplay = canonicalMem || dupMem || 'N/A';

        const title = memConflicts
            ? `Duplicate Profile Records: ${canonical.athlete_name} (Member #${memDisplay})`
            : `Name Change: "${dup.athlete_name}" → "${canonical.athlete_name}" (Member #${memDisplay})`;

        const evidence = {
            primary_name: dup.athlete_name,
            former_name: dup.athlete_name,
            candidate_name: canonical.athlete_name,
            canonical_name: canonical.athlete_name,
            membership_number: canonicalMem || dupMem || null,
            internal_ids: [Number(internalId)],
            display_former_name: displayFormerName
        };

        // Check for existing PENDING ticket for this lifter pair + category
        const { data: existingTickets, error: checkErr } = await this.supabase
            .from('admin_review_queue')
            .select('id, primary_entity_id, candidate_entity_id')
            .eq('category', category)
            .eq('status', 'PENDING')
            .or(`and(primary_entity_id.eq.${dup.lifter_id},candidate_entity_id.eq.${canonical.lifter_id}),and(primary_entity_id.eq.${canonical.lifter_id},candidate_entity_id.eq.${dup.lifter_id})`);

        if (checkErr) {
            this.logger.warn(`  ⚠️ Failed to check existing public.admin_review_queue tickets for internal_id=${internalId}: ${checkErr.message}`);
        } else if (existingTickets && existingTickets.length > 0) {
            this.logger.info(`  ⏭️ Skipping public.admin_review_queue insert: PENDING ${category} ticket #${existingTickets[0].id} already exists for lifter_id=${dup.lifter_id} -> ${canonical.lifter_id} (internal_id=${internalId})`);
            if (session) {
                session.skipped = (session.skipped || 0) + 1;
                session.processed = (session.processed || 0) + 1;
            }
            return;
        }

        if (this.config.dryRun) {
            this.logger.info(`  [DRY RUN] Would stage public.admin_review_queue (${category}): "${title}" (primary_entity_id=${dup.lifter_id}, candidate_entity_id=${canonical.lifter_id}, internal_id=${internalId})`);
            if (session) {
                session.dryRunActionsCount = (session.dryRunActionsCount || 0) + 1;
                session.stagedForReview = (session.stagedForReview || 0) + 1;
                session.processed = (session.processed || 0) + 1;
                if (session.decontaminationActions) {
                    session.decontaminationActions.push(`[DRY RUN] internal_id=${internalId}: Would stage ${category} ticket (${dup.lifter_id} "${dup.athlete_name}" -> ${canonical.lifter_id} "${canonical.athlete_name}")`);
                }
            }
            return;
        }

        const { data: inserted, error: insErr } = await this.supabase
            .from('admin_review_queue')
            .insert({
                category,
                title,
                status: 'PENDING',
                primary_entity_type: 'usaw_lifters',
                primary_entity_id: dup.lifter_id,
                candidate_entity_type: 'usaw_lifters',
                candidate_entity_id: canonical.lifter_id,
                confidence_score: memConflicts ? 80 : 95,
                evidence
            })
            .select('id')
            .single();

        if (insErr) {
            this.logger.error(`  ❌ Failed to insert public.admin_review_queue (${category}) for internal_id=${internalId}: ${insErr.message}`);
            if (session) {
                session.failed = (session.failed || 0) + 1;
                session.processed = (session.processed || 0) + 1;
            }
            return;
        }

        this.logger.info(`  📋 Staged public.admin_review_queue.id=${inserted?.id} (${category}): "${title}" (primary_entity_id=${dup.lifter_id} -> candidate_entity_id=${canonical.lifter_id}, internal_id=${internalId})`);
        if (session) {
            session.stagedForReview = (session.stagedForReview || 0) + 1;
            session.processed = (session.processed || 0) + 1;
            if (session.decontaminationActions) {
                session.decontaminationActions.push(`internal_id=${internalId}: Staged public.admin_review_queue.id=${inserted?.id} (${category}: lifter_id=${dup.lifter_id} "${dup.athlete_name}" -> lifter_id=${canonical.lifter_id} "${canonical.athlete_name}")`);
            }
        }
    }

    async consolidateDuplicateInternalId(internalId, session, preloadedRows = null) {
        const result = { canonicalLifterId: null, mergedFromIds: new Set() };
        if (!internalId) return result;

        let rows = preloadedRows;
        if (!rows) {
            const { data, error: fetchErr } = await this.supabase
                .from('usaw_lifters')
                .select('lifter_id, athlete_name, internal_id, membership_number')
                .eq('internal_id', internalId);

            if (fetchErr) {
                this.logger.warn(`  ⚠️ Failed to check duplicate usaw_lifters rows for internal_id=${internalId}: ${fetchErr.message}`);
                return result;
            }
            rows = data || [];
        }

        if (rows.length === 0) return result;
        if (rows.length === 1) {
            result.canonicalLifterId = rows[0].lifter_id;
            return result;
        }

        // Choose canonical row: prefer clean single-spaced athlete_name, then non-null membership_number, then lowest lifter_id
        const sorted = [...rows].sort((a, b) => {
            const aClean = !/\s{2,}/.test(String(a.athlete_name || '')) ? 1 : 0;
            const bClean = !/\s{2,}/.test(String(b.athlete_name || '')) ? 1 : 0;
            if (aClean !== bClean) return bClean - aClean;

            const aHasMem = a.membership_number ? 1 : 0;
            const bHasMem = b.membership_number ? 1 : 0;
            if (aHasMem !== bHasMem) return bHasMem - aHasMem;

            return Number(a.lifter_id) - Number(b.lifter_id);
        });

        const canonical = sorted[0];
        result.canonicalLifterId = canonical.lifter_id;
        const canonicalCleanName = String(canonical.athlete_name || '').replace(/\s+/g, ' ').trim();
        const canonicalNormName = this.normalizeNameForComparison(canonicalCleanName);

        for (let i = 1; i < sorted.length; i++) {
            const dup = sorted[i];
            const dupNormName = this.normalizeNameForComparison(dup.athlete_name);

            const namesMatch = Boolean(canonicalNormName && dupNormName && canonicalNormName === dupNormName);
            const memConflicts = Boolean(
                canonical.membership_number &&
                dup.membership_number &&
                String(canonical.membership_number).trim() !== String(dup.membership_number).trim()
            );

            if (!namesMatch || memConflicts) {
                this.logger.warn(`  ⚠️ Divergent usaw_lifters rows on internal_id=${internalId}: lifter_id=${canonical.lifter_id} ("${canonical.athlete_name}", membership_number=${canonical.membership_number || 'null'}) vs lifter_id=${dup.lifter_id} ("${dup.athlete_name}", membership_number=${dup.membership_number || 'null'}) — routing to public.admin_review_queue`);
                await this.stageDuplicateInternalIdForReview(canonical, dup, internalId, memConflicts, session);
                continue;
            }

            if (this.config.dryRun) {
                this.logger.info(`  [DRY RUN] Would consolidate duplicate usaw_lifters.lifter_id=${dup.lifter_id} ("${dup.athlete_name}") -> canonical lifter_id=${canonical.lifter_id} ("${canonicalCleanName}") for internal_id=${internalId} (including normalizing lifter_name and migrating athlete_aliases)`);
                if (session) {
                    session.dryRunActionsCount = (session.dryRunActionsCount || 0) + 1;
                    session.autoMerged = (session.autoMerged || 0) + 1;
                    session.completed = (session.completed || 0) + 1;
                    session.processed = (session.processed || 0) + 1;
                    if (session.decontaminationActions) {
                        session.decontaminationActions.push(`[DRY RUN] internal_id=${internalId}: Would consolidate usaw_lifters.lifter_id=${dup.lifter_id} ("${dup.athlete_name}") -> lifter_id=${canonical.lifter_id} ("${canonicalCleanName}")`);
                    }
                }
                continue;
            }

            // Ensure canonical usaw_lifters row itself has clean single-spaced athlete_name and membership_number
            const canonicalUpdates = {};
            if (canonical.athlete_name !== canonicalCleanName) {
                canonicalUpdates.athlete_name = canonicalCleanName;
            }
            if (!canonical.membership_number && dup.membership_number) {
                canonicalUpdates.membership_number = dup.membership_number;
            }
            if (Object.keys(canonicalUpdates).length > 0) {
                const { error: canUpdErr } = await this.supabase
                    .from('usaw_lifters')
                    .update(canonicalUpdates)
                    .eq('lifter_id', canonical.lifter_id);
                if (!canUpdErr) {
                    if (canonicalUpdates.athlete_name) canonical.athlete_name = canonicalCleanName;
                    if (canonicalUpdates.membership_number) canonical.membership_number = dup.membership_number;
                    this.logger.info(`  💾 Updated canonical usaw_lifters.lifter_id=${canonical.lifter_id}: columns=[${Object.keys(canonicalUpdates).join(', ')}]`);
                }
            }

            // Reassign all usaw_meet_results rows from dup.lifter_id -> canonical.lifter_id
            // Normalize lifter_name to clean canonical name (whitespace/case hygiene only — prevents typos in historical_names)
            const { data: dupResults, error: dupResErr } = await this.supabase
                .from('usaw_meet_results')
                .select('result_id, meet_id, lifter_name')
                .eq('lifter_id', dup.lifter_id);

            if (dupResErr) {
                this.logger.error(`  ❌ Failed to query usaw_meet_results for duplicate usaw_lifters.lifter_id=${dup.lifter_id}: ${dupResErr.message}`);
                if (session) {
                    session.failed = (session.failed || 0) + 1;
                    session.processed = (session.processed || 0) + 1;
                }
                continue;
            }

            let movedCount = 0;
            let deletedConflictCount = 0;
            for (const r of (dupResults || [])) {
                const updatePayload = { lifter_id: canonical.lifter_id };
                if (this.normalizeNameForComparison(r.lifter_name) === canonicalNormName && r.lifter_name !== canonicalCleanName) {
                    updatePayload.lifter_name = canonicalCleanName;
                }

                const { error: updErr } = await this.supabase
                    .from('usaw_meet_results')
                    .update(updatePayload)
                    .eq('result_id', r.result_id);

                if (updErr) {
                    if (updErr.message && updErr.message.includes('unique constraint')) {
                        const { error: delResErr } = await this.supabase
                            .from('usaw_meet_results')
                            .delete()
                            .eq('result_id', r.result_id);
                        if (delResErr) {
                            this.logger.error(`  ❌ Failed to delete conflicting usaw_meet_results.result_id=${r.result_id}: ${delResErr.message}`);
                        } else {
                            deletedConflictCount++;
                            if (session) {
                                session.duplicatesDeleted = (session.duplicatesDeleted || 0) + 1;
                                if (session.decontaminationActions) {
                                    session.decontaminationActions.push(`${canonicalCleanName} (meet_id=${r.meet_id}): Deleted conflicting usaw_meet_results.result_id=${r.result_id} during internal_id=${internalId} consolidation (lifter_id=${dup.lifter_id} -> ${canonical.lifter_id})`);
                                }
                            }
                        }
                    } else {
                        this.logger.error(`  ❌ Failed to update usaw_meet_results.result_id=${r.result_id} (lifter_id ${dup.lifter_id} -> ${canonical.lifter_id}): ${updErr.message}`);
                    }
                } else {
                    movedCount++;
                    if (session) {
                        session.reassigned = (session.reassigned || 0) + 1;
                        if (session.decontaminationActions) {
                            session.decontaminationActions.push(`${canonicalCleanName} (meet_id=${r.meet_id}): Updated usaw_meet_results.result_id=${r.result_id} (lifter_id ${dup.lifter_id} -> ${canonical.lifter_id}, internal_id=${internalId})`);
                        }
                    }
                }
            }

            // Migrate public.athlete_aliases from dup.lifter_id -> canonical.lifter_id
            await this.migrateAthleteAliases(dup.lifter_id, canonical.lifter_id);

            result.mergedFromIds.add(dup.lifter_id);
            this.logger.info(`  ♻️ Consolidated usaw_lifters.lifter_id=${dup.lifter_id} ("${dup.athlete_name}") -> canonical lifter_id=${canonical.lifter_id} ("${canonicalCleanName}") for internal_id=${internalId} (moved=${movedCount}, conflicts_deleted=${deletedConflictCount})`);

            // Delete duplicate usaw_lifters row if 0 remaining results
            const { count: remainingCount } = await this.supabase
                .from('usaw_meet_results')
                .select('*', { count: 'exact', head: true })
                .eq('lifter_id', dup.lifter_id);

            if (remainingCount === 0) {
                const { error: delLifterErr } = await this.supabase
                    .from('usaw_lifters')
                    .delete()
                    .eq('lifter_id', dup.lifter_id);

                if (delLifterErr) {
                    this.logger.error(`  ❌ Failed to delete consolidated usaw_lifters.lifter_id=${dup.lifter_id}: ${delLifterErr.message}`);
                } else {
                    this.logger.info(`  🗑️ Deleted duplicate usaw_lifters.lifter_id=${dup.lifter_id} (0 remaining rows in usaw_meet_results)`);
                    if (session) {
                        session.profilesDeleted = (session.profilesDeleted || 0) + 1;
                        if (session.decontaminationActions) {
                            session.decontaminationActions.push(`${canonicalCleanName}: Deleted duplicate usaw_lifters.lifter_id=${dup.lifter_id} (consolidated into lifter_id=${canonical.lifter_id}, internal_id=${internalId})`);
                        }
                    }
                }
            }

            if (session) {
                session.autoMerged = (session.autoMerged || 0) + 1;
                session.completed = (session.completed || 0) + 1;
                session.processed = (session.processed || 0) + 1;
            }
        }

        return result;
    }

    async hasDuplicateNames(lifterName) {
        const lifters = await this.findLiftersWithSameName(lifterName);
        return lifters.length > 1;
    }

    async findLiftersWithSameName(lifterName) {
        const variants = this.buildNameVariants(lifterName);
        if (variants.length === 0) return [];

        const orFilters = variants.map(v => `athlete_name.ilike.${v}`).join(',');
        const { data } = await this.supabase
            .from('usaw_lifters')
            .select('lifter_id, athlete_name, internal_id')
            .or(orFilters);

        const rows = data || [];
        rows.sort((a, b) => {
            const aClean = !/\s{2,}/.test(String(a.athlete_name || '')) ? 1 : 0;
            const bClean = !/\s{2,}/.test(String(b.athlete_name || '')) ? 1 : 0;
            if (aClean !== bClean) return bClean - aClean;
            return Number(a.lifter_id) - Number(b.lifter_id);
        });
        return rows;
    }

    loadUnresolvedList() {
        if (fs.existsSync(this.config.unresolvedPath)) {
            try {
                const data = fs.readFileSync(this.config.unresolvedPath, 'utf8');
                const list = JSON.parse(data);
                list.forEach(item => this.skipList.add(item.result_id));
            } catch (e) {
                this.logger.warn('Failed to load unresolved list');
            }
        }
    }

    addToUnresolvedList(item) {
        if (this.config.dryRun) return;
        this.skipList.add(item.result_id);

        let existing = [];
        if (fs.existsSync(this.config.unresolvedPath)) {
            try {
                existing = JSON.parse(fs.readFileSync(this.config.unresolvedPath, 'utf8'));
            } catch (e) { }
        }
        existing.push(item);

        // Ensure dir
        const dir = path.dirname(this.config.unresolvedPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        fs.writeFileSync(this.config.unresolvedPath, JSON.stringify(existing, null, 2));
    }
}

module.exports = { WsoBackfillEngine };
