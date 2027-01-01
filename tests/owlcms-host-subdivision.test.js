const { resolveSubdivision, saveIfUnchanged } = require('../scripts/production/lib/owlcms-host-subdivision');
const { backfill } = require('../scripts/production/backfill-owlcms-host-subdivisions');
jest.mock('../scripts/production/lib/revalidate-archive', () => ({ revalidateArchive: jest.fn() }));

const base = { meet_id: 39, status: 'published', city: 'La Prairie, Québec', country: 'Canada',
    host_country_code: 'CAN', host_subdivision_name: null, host_subdivision_code: null,
    geography_inference: { note: 'preserve' } };
const lookup = { ...base, city: 'Montréal', venue: 'Centre Claude Robillard', latitude: 45.55, longitude: -73.64 };
const match = { country_code: 'CA', subdivision_code: 'CA-QC', subdivision_name: 'Quebec',
    provider: 'test', display_name: 'Montréal, Québec, Canada' };
const place = state => ({ properties: { city: 'Montréal', countrycode: 'CA', state } });
const search = async () => [place('Québec')];

test.each([
    [base, 'CA-QC', 'Québec'],
    [{ city: null, venue: 'Centre Multisports - 16400 Boul. Laflamme, St-Hyacinthe, Qc J2T 3Z4', country: 'Canada' }, 'CA-QC', 'Québec'],
    [{ city: 'Portland, OR', host_country_code: 'USA' }, 'US-OR', 'Oregon'],
    [{ city: 'Adelaide SA', host_country_code: 'AUS' }, 'AU-SA', 'South Australia'],
    [{ city: 'Gungahlin ACT.', host_country_code: 'AUS' }, 'AU-ACT', 'Australian Capital Territory']
])('uses explicit host address %j', async (row, code, name) => {
    expect((await resolveSubdivision(row)).patch).toMatchObject({ host_subdivision_name: name, host_subdivision_code: code });
});

test.each([
    { ...base, country: 'United States' },
    { ...base, venue: 'Hall, Vancouver, BC' },
    { ...base, geography_inference: { manual_override: true } },
    { ...base, geography_inference: { subdivision_applicable: false } },
    { ...base, host_subdivision_name: 'Ontario' },
    { ...base, host_subdivision_code: 'CA-ON' },
    { ...base, host_country_code: '???' },
    { ...base, selectedCountry: 'AUS' },
    { ...base, uploader_selections: { cleared: ['host_country_code'] } },
    { ...lookup, city: 'PANAMÁ- PANAMÁ', country: 'Panamá', host_country_code: 'PAN', venue: null },
    { city: null, country: 'Canada', competition_scope: 'state_provincial', organizer: 'Québec' }
])('does not fill ambiguous or protected fields %j', async row => {
    const search = jest.fn();
    expect((await resolveSubdivision(row, jest.fn(), search)).patch).toEqual({});
    expect(search).not.toHaveBeenCalled();
});

test('requires agreement between locality, country, and subdivision evidence', async () => {
    const resolve = override => resolveSubdivision(lookup, async () => ({ ...match, ...override }), search);
    expect((await resolve({})).patch.host_subdivision_name).toBe('Québec');
    for (const invalid of [{ country_code: null }, { country_code: 'US' }, { subdivision_code: 'US-QC' },
        { subdivision_code: 'CA-ON' }, { subdivision_name: 'Ontario' }, { display_name: 'Laval, Québec, Canada' }]) {
        expect((await resolve(invalid)).patch).toEqual({});
    }
    const ambiguous = async () => [place('Ontario'), place('Québec')];
    expect((await resolveSubdivision(lookup, async () => match, ambiguous)).patch).toEqual({});
});

// Recorded Photon properties and Nominatim replies from the production diagnostic.
const international = [
    {
        row: {meet_id:45, city:'Santo Domingo', country:'República Dominicana', host_country_code:'DOM',
            venue:'Santo Domingo 2026', latitude:18.4713858, longitude:-69.8918436},
        hits: [
            {name:'Santo Domingo', state:'Distrito Nacional', countrycode:'DO'},
            {name:'Santo Domingo', countrycode:'DO'},
            {name:'Banco Central de la República Dominicana', city:'Santo Domingo', state:'Distrito Nacional', countrycode:'DO'}
        ],
        point: {subdivision_code:'DO-01', subdivision_name:'Distrito Nacional', country_code:'DO',
            country_name:'República Dominicana', provider:'nominatim_reverse',
            display_name:'Santo Domingo de Guzmán, Distrito Nacional, 03201, República Dominicana'}
    },
    {
        row: {meet_id:41, city:'Riyadh', country:'السعودية', host_country_code:'KSA',
            venue:'Boulevard Arena', latitude:24.7471687, longitude:46.7623279},
        hits: [
            {name:'الرياض', state:'منطقة الرياض', countrycode:'SA'},
            {name:'منطقة الرياض', countrycode:'SA'},
            {name:'Aramco Riyadh Refinery', state:'منطقة الرياض', countrycode:'SA'}
        ],
        point: {subdivision_code:'SA-01', subdivision_name:'منطقة الرياض', country_code:'SA',
            country_name:'السعودية', provider:'nominatim_reverse',
            display_name:'الرياض, محافظة الرياض, منطقة الرياض, 12643, السعودية'}
    },
    {
        row: {meet_id:40, city:'Asunción', country:'Paraguay', host_country_code:'PAR',
            venue:null, latitude:-25.2800459, longitude:-57.6343814},
        hits: [
            {name:'Asunción', city:'Asunción', state:'Distrito Capital de Paraguay', countrycode:'PY'},
            {name:'Banco Central del Paraguay', city:'Asuncion', state:'Distrito Capital de Paraguay', countrycode:'PY'},
            {name:'Templo de Asunción, Paraguay', city:'Asunción', state:'Distrito Capital de Paraguay', countrycode:'PY'}
        ],
        point: {subdivision_code:'PY-ASU', subdivision_name:'Distrito Capital', country_code:'PY',
            country_name:'Paraguay / Paraguái', provider:'nominatim_reverse',
            display_name:'Asunción, Distrito Capital, Región Oriental, Paraguay / Paraguái'}
    }
];

const features = hits => async () => hits.map(properties => ({properties}));
describe.each(international)('subdivision evidence for $row.city', ({row, hits, point}) => {
    test('resolves once and leaves the municipality and coordinates unchanged', async () => {
        const before = structuredClone(row);
        const reverse = jest.fn().mockResolvedValue(point);
        const result = await resolveSubdivision(row, reverse, features(hits));
        expect(reverse).toHaveBeenCalledWith(row.latitude, row.longitude, point.country_code);
        expect(result).toMatchObject({reason:'resolved', patch:{
            host_subdivision_code:point.subdivision_code, host_subdivision_name:point.subdivision_name,
            geography_inference:{subdivision_resolution:{provider:point.provider}}
        }});
        expect({...row, ...result.patch}).toMatchObject(before);
        expect(row).toEqual(before);
        expect(await resolveSubdivision({...row, ...result.patch}, reverse, features(hits)))
            .toMatchObject({reason:'complete', patch:{}});
        expect(reverse).toHaveBeenCalledTimes(1);
    });

    test('requires unanimous populated evidence and independent reverse confirmation', async () => {
        for (const candidates of [hits.map(p => ({...p, state:null})),
            [...hits, {...hits[0], state:'Conflicting region'}],
            hits.map(p => ({...p, countrycode:'CA'}))]) {
            const reverse = jest.fn().mockResolvedValue(point);
            expect((await resolveSubdivision(row, reverse, features(candidates))).patch).toEqual({});
            expect(reverse).not.toHaveBeenCalled();
        }
        for (const result of [null, {...point, country_code:'CA'}, {...point, display_name:'Other city, Country'},
            {...point, subdivision_name:'Conflicting region'}, {...point, subdivision_code:point.country_code + '-99'}]) {
            expect((await resolveSubdivision(row, async () => result, features(hits))).patch).toEqual({});
        }
    });

    test('respects manual corrections, clears and conflicting existing evidence', async () => {
        for (const override of [{geography_inference:{manual_override:true}},
            {uploader_selections:{cleared:['host_subdivision_code']}}, {selectedCountry:'CAN'},
            {host_subdivision_name:'Other region'}, {host_subdivision_code:point.country_code + '-99'}]) {
            expect((await resolveSubdivision({...row, ...override}, async () => point, features(hits))).patch).toEqual({});
        }
    });
});

test('Riyadh cannot match just a business containing its name or a region label', async () => {
    const {row, hits, point} = international[1];
    expect((await resolveSubdivision(row, async () => point, features(hits.slice(1)))).patch).toEqual({});
});

test('Paraguay aliases can fill a missing code without replacing an existing equivalent label', async () => {
    const {row, hits, point} = international[2];
    const result = await resolveSubdivision({...row, host_subdivision_name:hits[0].state},
        async () => point, features([...hits, {...hits[0], state:'Distrito Capital'}]));
    expect(result.patch.host_subdivision_code).toBe('PY-ASU');
    expect(result.patch).not.toHaveProperty('host_subdivision_name');
});

test.each([
    ['Santo Domingo', 'Santo Domingo', 'Santo Domingo de Guzmán', 'District', 'District'],
    ['Riyadh', 'الرياض', 'Riyadh', 'District', 'District'],
    ['Asunción', 'Asunción', 'Asunción', 'Distrito Capital de Paraguay', 'Distrito Capital']
])('does not apply aliases for %s outside their host country', async (city, name, reverseCity, state, region) => {
    const row = {...lookup, city, country:'Mexico', host_country_code:'MEX'};
    const point = {country_code:'MX', subdivision_code:'MX-CMX', subdivision_name:region,
        display_name:reverseCity + ', ' + region + ', Mexico'};
    const result = await resolveSubdivision(row, async () => point, features([{name, countrycode:'MX', state}]));
    expect(result.patch).toEqual({});
});

test('unlabelled results still block unrelated localities', async () => {
    const candidates = async () => [place('Québec'), place(null)];
    expect((await resolveSubdivision(lookup, async () => match, candidates)).reason).toBe('ambiguous_location');
});

function mockClient(rows) {
    return { from() {
        let write;
        const filters = [];
        return {
            select() { return this; }, order() { return this; }, limit() { return this; },
            gt(k, v) { filters.push(row => row[k] > v); return this; },
            eq(k, v) { filters.push(row => (['geography_inference','uploader_selections'].includes(k)
                ? JSON.stringify(row[k]) : row[k]) === v); return this; },
            is(k) { filters.push(row => row[k] == null); return this; },
            update(patch) { write = patch; return this; },
            then(done) {
                const data = rows.filter(row => filters.every(fn => fn(row))).slice(0, 1);
                if (write) data.forEach(row => Object.assign(row, write));
                done({ data: structuredClone(data) });
            }
        };
    }};
}

test('preview, apply and rerun paginate and preserve partial corrections and unpublished rows', async () => {
    const rows = [{ ...base }, { ...base, meet_id: 40, host_subdivision_name: 'Quebec' },
        { ...base, meet_id: 41, host_subdivision_code: 'CA-QC' },
        { ...base, meet_id: 42, status: 'pending_review' }];
    const db = mockClient(rows);
    const preview = await backfill(db);
    expect(preview.before.CAN).toEqual({ both: 0, name_only: 1, code_only: 1, neither: 1 });
    expect(preview.projected.CAN.both).toBe(3);
    expect(rows[0].host_subdivision_name).toBeNull();
    const applied = await backfill(db, true);
    expect(applied.after).toEqual(preview.projected);
    expect(applied.updated).toBe(3);
    expect(rows[1].host_subdivision_name).toBe('Quebec');
    expect(rows[2].geography_inference.note).toBe('preserve');
    expect(rows[3].host_subdivision_code).toBeNull();
    const snapshot = structuredClone(rows);
    expect((await backfill(db, true)).updated).toBe(0);
    expect(rows).toEqual(snapshot);
});

test('a concurrent correction prevents a stale write', async () => {
    const corrected = { ...base, host_subdivision_name: 'Ontario' };
    const db = mockClient([corrected]);
    expect(await saveIfUnchanged(db, base, (await resolveSubdivision(base)).patch)).toBe(false);
    expect(corrected.host_subdivision_name).toBe('Ontario');
    expect(corrected.host_subdivision_code).toBeNull();
});

const sweepRows = [];
const geocode = jest.fn();
const { revalidateArchive } = require('../scripts/production/lib/revalidate-archive');
jest.doMock('dotenv', () => ({ config: jest.fn() }));
jest.doMock('@supabase/supabase-js', () => ({ createClient: () => ({
    from: table => mockClient(table === 'owlcms_meets' ? sweepRows : []).from()
}) }));
jest.doMock('../scripts/production/owlcms-geocoder', () => ({ geocodeOwlcmsMeet: geocode }));
const { sweep } = require('../scripts/production/sweep-owlcms-geocodes');
beforeEach(() => {
    sweepRows.length = 0;
    geocode.mockReset();
    revalidateArchive.mockReset();
});

test('targeted and batch sweeps fill subdivisions without re-geocoding confirmed coordinates', async () => {
    const rows = sweepRows;
    rows.push({ ...base, latitude: 45.4, longitude: -73.5 },
        { ...base, meet_id: 47, city: '3055 Bd Rome, Brossard, QC J4Y 1S9', latitude: 45.45, longitude: -73.45 });
    await sweep({ meetId: 39 });
    expect(rows[0].host_subdivision_code).toBe('CA-QC');
    expect(rows[1].host_subdivision_code).toBeNull();
    await sweep();
    expect(rows[1].host_subdivision_code).toBe('CA-QC');
    expect(geocode).not.toHaveBeenCalled();
    const rawCity = '3055 Bd Rome, Brossard, QC J4Y 1S9';
    rows.push({ ...base, meet_id:48, rawCity, city:rawCity },
        { ...base, meet_id:49, rawCity, city:rawCity, uploader_selections:{cleared:['city']} },
        { ...base, meet_id:50, rawCity, city:rawCity, geography_inference:{manual_override:true} },
        { ...base, meet_id:51, rawCity, city:'Brossard', latitude:45.45, longitude:-73.45,
            host_subdivision_code:'CA-QC', host_subdivision_name:'Québec' });
    await sweep();
    expect(rows[2]).toMatchObject({city:'Brossard',host_subdivision_code:'CA-QC',
        geography_inference:{competition_city_raw:rawCity,note:'preserve'}});
    expect(rows[3].city).toBe(rawCity);
    expect(rows[4].city).toBe(rawCity);
    expect(geocode).toHaveBeenCalledTimes(1);
    geocode.mockResolvedValueOnce({latitude:45.45,longitude:-73.45,provider:'test'});
    await sweep();
    expect(geocode.mock.calls[1][0]).toMatchObject({venue:'3055 Bd Rome',postalCode:'J4Y 1S9',city:'Brossard'});
    expect(rows[2].latitude).toBe(45.45);
    const snapshot = structuredClone(rows);
    await sweep();
    expect(geocode).toHaveBeenCalledTimes(2);
    expect(rows).toEqual(snapshot);
    rows.push({ ...base, meet_id:52, city:'Calgary, AB', rawCity:'Calgary, AB',
        latitude:51.15,longitude:-114,host_subdivision_name:'Alberta',host_subdivision_code:'CA-AB' });
    await sweep();
    expect(rows.at(-1).city).toBe('Calgary, AB');
    await sweep({meetId:52});
    expect(rows.at(-1).city).toBe('Calgary');
});

test('an uploader clearing a field during lookup prevents saving stale evidence',async()=>{
    const read = {...base,uploader_selections:{host_country_code:'CAN'}};
    const changed = {...read,uploader_selections:{host_country_code:'CAN',cleared:['city']}};
    expect(await saveIfUnchanged(mockClient([changed]),read,{city:'La Prairie'})).toBe(false);
    expect(changed.city).toBe(base.city);
});

const brossard = '3055 Bd Rome, Brossard, QC J4Y 1S9';
describe.each(['direct', 'separate'])('%s published rows', path => {
    test.each([
        [901, 'Brossard', brossard, 'CAN', 'Canada', 'Québec', 'CA-QC', '3055 Bd Rome', 'J4Y 1S9'],
        [902, 'Charlotte', '624 Anderson St, Charlotte, NC 28205', 'USA', 'United States',
            'North Carolina', 'US-NC', '624 Anderson St', '28205']
    ])('enriches %s from the original address and retries without losing evidence',
        async (meet_id, city, rawCity, host, country, subdivision, code, venue, postalCode) => {
            const raw_payload = { competition: { competitionCity: rawCity } };
            const row = { meet_id, status:'published', rawCity, city, raw_payload,
                ...(path === 'direct' ? { host_country_code:host, uploader_selections:{host_country_code:host} }
                    : { country }) };
            if (path === 'separate') raw_payload.competition.country = country;
            const original = structuredClone(raw_payload);
            sweepRows.push(row);
            revalidateArchive.mockImplementation(() => {
                expect(row.host_subdivision_code).toBe(code);
            });
            await sweep(path === 'direct' ? { meetId:meet_id } : {});
            expect(row).toMatchObject({city, host_subdivision_name:subdivision, host_subdivision_code:code,
                geography_inference:{competition_city_raw:rawCity, municipality:{city, street:venue, postalCode}}});
            expect(geocode.mock.calls[0][0]).toMatchObject({city,venue,postalCode,subdivision});
            geocode.mockResolvedValueOnce({latitude:45, longitude:-73, provider:'fixture'});
            await sweep(path === 'direct' ? {} : { meetId:meet_id });
            expect(geocode.mock.calls[1][0]).toMatchObject({city,venue,postalCode,subdivision});
            const saved = structuredClone(row);
            await sweep();
            expect(row).toEqual(saved);
            expect(row.raw_payload).toEqual(original);
            expect(geocode).toHaveBeenCalledTimes(2);
            expect(revalidateArchive).toHaveBeenCalledTimes(2);
        });
});

test('root fallback with stale snapshot keeps verified coordinates and unrelated metadata', async () => {
    const row = { ...base, city:'Brossard', rootCity:brossard, latitude:45.45, longitude:-73.45,
        geography_inference:{ note:'keep', competition_city_raw:'Laval, QC', municipality:{city:'Brossard'} } };
    sweepRows.push(row);
    await sweep();
    expect(row).toMatchObject({city:'Brossard', latitude:45.45, longitude:-73.45,
        host_subdivision_name:'Québec', host_subdivision_code:'CA-QC',
        geography_inference:{note:'keep', competition_city_raw:brossard}});
    expect(geocode).not.toHaveBeenCalled();
});

test.each([
    {city:null}, {city:null, uploader_selections:{cleared:['city']}},
    {uploader_selections:{cleared:['city']}}, {uploader_selections:{cleared:['host_country_code']}},
    {geography_inference:{manual_override:true}}, {geography_inference:{subdivision_applicable:false}},
    {host_subdivision_code:'CA-ON'}, {venue:'Arena, Toronto, ON'}, {selectedCountry:'USA'}
])('leaves protected, blank and conflicting evidence untouched %j', async overrides => {
    const row = {...base, rawCity:brossard, city:'Brossard', ...overrides};
    const before = structuredClone(row);
    sweepRows.push(row);
    await sweep({meetId:row.meet_id});
    await sweep();
    expect(row).toEqual(before);
    expect(geocode).not.toHaveBeenCalled();
    expect(revalidateArchive).not.toHaveBeenCalled();
});

test('independent venue evidence can resolve a subdivision while the city stays null', async () => {
    const row = {...base, city:null, rawCity:brossard, venue:'Arena, Toronto, ON'};
    sweepRows.push(row);
    await sweep();
    expect(row).toMatchObject({city:null, host_subdivision_code:'CA-ON'});
    expect(geocode).not.toHaveBeenCalled();
});

test('a reviewed city cannot inherit a different original address or raw venue', async () => {
    const row = {...base, city:'Laval', rawCity:brossard, rawVenue:'Old arena',
        geography_inference:{municipality:{city:'Brossard'}, competition_city_raw:brossard}};
    sweepRows.push(row);
    await sweep();
    expect(geocode.mock.calls[0][0]).toMatchObject({city:'Laval', venue:null, postalCode:null, subdivision:null});
    expect(row.host_subdivision_code).toBeNull();
    expect(revalidateArchive).not.toHaveBeenCalled();
});
