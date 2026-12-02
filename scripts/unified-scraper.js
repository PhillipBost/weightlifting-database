#!/usr/bin/env node

/**
 * Unified Scraper CLI
 * 
 * Consolidates functionality from:
 * 1. re-import-meets.js (Base Architecture)
 * 2. surgical-strike-wso-scraper.js (WSO Metadata Backfill)
 * 3. scrape-missing-meet-ids.js (Gap Recovery)
 */

require('dotenv').config();
const minimist = require('minimist');
const { createClient } = require('@supabase/supabase-js');
const { SimpleLogger } = require('./meet-re-import/lib/simple-logger');
const { UnifiedConfiguration, UnifiedSession } = require('./unified-scraper/lib/shared-config');
const { ReImportEngine } = require('./unified-scraper/lib/engines/reimport-engine');
const { WsoBackfillEngine } = require('./unified-scraper/lib/engines/wso-backfill-engine');
const { GapRecoveryEngine } = require('./unified-scraper/lib/engines/gap-scraper-engine');

class UnifiedScraperCLI {
    constructor() {
        this.logger = new SimpleLogger('UnifiedScraper');
        this.supabase = null;
    }

    async initialize() {
        this.supabase = createClient(
            process.env.SUPABASE_URL,
            process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY
        );
        this.logger.info('Initialized Supabase client');
    }

    parseArguments(argv) {
        return minimist(argv.slice(2), {
            string: ['mode', 'meet-ids', 'start-date', 'end-date', 'athlete-name', 'gender', 'log-level'],
            number: ['batch-size', 'delay', 'limit', 'timeout', 'start-id', 'end-id', 'max-gaps', 'max-results'],
            boolean: [
                'dry-run', 'force', 'help', 'version', 'analyze-only', 'no-metadata',
                'missing-wso', 'missing-club', 'missing-age', 'missing-gender', 'missing-rank', 'missing-membership', 'missing-internal-id',
                'exclude-zero-total', 'membership-duplicates', 'internal-id-duplicates'
            ],
            alias: {
                'm': 'mode',
                'd': 'dry-run',
                'f': 'force',
                'h': 'help'
            },
            default: {
                'mode': 'reimport',
                'batch-size': 10,
                'delay': 2000,
                'log-level': 'info'
            }
        });
    }

    showHelp() {
        console.log(`
Unified Scraper System
======================

Usage: node unified-scraper.js --mode=<mode> [options]

Modes:
  reimport    Find meets with missing results and populate them (Default)
  wso         Backfill missing WSO/Club metadata on existing results
  gaps        Find and scrape missing meet IDs (gaps in sequence)

Common Options:
  --dry-run, -d           Show what would be done without doing it
  --log-level <level>     info, debug, warn, error
  --force, -f             Force operations (overwrite/update even if seems unnecessary)
  --help, -h              Show this help

Mode: reimport
  --meet-ids <ids>        Comma-separated list of meet IDs
  --start-date <date>     YYYY-MM-DD
  --end-date <date>       YYYY-MM-DD
  --athlete-name <name>   Filter by athlete (Can be repeated or comma-separated)
  --analyze-only          Only analyze, do not import

Mode: wso
  (Default: Targets WSO, Age, Gender, Membership, Level. Excludes Club, Rank.)
  --meet-ids <ids>        Filter by meet ID(s)
  --gender <M|F>          Filter by gender (for result lookup)
  --max-results <n>       Limit number of results to process
  --athlete-name <name>   Filter by athlete (Can be repeated or comma-separated for multiple)
  --exclude-zero-total    Exclude results with Total=0 even if using --force
  --missing-wso           Target results missing WSO
  --missing-club          Target results missing Club Name
  --missing-age           Target results missing Competition Age
  --missing-gender        Target results missing Gender
  --missing-rank          Target results missing National Rank
  --missing-membership    Target results missing Lifter Membership Number
  --missing-internal-id   Target results missing Lifter Internal ID (Sport80 ID)
  --membership-duplicates Target lifters sharing a duplicate membership_number
  --internal-id-duplicates Consolidate whitespace/case duplicate internal_id rows and stage divergent collisions to admin_review_queue

Mode: gaps
  --start-id <n>          Start meet ID
  --end-id <n>            End meet ID
  --max-gaps <n>          Max gaps to process
  --no-metadata           Skip separate metadata enrichment step
`);
    }

    async main(argv) {
        try {
            const args = this.parseArguments(argv);

            if (args.help) {
                this.showHelp();
                return;
            }

            // Map some aliases
            args.genderFilter = args.gender;
            args.maxGaps = args['max-gaps'];
            args.startId = args['start-id'];
            args.endId = args['end-id'];
            args.maxResults = args['max-results'];
            args.analyzeOnly = args['analyze-only'];
            args.noMetadata = args['no-metadata'];
            args.startDate = args['start-date'];
            args.endDate = args['end-date'];
            args.athleteName = args['athlete-name'];

            // WSO Flags
            args.missingWso = args['missing-wso'];
            args.missingClub = args['missing-club'];
            args.missingAge = args['missing-age'];
            args.missingGender = args['missing-gender'];
            args.missingRank = args['missing-rank'];
            args.missingMembership = args['missing-membership'];
            args.membershipDuplicates = args['membership-duplicates'];
            args.internalIdDuplicates = args['internal-id-duplicates'];
            args.missingInternalId = args['missing-internal-id'];
            args.excludeZeroTotal = args['exclude-zero-total'];

            args.dryRun = args['dry-run'];
            args.meetIds = args['meet-ids'] ? args['meet-ids'].split(',').map(Number).filter(n => !isNaN(n)) : null;
            args.batchSize = args['batch-size'];
            args.logLevel = args['log-level'];

            // Support multiple athlete names
            let athleteNames = [];
            const rawName = args['athlete-name'];
            if (rawName) {
                if (Array.isArray(rawName)) {
                    athleteNames = rawName;
                } else {
                    // Support comma-separated strings inside a single flag
                    athleteNames = String(rawName).split(',').map(s => s.trim()).filter(s => s.length > 0);
                }
            }
            args.athleteNames = athleteNames;
            args.athleteName = athleteNames.length > 0 ? athleteNames[0] : null; // Legacy support

            const config = new UnifiedConfiguration(args);
            const validationErrors = config.validate();
            if (validationErrors.length > 0) {
                this.logger.error('Configuration Errors:', validationErrors);
                process.exit(1);
            }

            await this.initialize();

            // Set specific log level
            this.logger.setLogLevel(config.logLevel);

            let engine;
            switch (config.mode) {
                case 'reimport':
                    engine = new ReImportEngine(this.supabase, config, this.logger);
                    break;
                case 'wso':
                    engine = new WsoBackfillEngine(this.supabase, config, this.logger);
                    break;
                case 'gaps':
                    engine = new GapRecoveryEngine(this.supabase, config, this.logger);
                    break;
                default:
                    throw new Error(`Unknown mode: ${config.mode}`);
            }

            const session = new UnifiedSession(config.mode);
            this.logger.info(`Starting session: ${session.id} (Mode: ${config.mode})`);

            await engine.run(session);

            session.complete();
            const durationMs = session.getDuration();
            this.logger.info(`Session completed in ${durationMs}ms`);
            this.logger.info(`Stats: Completed=${session.completed}, Partial(No Metadata)=${session.completedWithoutMetadata}, Failed=${session.failed}, Skipped=${session.skipped}`);
            const hasDecontamination = (session.reassigned || 0) > 0
                || (session.duplicatesDeleted || 0) > 0
                || (session.profilesDeleted || 0) > 0
                || (session.stagedForReview || 0) > 0
                || (session.decontaminationActions && session.decontaminationActions.length > 0);
            if (hasDecontamination) {
                this.logger.info(`Decontamination: Reassigned=${session.reassigned || 0}, DuplicatesDeleted=${session.duplicatesDeleted || 0}, ProfilesDeleted=${session.profilesDeleted || 0}, StagedForReview=${session.stagedForReview || 0}`);
                for (const action of (session.decontaminationActions || [])) {
                    this.logger.info(`  - ${action}`);
                }
            }

            const processedCount = session.processed || (session.completed + session.completedWithoutMetadata + session.failed + session.skipped);
            const summaryPayload = {
                mode: config.mode,
                dryRun: Boolean(config.dryRun),
                processed: processedCount,
                completed: session.completed || 0,
                skipped: session.skipped || 0,
                failed: session.failed || 0,
                durationMs,
                dryRunActionsCount: session.dryRunActionsCount || 0
            };

            if (config.internalIdDuplicates) {
                summaryPayload.groupsFound = session.groupsFound || 0;
                summaryPayload.autoMerged = session.autoMerged || 0;
                summaryPayload.stagedForReview = session.stagedForReview || 0;
                summaryPayload.resultsReassigned = session.reassigned || 0;
                summaryPayload.duplicateResultsDeleted = session.duplicatesDeleted || 0;
                summaryPayload.liftersDeleted = session.profilesDeleted || 0;
            } else if (config.mode === 'reimport' || config.mode === 'gaps') {
                summaryPayload.meetIds = config.meetIds || (config.startId ? [config.startId] : []);
                summaryPayload.resultsScraped = session.resultsScraped || 0;
                summaryPayload.inserted = session.inserted || 0;
                summaryPayload.updated = session.updated || 0;
                summaryPayload.errors = (session.errors || []).length;
                summaryPayload.stagedForReview = session.stagedForReview || 0;
            } else {
                summaryPayload.resultsReassigned = session.reassigned || 0;
                summaryPayload.duplicateResultsDeleted = session.duplicatesDeleted || 0;
                summaryPayload.liftersDeleted = session.profilesDeleted || 0;
                summaryPayload.stagedForReview = session.stagedForReview || 0;
            }

            console.log(`__USAW_SCRAPER_SUMMARY_JSON__:${JSON.stringify(summaryPayload)}`);
            console.log(''); // Ensure final newline for visual separation

        } catch (error) {
            this.logger.error('Fatal Error:', error);
            process.exit(1);
        }
    }
}

if (require.main === module) {
    new UnifiedScraperCLI().main(process.argv);
}

module.exports = { UnifiedScraperCLI };
