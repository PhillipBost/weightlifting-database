const {
    importOwlcmsJson,
    validateCompetitionResults
} = require('../scripts/production/owlcms-importer');

describe('OWLCMS competition results validation', () => {
    test('rejects preliminary entry list with declarations/entryTotal/bodyWeight but zero actual lifts', async () => {
        const entryListPayload = {
            formatVersion: '2.0',
            competition: {
                competitionName: 'Preliminary Entry List Test',
                competitionDate: '2026-02-07'
            },
            athletes: [
                {
                    firstName: 'Alice',
                    lastName: 'Entry',
                    bodyWeight: 63.4,
                    scaleWeight: 63.4,
                    entryTotal: 185,
                    snatch1Declaration: 80,
                    cleanJerk1Declaration: 100,
                    snatch1ActualLift: null,
                    snatch2ActualLift: 0,
                    snatch3ActualLift: null,
                    cleanJerk1ActualLift: null,
                    cleanJerk2ActualLift: null,
                    cleanJerk3ActualLift: null,
                    bestSnatch: 0,
                    bestCleanJerk: 0,
                    total: 0
                },
                {
                    firstName: 'Bob',
                    lastName: 'Registered',
                    presumedBodyWeight: 81,
                    qualifyingTotal: 250
                }
            ]
        };

        await expect(
            importOwlcmsJson(entryListPayload, { dryRun: true, sourceFileName: 'entry_list.json' })
        ).rejects.toMatchObject({
            code: 'NO_LIFTING_RESULTS',
            statusCode: 422,
            validation: {
                has_results: false,
                is_partial: false,
                total_athletes: 2,
                athletes_with_attempts: 0,
                athletes_without_attempts: 2,
                total_recorded_attempts: 0,
                made_attempts: 0,
                failed_attempts: 0
            }
        });

        await expect(
            importOwlcmsJson(entryListPayload, { dryRun: false, sourceFileName: 'entry_list.json' })
        ).rejects.toMatchObject({
            code: 'NO_LIFTING_RESULTS',
            statusCode: 422
        });
    });

    test('rejects competition export with zero athletes', () => {
        const res = validateCompetitionResults([]);
        expect(res.has_results).toBe(false);
        expect(res.total_athletes).toBe(0);
        expect(res.rejection_reason).toMatch(/0 athletes/);
    });

    test('accepts competition where athletes only have failed attempts (bomb-outs)', async () => {
        const bombOutPayload = {
            formatVersion: '2.0',
            competition: {
                competitionName: 'Bomb-Out Session',
                competitionDate: '2026-03-01'
            },
            athletes: [
                {
                    firstName: 'Claire',
                    lastName: 'Bombed',
                    snatch1ActualLift: -70,
                    snatch2ActualLift: -70,
                    snatch3ActualLift: -70,
                    cleanJerk1ActualLift: null,
                    bestSnatch: 0,
                    bestCleanJerk: 0,
                    total: 0
                }
            ]
        };

        const res = await importOwlcmsJson(bombOutPayload, { dryRun: true, sourceFileName: 'bombout.json' });
        expect(res.success).toBe(true);
        expect(res.validation).toMatchObject({
            has_results: true,
            is_partial: false,
            total_athletes: 1,
            athletes_with_attempts: 1,
            athletes_without_attempts: 0,
            athletes_with_made_lifts: 0,
            athletes_with_only_misses: 1,
            total_recorded_attempts: 3,
            made_attempts: 0,
            failed_attempts: 3,
            rejection_reason: null
        });
    });

    test('accepts partially completed competition with withdrawals and reports is_partial: true', async () => {
        const partialPayload = {
            formatVersion: '2.0',
            competition: {
                competitionName: 'Partial Competition',
                competitionDate: '2026-04-10'
            },
            athletes: [
                {
                    firstName: 'Completed',
                    lastName: 'Lifter',
                    snatch1ActualLift: 90,
                    snatch2ActualLift: -95,
                    snatch3ActualLift: 95,
                    cleanJerk1ActualLift: 115,
                    cleanJerk2ActualLift: 120,
                    cleanJerk3ActualLift: -125
                },
                {
                    firstName: 'Withdrawn',
                    lastName: 'Lifter',
                    bodyWeight: 73.0,
                    snatch1Declaration: 100
                }
            ]
        };

        const res = await importOwlcmsJson(partialPayload, { dryRun: true, sourceFileName: 'partial.json' });
        expect(res.success).toBe(true);
        expect(res.validation).toMatchObject({
            has_results: true,
            is_partial: true,
            total_athletes: 2,
            athletes_with_attempts: 1,
            athletes_without_attempts: 1,
            athletes_with_made_lifts: 1,
            athletes_with_only_misses: 0,
            total_recorded_attempts: 6,
            made_attempts: 4,
            failed_attempts: 2,
            rejection_reason: null
        });
    });
});
