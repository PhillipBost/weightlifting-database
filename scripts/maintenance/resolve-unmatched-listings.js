/**
 * Resolve Unmatched Meet Listings
 * 
 * This script runs through all usaw_meet_listings that have 'unmatched' status
 * and attempts to link them to verified meets in usaw_meets by Name and Date.
 * It's designed to run on a daily schedule to catch listings that get their
 * official results logged *after* the listing was originally created.
 */

require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { dateIssue } = require('../geographic/lib/meet-geography-validation');
const { createMeetIngestion, readPages, guardValues } = require('../geographic/meet-geography-reconciler');

const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SECRET_KEY
);

async function resolveUnmatched() {
    const ingest = createMeetIngestion(supabase);
    console.log("🔍 Finding unmatched meet listings...");

    // 1. Get all unmatched listings
    // We only need ones that have a start_date, because if they don't, we can't reliably match anyway
    const unmatched = await readPages(supabase, 'usaw_meet_listings', 'listing_id',
        'listing_id,meet_name,start_date,end_date,event_date', query => query.eq('meet_match_status', 'unmatched')
            .is('meet_id', null).not('start_date', 'is', null));

    if (!unmatched || unmatched.length === 0) {
        console.log("✅ No unmatched listings found.");
        return;
    }

    console.log(`📋 Found ${unmatched.length} unmatched listings. Attempting to match against usaw_meets...`);

    let matchCount = 0;

    for (const listing of unmatched) {
        if (dateIssue(listing)) {
            console.warn('Listing date held for review: ' + listing.listing_id);
            continue;
        }
        const { data: match, error: matchErr } = await supabase
            .from('usaw_meets')
            .select('meet_id')
            .eq('Meet', listing.meet_name)
            .eq('Date', listing.start_date)
            .limit(2)
            .maybeSingle();

        if (matchErr) {
            console.error(`  ⚠️ Warning: Query error matching "${listing.meet_name}":`, matchErr.message);
            continue;
        }

        if (match && match.meet_id) {
            console.log(`  🔗 Matched: "${listing.meet_name}" -> Meet ID ${match.meet_id}`);

            const { data: linked, error: updateErr } = await guardValues(supabase
                .from('usaw_meet_listings')
                .update({
                    meet_match_status: 'matched',
                    meet_id: match.meet_id
                })
                .eq('listing_id', listing.listing_id)
                .eq('meet_match_status', 'unmatched')
                .eq('meet_name', listing.meet_name)
                .eq('start_date', listing.start_date)
                .is('meet_id', null), listing, ['event_date', 'end_date'])
                .select('listing_id').maybeSingle();

            if (updateErr) {
                console.error(`  ❌ Error updating listing ${listing.listing_id}:`, updateErr.message);
            } else if (linked) {
                matchCount++;
                await ingest(match.meet_id);
            }
        }
    }

    console.log(`\n🎉 Finished matching. Successfully resolved ${matchCount} listings.`);
}

resolveUnmatched().catch(e => {
    console.error("Fatal error:", e);
    process.exit(1);
});
