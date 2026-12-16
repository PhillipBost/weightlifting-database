const { parseOwlcmsCategory, resolveShardCountry } = require('../scripts/production/assembler');

describe('parseOwlcmsCategory', () => {
    test('parses space-separated standard OWLCMS categories', () => {
        expect(parseOwlcmsCategory('JR F 77')).toEqual({ age_category: 'Junior', weight_class: '77kg' });
        expect(parseOwlcmsCategory('YTH F 77')).toEqual({ age_category: 'Youth', weight_class: '77kg' });
        expect(parseOwlcmsCategory('SR M 88')).toEqual({ age_category: 'Senior', weight_class: '88kg' });
        expect(parseOwlcmsCategory('SR M >110')).toEqual({ age_category: 'Senior', weight_class: '110+kg' });
        expect(parseOwlcmsCategory('M40 F 63+')).toEqual({ age_category: 'Masters 40', weight_class: '63+kg' });
        expect(parseOwlcmsCategory('U17 M 73')).toEqual({ age_category: 'U17', weight_class: '73kg' });
        expect(parseOwlcmsCategory('Col&Uni F >86')).toEqual({ age_category: 'Collegiate/University', weight_class: '86+kg' });
        expect(parseOwlcmsCategory('Juv M >94')).toEqual({ age_category: 'Juvenile', weight_class: '94+kg' });
        expect(parseOwlcmsCategory('Cad F >77')).toEqual({ age_category: 'Cadet', weight_class: '77+kg' });
        expect(parseOwlcmsCategory('Ben M 44')).toEqual({ age_category: 'Benjamin', weight_class: '44kg' });
    });

    test('parses underscore-separated OWLCMS categories and regional prefixes', () => {
        expect(parseOwlcmsCategory('JR_F48')).toEqual({ age_category: 'Junior', weight_class: '48kg' });
        expect(parseOwlcmsCategory('Jr_F76')).toEqual({ age_category: 'Junior', weight_class: '76kg' });
        expect(parseOwlcmsCategory('SR_M110')).toEqual({ age_category: 'Senior', weight_class: '110kg' });
        expect(parseOwlcmsCategory('W30_F58')).toEqual({ age_category: 'Masters 30', weight_class: '58kg' });
        expect(parseOwlcmsCategory('M35_M71')).toEqual({ age_category: 'Masters 35', weight_class: '71kg' });
        expect(parseOwlcmsCategory('F40_F87')).toEqual({ age_category: 'Masters 40', weight_class: '87kg' });
        expect(parseOwlcmsCategory('U11_F36')).toEqual({ age_category: 'U11', weight_class: '36kg' });
        expect(parseOwlcmsCategory('P17_F61')).toEqual({ age_category: 'U17', weight_class: '61kg' });
        expect(parseOwlcmsCategory('S20_M110')).toEqual({ age_category: 'U20', weight_class: '110kg' });
        expect(parseOwlcmsCategory('PSR_F69')).toEqual({ age_category: 'Senior', weight_class: '69kg' });
        expect(parseOwlcmsCategory('C/U M_M102')).toEqual({ age_category: 'Collegiate/University', weight_class: '102kg' });
        expect(parseOwlcmsCategory('JUV F_F59')).toEqual({ age_category: 'Juvenile', weight_class: '59kg' });
        expect(parseOwlcmsCategory('CAD F_F45')).toEqual({ age_category: 'Cadet', weight_class: '45kg' });
        expect(parseOwlcmsCategory('BJ_F59')).toEqual({ age_category: 'Benjamin', weight_class: '59kg' });
        expect(parseOwlcmsCategory('Mini_M40')).toEqual({ age_category: 'Mini', weight_class: '40kg' });
        expect(parseOwlcmsCategory('OPEN_M81')).toEqual({ age_category: 'Open', weight_class: '81kg' });
        expect(parseOwlcmsCategory('LC_F45')).toEqual({ age_category: null, weight_class: '45kg' });
    });

    test('handles OWLCMS 999 sentinels, standalone Masters, OPEN, and null inputs', () => {
        expect(parseOwlcmsCategory('YTH_F999')).toEqual({ age_category: 'Youth', weight_class: null });
        expect(parseOwlcmsCategory('AW45_F999')).toEqual({ age_category: 'Masters 45', weight_class: null });
        expect(parseOwlcmsCategory('W35')).toEqual({ age_category: 'Masters 35', weight_class: null });
        expect(parseOwlcmsCategory('M70')).toEqual({ age_category: 'Masters 70', weight_class: null });
        expect(parseOwlcmsCategory('AM60')).toEqual({ age_category: 'Masters 60', weight_class: null });
        expect(parseOwlcmsCategory('OPEN')).toEqual({ age_category: 'Open', weight_class: null });
        expect(parseOwlcmsCategory(null)).toEqual({ age_category: null, weight_class: null });
        expect(parseOwlcmsCategory('')).toEqual({ age_category: null, weight_class: null });
    });
});

describe('resolveShardCountry', () => {
    test('Leïla Molnar (OWLCMS-only, null lifter country_code, CAN in owlcms_results): resolves CAN instead of defaulting to USA', () => {
        expect(resolveShardCountry({
            usawInternalId: null,
            owlcmsCountryCode: null,
            owlcmsResults: [{ country_code: 'CAN' }]
        })).toEqual({
            countryCode: 'CAN',
            countryName: 'Canada'
        });
    });

    test('never defaults non-USAW athletes with no resolved country to USA', () => {
        expect(resolveShardCountry({
            usawInternalId: null,
            owlcmsCountryCode: null,
            owlcmsResults: []
        })).toEqual({
            countryCode: null,
            countryName: null
        });
    });

    test('defaults USAW athletes without an IWF country to USA / United States', () => {
        expect(resolveShardCountry({
            usawInternalId: 42001
        })).toEqual({
            countryCode: 'USA',
            countryName: 'United States'
        });
    });

    test('prefers IWF country_code and country_name when present', () => {
        expect(resolveShardCountry({
            usawInternalId: 42001,
            iwfCountryCode: 'CAN',
            iwfCountryName: 'Canada',
            owlcmsCountryCode: 'CAN'
        })).toEqual({
            countryCode: 'CAN',
            countryName: 'Canada'
        });
    });
});
