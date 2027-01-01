'use strict';

jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('@supabase/supabase-js', () => ({
    createClient: () => ({
        from: () => ({
            select() { return this; }, is() { return this; },
            eq: () => ({ data: [] }), limit: () => ({ data: [] })
        })
    })
}));
jest.mock('../scripts/production/owlcms-geocoder', () => ({ geocodeOwlcmsMeet: jest.fn() }));
jest.mock('../scripts/production/lib/owlcms-host-subdivision', () => ({
    publishedMeets: jest.fn(), saveIfUnchanged: jest.fn(), resolveSubdivision: jest.fn(),
    protectedHost: () => false, coordinates: () => true, hostMunicipality: row => row
}));

const { publishedMeets, saveIfUnchanged, resolveSubdivision } =
    require('../scripts/production/lib/owlcms-host-subdivision');
const { revalidateArchive } = require('../scripts/production/lib/revalidate-archive');
const { sweep } = require('../scripts/production/sweep-owlcms-geocodes');
const { backfill } = require('../scripts/production/backfill-owlcms-host-subdivisions');

beforeEach(() => {
    jest.resetAllMocks();
    jest.replaceProperty(process, 'env', {
        REVALIDATION_ORIGIN: 'https://frontend.invalid/',
        REVALIDATION_SECRET: 'primary', OWLCMS_API_KEY: 'fallback'
    });
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    publishedMeets.mockReturnValue([{ meet_id: 1 }, { meet_id: 2 }]);
    resolveSubdivision.mockResolvedValue({ reason: 'resolved', patch: { host_subdivision_code: 'CA-QC' } });
    saveIfUnchanged.mockResolvedValue(true);
});
afterEach(() => jest.restoreAllMocks());

test('one authenticated archive request follows both persisted changes', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    await sweep();
    expect(saveIfUnchanged).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.invocationCallOrder[0]).toBeGreaterThan(saveIfUnchanged.mock.invocationCallOrder[1]);
    const [url, options] = fetch.mock.calls[0];
    expect(url.href).toBe('https://frontend.invalid/api/revalidate');
    expect(options).toMatchObject({
        method: 'POST', redirect: 'error', body: '{"path":"/archive"}',
        headers: { 'Content-Type': 'application/json', 'x-revalidate-secret': 'primary' }
    });
    expect(timeout).toHaveBeenCalledWith(5000);
});

test('targeted sweep uses fallback when the primary secret is blank', async () => {
    process.env.REVALIDATION_SECRET = ' ';
    publishedMeets.mockReturnValue([{ meet_id: 1 }]);
    await sweep({ meetId: 1 });
    expect(fetch.mock.calls[0][1].headers['x-revalidate-secret']).toBe('fallback');
});

test('previews, empty patches and lost concurrent writes do not refresh', async () => {
    await backfill({}, false);
    expect(saveIfUnchanged).not.toHaveBeenCalled();
    saveIfUnchanged.mockResolvedValue(false);
    await sweep();
    await backfill({}, true);
    resolveSubdivision.mockResolvedValue({ reason: 'complete', patch: {} });
    await sweep();
    expect(fetch).not.toHaveBeenCalled();
});

test('failed refresh preserves applied backfill counts and logs only status', async () => {
    fetch.mockResolvedValue({ ok: false, status: 503 });
    await expect(backfill({}, true)).resolves.toMatchObject({ updated: 2, failed: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.any(String), 503);
});

test.each([() => sweep(), () => backfill({}, true)])('partial success refreshes even on pagination failure %#', async run => {
    publishedMeets.mockReturnValue((async function* () {
        yield { meet_id: 1 };
        throw new Error('page failed');
    })());
    fetch.mockRejectedValue(new Error('primary'));
    await expect(run()).rejects.toThrow('page failed');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
    expect(JSON.stringify(console.warn.mock.calls)).not.toContain('primary');
});

test('missing credentials and unsafe origins skip requests', async () => {
    for (const origin of ['', 'invalid', 'http://frontend.invalid', 'https://user@frontend.invalid']) {
        process.env.REVALIDATION_ORIGIN = origin;
        await revalidateArchive();
    }
    process.env.REVALIDATION_ORIGIN = 'https://frontend.invalid';
    delete process.env.REVALIDATION_SECRET;
    delete process.env.OWLCMS_API_KEY;
    await revalidateArchive();
    expect(fetch).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(5);
});
