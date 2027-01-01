'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { importOwlcmsJson } = require('../scripts/production/owlcms-importer');
const { protectedHost, hostMunicipality, resolveSubdivision } =
    require('../scripts/production/lib/owlcms-host-subdivision');

const read = file => fs.readFileSync(path.join(__dirname, '..', 'migrations', file), 'utf8').replace(/\r/g, '');
const migration = read('add_owlcms_review_uploader_selections.sql');
const submission = sql => sql.match(/CREATE OR REPLACE FUNCTION public\.submit_owlcms_review_request\([\s\S]*?\$\$ LANGUAGE plpgsql;/)[0];

test('submission changes only the optional argument and its independent insert value', () => {
    const original = submission(read('add_owlcms_review_queue.sql'));
    expect(submission(migration)).toBe(original
        .replace('p_uploaded_by             UUID DEFAULT NULL',
            'p_uploaded_by             UUID DEFAULT NULL,\n    p_uploader_selections     JSONB DEFAULT NULL')
        .replace('base_meet_version, base_payload_hash', 'base_meet_version, base_payload_hash, uploader_selections')
        .replace('v_meet.revision_version, v_meet.raw_payload_hash',
            'v_meet.revision_version, v_meet.raw_payload_hash, p_uploader_selections'));
    expect(migration).not.toMatch(/UPDATE public\.owlcms_meets|CREATE OR REPLACE FUNCTION public\.approve/i);
});

test('one unambiguous submission signature replaces the old overload with service access', () => {
    const oldTypes = 'BIGINT, TEXT, TEXT, TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT, UUID';
    const sql = migration.replace(/\s+/g, ' ');
    const name = 'public.submit_owlcms_review_request';
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS uploader_selections JSONB;');
    expect(sql).toContain('DROP FUNCTION IF EXISTS ' + name + '( ' + oldTypes + ' );');
    expect(sql).toContain('REVOKE ALL ON FUNCTION ' + name + '( ' + oldTypes + ', JSONB ) FROM PUBLIC, anon, authenticated;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION ' + name + '( ' + oldTypes + ', JSONB ) TO service_role, postgres;');
    expect(sql).toContain("NOTIFY pgrst, 'reload schema'; COMMIT;");
});

const canada = { continent_id:null, country_id:'2', organizer_id:'42', host_country_code:'CAN',
    competition_scope:'local', additional_notes:'retain separately', cleared:[] };
const file = country => ({
    formatVersion:'2.0', competition:{competitionName:'Separate meet', competitionDate:'2026-01-01',
        competitionCity:'3055 Bd Rome, Brossard, QC J4Y 1S9', ...(country && { country })},
    athletes:[{firstName:'A', lastName:'B', snatch1ActualLift:60}]
});

// Exercise the backend preview and enrichment boundary, without simulating a
// database approval or requiring a frontend checkout.
test.each([
    ['selected host', canada, null, 'Brossard', false],
    ['cleared city', {...canada, cleared:['city']}, null, null, true],
    ['cleared subdivision', {...canada, cleared:['host_subdivision_code']}, null, 'Brossard', true],
    ['conflicting host', canada, 'United States', null, false],
    ['legacy request', null, 'Canada', 'Brossard', false],
    ['omitted selections', undefined, 'Canada', 'Brossard', false]
])('%s preserves file evidence and geographic intent across previews', async (_, selections, country, city, protectedRow) => {
    const payload = file(country);
    const original = structuredClone(payload);
    const saved = structuredClone(selections);
    const baseline = (await importOwlcmsJson(payload, {dryRun:true})).meet;
    for (let i = 0; i < 2; i++) {
        const {meet} = await importOwlcmsJson(payload, {dryRun:true, uploaderSelections:selections});
        expect(meet).toMatchObject({city, host_country_code:'CAN',
            raw_payload_hash:baseline.raw_payload_hash, raw_storage_hash:baseline.raw_storage_hash,
            raw_storage_bytes:baseline.raw_storage_bytes});
        expect(payload).toEqual(original);
        expect(selections).toEqual(saved);
        const row = {...meet, uploader_selections:selections};
        expect(protectedHost(row)).toBe(protectedRow);
        const source = {...row, city:payload.competition.competitionCity};
        if (protectedRow || !city) {
            expect(hostMunicipality(source).city).toBeNull();
            expect((await resolveSubdivision(source)).patch).toEqual({});
        } else {
            expect(hostMunicipality(source).city).toBe(city);
            expect((await resolveSubdivision(source)).patch).toMatchObject({host_subdivision_code:'CA-QC'});
        }
    }
});
