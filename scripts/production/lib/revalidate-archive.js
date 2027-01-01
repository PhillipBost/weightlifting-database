'use strict';

async function revalidateArchive() {
    const origin = process.env.REVALIDATION_ORIGIN?.trim();
    const secret = process.env.REVALIDATION_SECRET?.trim() || process.env.OWLCMS_API_KEY?.trim();
    if (!origin || !secret) {
        console.warn('[ARCHIVE] Revalidation skipped. Missing frontend origin or secret.');
        return;
    }

    try {
        const url = new URL(origin);
        if (url.protocol !== 'https:' || url.username || url.password ||
            url.pathname !== '/' || url.search || url.hash) {
            console.warn('[ARCHIVE] Revalidation skipped. Invalid frontend origin.');
            return;
        }
        const response = await fetch(new URL('/api/revalidate', url), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-revalidate-secret': secret },
            body: JSON.stringify({ path: '/archive' }),
            redirect: 'error',
            signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) console.warn('[ARCHIVE] Revalidation failed with status', response.status);
        await response.body?.cancel();
    } catch {
        // Request errors can contain credentials or configuration values.
        console.warn('[ARCHIVE] Revalidation failed. Check frontend configuration and connectivity.');
    }
}

module.exports = { revalidateArchive };
