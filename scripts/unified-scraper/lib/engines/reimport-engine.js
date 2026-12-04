const { MeetCompletenessEngine } = require('../../../meet-re-import/lib/meet-completeness-engine');
const { MeetSkipManager } = require('../../../meet-re-import/lib/meet-skip-manager');
const { DetailedReImportOrchestrator } = require('../../../meet-re-import/lib/detailed-orchestrator');
const { ProgressReporter } = require('../../../meet-re-import/lib/progress-reporter');
const { MeetFilterCriteria } = require('../../../meet-re-import/types');

class ReImportEngine {
    constructor(supabase, config, logger) {
        this.supabase = supabase;
        this.config = config;
        this.logger = logger;

        // Initialize components
        this.completenessEngine = new MeetCompletenessEngine(supabase, config);
        this.skipManager = new MeetSkipManager(supabase, config);
        this.orchestrator = new DetailedReImportOrchestrator(supabase, config);
        this.progressReporter = new ProgressReporter(config);
    }

    async run(session) {
        this.logger.info('Starting Re-Import Engine');

        const filters = new MeetFilterCriteria({
            meetIds: this.config.meetIds,
            startDate: this.config.startDate,
            endDate: this.config.endDate,
            athleteName: this.config.athleteName,
            limit: this.config.limit
        });

        const incompleteMeets = await this.completenessEngine.getIncompleteMeets(filters.toQueryParams());

        if (incompleteMeets.length === 0) {
            this.logger.info('No incomplete meets found');
            return;
        }

        this.logger.info(`Found ${incompleteMeets.length} incomplete meets`);

        if (this.config.analyzeOnly) {
            incompleteMeets.forEach(meet => {
                session.dryRunActionsCount = (session.dryRunActionsCount || 0) + 1;
                const cr = meet.completenessResult || {};
                if (typeof cr.sport80ResultCount === 'number') {
                    session.resultsScraped = (session.resultsScraped || 0) + cr.sport80ResultCount;
                }
                const counts = (typeof cr.databaseResultCount === 'number' && typeof cr.sport80ResultCount === 'number')
                    ? ` (DB: ${cr.databaseResultCount}, Sport80: ${cr.sport80ResultCount}, missing: ${cr.discrepancy})`
                    : '';
                this.logger.info(`  [ANALYZE] Meet ${meet.id}: ${meet.name}${counts}`);
            });
            return;
        }

        if (this.config.dryRun) {
            this.logger.info('🧪 DRY RUN enabled: Scraping and diffing against public.usaw_meet_results without writing to the database...');
        }

        // Process batches
        // Note: meet-re-import used CLI class to batch. We'll do it here.
        const batches = [];
        for (let i = 0; i < incompleteMeets.length; i += this.config.batchSize) {
            batches.push(incompleteMeets.slice(i, i + this.config.batchSize));
        }

        for (let i = 0; i < batches.length; i++) {
            const batch = batches[i];
            this.logger.info(`Processing batch ${i + 1}/${batches.length}`);

            const batchResult = await this.orchestrator.processMeetBatch(batch);

            batchResult.meetResults.forEach(r => {
                session.results.push(r);
                session.resultsScraped = (session.resultsScraped || 0) + (r.resultsScraped || 0);
                session.inserted = (session.inserted || 0) + (r.resultsInserted || 0);
                session.updated = (session.updated || 0) + (r.resultsUpdated || 0);
                if (this.config.dryRun) {
                    session.dryRunActionsCount = (session.dryRunActionsCount || 0) + (r.dryRunWouldImport || 0);
                }
                if (r.error) {
                    session.errors.push({ meetId: r.meetId, error: r.error });
                }
                if (Array.isArray(r.athleteDetails) && r.athleteDetails.length > 0) {
                    r.athleteDetails.forEach(err => session.errors.push({ meetId: r.meetId, ...err }));
                }
                if (r.success) session.completed++; else session.failed++;
            });

            if (i < batches.length - 1) {
                await new Promise(r => setTimeout(r, this.config.delay));
            }
        }

        // BACKFILL: After re-importing meets, run WSO backfill to populate metadata for newly added/updated results
        // This ensures the user's requirement of "filling gaps" is met immediately
        if (this.config.dryRun) {
            const previewMeetIds = incompleteMeets.map(m => m.id);
            this.logger.info(`[DRY RUN] Would run WsoBackfillEngine metadata backfill for meet_id(s): ${previewMeetIds.join(', ')}`);
            return;
        }

        if (session.completed > 0) {
            this.logger.info('Starting WSO Backfill for re-imported meets...');
            const { WsoBackfillEngine } = require('./wso-backfill-engine');
            const processedMeetIds = incompleteMeets.map(m => m.id);

            // Create a config specifically for backfill targeting these meets
            const backfillConfig = {
                ...this.config,
                meetIds: processedMeetIds
                // force: true removed to avoid processing already-complete athletes
            };

            const backfillEngine = new WsoBackfillEngine(this.supabase, backfillConfig, this.logger);
            await backfillEngine.run(session);
            this.logger.info('WSO Backfill completed for re-imported meets');
        }
    }
}

module.exports = { ReImportEngine };
