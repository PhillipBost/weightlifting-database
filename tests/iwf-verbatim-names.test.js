const lifterManager = require('../scripts/production/iwf-lifter-manager');
const {
    matchScrapedAthleteToResult,
    pickLatestChronologicalName
} = require('../scripts/maintenance/refresh-iwf-verbatim-names');

describe('IWF verbatim name preservation & historical refresh', () => {
    describe('iwf-lifter-manager.normalizeName', () => {
        test('preserves exact IWF token order, casing, punctuation, and suffixes verbatim', () => {
            expect(lifterManager.normalizeName('WANG Hao')).toBe('WANG Hao');
            expect(lifterManager.normalizeName('PEARN KRISTEN LEANNE')).toBe('PEARN KRISTEN LEANNE');
            expect(lifterManager.normalizeName('FELIX DA SILVA Thiago')).toBe('FELIX DA SILVA Thiago');
            expect(lifterManager.normalizeName('AGAD Fernando Jr')).toBe('AGAD Fernando Jr');
            expect(lifterManager.normalizeName('Jaque Tiara PAYNE')).toBe('Jaque Tiara PAYNE');
            expect(lifterManager.normalizeName('  AlQAHTANI   Mohammed  ')).toBe('AlQAHTANI Mohammed');
        });

        test('strips leaked parenthesized 3-letter country codes without amputating 3-letter surnames', () => {
            expect(lifterManager.normalizeName('WANG Hao (CHN)')).toBe('WANG Hao');
            expect(lifterManager.normalizeName('John PAN')).toBe('John PAN');
            expect(lifterManager.normalizeName('Sarah KEN')).toBe('Sarah KEN');
            expect(lifterManager.normalizeName('David GUY')).toBe('David GUY');
            expect(lifterManager.normalizeName('LIU TAN')).toBe('LIU TAN');
        });
    });

    describe('iwf-lifter-manager.getTokenSetKey', () => {
        test('matches verbatim IWF names against legacy reordered names order-independently', () => {
            expect(lifterManager.getTokenSetKey('WANG Hao')).toBe(lifterManager.getTokenSetKey('Hao WANG'));
            expect(lifterManager.getTokenSetKey('FELIX DA SILVA Thiago')).toBe(
                lifterManager.getTokenSetKey('Thiago FELIX DA SILVA')
            );
        });
    });

    describe('matchScrapedAthleteToResult', () => {
        test('matches by iwf_lifter_id first', () => {
            const dbRows = [
                {
                    db_result_id: 101,
                    db_lifter_id: 10,
                    lifter_name: 'Hao WANG',
                    weight_class: '67 kg',
                    country_code: 'CHN',
                    birth_year: 1998,
                    iwf_lifters: { db_lifter_id: 10, iwf_lifter_id: 14318, athlete_name: 'Hao WANG' }
                }
            ];
            const match = matchScrapedAthleteToResult(
                { name: 'WANG Hao', weight_class: '67 kg', nation: 'CHN', birth_year: 1998, iwf_lifter_id: 14318 },
                dbRows
            );
            expect(match?.db_result_id).toBe(101);
        });

        test('matches legacy reordered DB row via token permutation when iwf_lifter_id is absent', () => {
            const dbRows = [
                {
                    db_result_id: 201,
                    db_lifter_id: 20,
                    lifter_name: 'Thiago FELIX DA SILVA',
                    weight_class: '61 kg',
                    country_code: 'BRA',
                    birth_year: 2001,
                    iwf_lifters: { db_lifter_id: 20, iwf_lifter_id: null, athlete_name: 'Thiago FELIX DA SILVA' }
                }
            ];
            const match = matchScrapedAthleteToResult(
                { name: 'FELIX DA SILVA Thiago', weight_class: '61 kg', nation: 'BRA', birth_year: 2001, iwf_lifter_id: null },
                dbRows
            );
            expect(match?.db_result_id).toBe(201);
        });

        test('respects usedResultIds so duplicate rows are never double-matched', () => {
            const dbRows = [
                {
                    db_result_id: 301,
                    db_lifter_id: 30,
                    lifter_name: 'Hao WANG',
                    weight_class: '67 kg',
                    country_code: 'CHN',
                    birth_year: 1998,
                    iwf_lifters: { db_lifter_id: 30, iwf_lifter_id: 14318, athlete_name: 'Hao WANG' }
                }
            ];
            const used = new Set([301]);
            const match = matchScrapedAthleteToResult(
                { name: 'WANG Hao', weight_class: '67 kg', nation: 'CHN', birth_year: 1998, iwf_lifter_id: 14318 },
                dbRows,
                used
            );
            expect(match).toBeNull();
        });
    });

    describe('pickLatestChronologicalName', () => {
        test('selects the chronologically latest IWF "Mon DD, YYYY" result name', () => {
            const latest = pickLatestChronologicalName([
                { db_result_id: 1, date: 'May 10, 2012', lifter_name: 'PAYNE Jaque' },
                { db_result_id: 2, date: 'Dec 06, 2013', lifter_name: 'PAYNE Jaque Tiara' },
                { db_result_id: 3, date: 'Feb 14, 2013', lifter_name: 'PAYNE J.' }
            ]);
            expect(latest).toBe('PAYNE Jaque Tiara');
        });
    });
});
