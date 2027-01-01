const { resolveSubdivision, saveIfUnchanged } = require('../scripts/production/lib/owlcms-host-subdivision');
const { backfill } = require('../scripts/production/backfill-owlcms-host-subdivisions');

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

test('targeted and batch sweeps fill subdivisions without re-geocoding confirmed coordinates', async () => {
    const rows = [{ ...base, latitude: 45.4, longitude: -73.5 },
        { ...base, meet_id: 47, city: '3055 Bd Rome, Brossard, QC J4Y 1S9', latitude: 45.45, longitude: -73.45 }];
    const client = mockClient(rows);
    const geocode = jest.fn();
    jest.doMock('dotenv', () => ({ config: jest.fn() }));
    jest.doMock('@supabase/supabase-js', () => ({ createClient: () => ({
        from: table => table === 'owlcms_meets' ? client.from() : mockClient([]).from()
    }) }));
    jest.doMock('../scripts/production/owlcms-geocoder', () => ({ geocodeOwlcmsMeet: geocode }));
    const { sweep } = require('../scripts/production/sweep-owlcms-geocodes');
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
