'use strict';

jest.mock('../scripts/production/iwf-config', () => ({ supabaseIWF: { from: jest.fn() } }));
const db = require('../scripts/production/iwf-config').supabaseIWF;
const { parseEventCity } = require('../scripts/production/lib/iwf-location');
const { parseLocationData, upsertIWFMeetLocation } = require('../scripts/production/iwf-meet-manager');
const { hostMunicipality, resolveSubdivision } = require('../scripts/production/lib/owlcms-host-subdivision');
const { geocodeOwlcmsMeet } = require('../scripts/production/owlcms-geocoder');
const { importOwlcmsJson } = require('../scripts/production/owlcms-importer');

test.each([
    ['TUNIS \t\t\t TUN','TUN','Tunis'],
    ['TUNIS, TUN','TUN','Tunis'],
    ['INDIANAPOLIS, USA','USA','INDIANAPOLIS'],
    ['Balewadi, Pune, IND','IND','Pune'],
    ['Balewadi Pune,','IND','Pune'],
    ['IS \t\t TUN','TUN',null],
    ['123 Main St, Portland, USA','USA',null],
    ['Venue, City, CAN','CAN',null],
    ['TUN','TUN',null]
])('card %s retains only the municipality', (location, country, expected) => {
    expect(parseEventCity(location, country, 'old cache')).toBe(expected);
});

test('international imports preserve locality separately and cannot replace a reviewed city', async () => {
    const location = parseLocationData({location_city:'Pune',location_country:'IND',location_text:'Balewadi, Pune, IND'});
    expect(location).toMatchObject({city:'Pune', location_text:'Balewadi, Pune, India'});
    const saved = { ...location, latitude:18.57, longitude:73.77 };
    const table = { select(){return this;}, eq(){return this;}, maybeSingle:async()=>({data:saved}) };
    db.from.mockReturnValue(table);
    await upsertIWFMeetLocation(337,location);
    await upsertIWFMeetLocation(337,{...location,city:'Mumbai'});
    expect(saved.city).toBe('Pune');
    table.maybeSingle = async () => ({ error:{message:'read failed'} });
    await expect(upsertIWFMeetLocation(337,location)).rejects.toThrow('read failed');
});

const canada = { host_country_code:'CAN',country:'Canada' };
test.each([
    ['La Prairie, QC J5R 1W8','La Prairie'],
    ['St-Hyacinthe, QC, J2T 2A8','Saint-Hyacinthe'],
    ['Saint-Hyacinthe J4B 6K5','Saint-Hyacinthe'],
    ['Sherbrooke, QC,  J1H 5S6','Sherbrooke'],
    [' 290 Rue Brassard, Saint-Michel-des-Saints, QC J0K 3B0','Saint-Michel-des-Saints'],
    ['1100 boul. Taschereau, Laprairie QC J5R 1W8','La Prairie'],
    ['1100 Bd Taschereau, La Prairie, QC J5R 1W8','La Prairie'],
    ['3055 Bd Rome, Brossard, QC J4Y 1S9','Brossard'],
    ['3055 boul. Rome, Brossard J4Y 1S9','Brossard'],
    ['LAPRAIRIE','La Prairie'],
    ['SAINT-MICHEL-DES-SAINTS','Saint-Michel-des-Saints'],
    ['Montréal','Montréal']
])('normalizes %s without changing the source', (city, expected) => {
    const row = {...canada,city};
    expect(hostMunicipality(row).city).toBe(expected);
    expect(hostMunicipality({...row,city:expected}).city).toBe(expected);
    expect(row.city).toBe(city);
});

test('the raw embedded province is still available to subdivision resolution',async()=>{
    const row = {...canada,city:'1100 boul. Taschereau, Laprairie QC J5R 1W8'};
    expect(hostMunicipality(row)).toMatchObject({street:'1100 boul. Taschereau',postalCode:'J5R 1W8',regionCode:'CA-QC'});
    expect((await resolveSubdivision(row)).patch.host_subdivision_name).toBe('Québec');
});

test.each([
    { city:'PANAMÁ- PANAMÁ', country:'Panamá',host_country_code:'PAN' },
    { city:'Ecuador',host_country_code:'ECU' },
    { ...canada,city:'Québec, QC',host_subdivision_code:'CA-ON' },
    { ...canada,city:'Québec, QC',selectedCountry:'USA' },
    { ...canada,city:'Québec, QC',cleared:['city'] },
    { ...canada,city:'Québec, QC',geography_inference:{manual_override:true} },
    { city:'290 Rue Brassard, Unknown',federation_id:'CAN' }
])('holds conflicting or protected input %j',row=>{
    expect(hostMunicipality(row).city).toBeNull();
});

test('import preview cleans addresses without modifying the archive',async()=>{
    const raw = '3055 Bd Rome, Brossard, QC J4Y 1S9';
    const payload = {formatVersion:'2.0',competition:{competitionName:'Test',competitionDate:'2026-01-01',
        competitionCity:raw}, athletes:[{firstName:'A',lastName:'B',snatch1ActualLift:60}]};
    const result = await importOwlcmsJson(payload,{dryRun:true,uploaderSelections:{host_country_code:'CAN'}});
    expect(result.meet).toMatchObject({city:'Brossard',host_country_code:'CAN'});
    const cleared = await importOwlcmsJson(payload,{dryRun:true,
        uploaderSelections:{host_country_code:'CAN',cleared:['host_subdivision_code']}});
    expect(cleared.meet.city).toBe('Brossard');
    expect(payload.competition.competitionCity).toBe(raw);
});

test('United States address requires matching street, municipality, region and postal code',async()=>{
    const city = '624 Anderson St, Charlotte, NC 28205';
    const parsed = hostMunicipality({city,host_country_code:'USA'});
    expect(parsed).toMatchObject({city:'Charlotte',street:'624 Anderson St',regionCode:'US-NC',postalCode:'28205'});
    const location = {...parsed,country:'USA',venue:parsed.street,subdivision:parsed.regionName};
    const point = { latitude:35.24, longitude:-80.79, country_code:'US',subdivision_name:'North Carolina',
        address:{city:'Charlotte',road:'Anderson Street',house_number:'624',postcode:'28205'} };
    const lookup = () => geocodeOwlcmsMeet(location,async()=>[],async()=>point);
    expect(await lookup()).toMatchObject({provider:'nominatim',latitude:35.24});
    point.address.postcode = '28206';
    expect(await lookup()).toBeNull();
    point.address.postcode = '28205';
    point.address.house_number = '625';
    expect(await lookup()).toBeNull();
});

const host = { city:'La Prairie', country:'CAN', venue:'École de La Magdeleine',subdivision:'Québec' };
const feature = (props={}) => ({geometry:{coordinates:[-73.5,45.4]},properties:{
    city:host.city,countrycode:'ca',name:host.venue,state:host.subdivision,...props}});
test.each([{city:'Percé'},{countrycode:'us'},{countrycode:''},{name:'City Hall'},{state:'Ontario'}])(
    'rejects contradictory coordinates %j from both providers', async props=>{
        const f = feature(props);
        const fallback = {latitude:45,longitude:-73,address:f.properties, country_code:f.properties.countrycode.toUpperCase(),
            name:f.properties.name,subdivision_name:f.properties.state};
        expect(await geocodeOwlcmsMeet(host,async()=>[f],async()=>fallback)).toBeNull();
    });
test('accepts one verified venue, rejects multiple hits and city-only searches',async()=>{
    const fallback = jest.fn();
    expect(await geocodeOwlcmsMeet(host,async()=>[feature()],fallback)).toMatchObject({latitude:45.4,longitude:-73.5});
    expect(await geocodeOwlcmsMeet(host,async()=>[feature(),feature()],fallback)).toBeNull();
    expect(await geocodeOwlcmsMeet({...host,venue:null},jest.fn(),fallback)).toBeNull();
    expect(fallback).not.toHaveBeenCalled();
});
