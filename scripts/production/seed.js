const { Client } = require('pg');
const { generateAthlete } = require('./assembler');
require('dotenv').config();

const clientConfigs = {
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
};

const BATCH_SIZE = 1000;

async function run() {
    const client = new Client(clientConfigs);
    try {
        await client.connect();
        console.log(`[DATA FACTORY] Starting Universal Bulk Re-Seed (Phase 4.3)...`);

        // --- PASS 1: DOMESTIC & LINKED POPULATION ---
        // This covers every athlete in usaw_lifters (including those with IWF links)
        console.log(`\n[PASS 1] Generating shards for USAW Lifters...`);
        let lastUsawId = 0;
        let totalUsaw = 0;

        while (true) {
            const res = await client.query(
                `SELECT lifter_id FROM usaw_lifters WHERE lifter_id > $1 ORDER BY lifter_id ASC LIMIT $2`,
                [lastUsawId, BATCH_SIZE]
            );

            if (res.rows.length === 0) break;

            for (let row of res.rows) {
                // Pass explicit usaw_lifter_id to prevent numeric membership_number collisions
                await generateAthlete({ usaw_lifter_id: row.lifter_id }, client);
                lastUsawId = row.lifter_id;
            }

            totalUsaw += res.rows.length;
            console.log(`[PASS 1] Progress: ${totalUsaw} USAW athletes processed (last lifter_id: ${lastUsawId}).`);
        }

        // --- PASS 2: INTERNATIONAL-ONLY POPULATION ---
        // This covers international athletes with no domestic record.
        console.log(`\n[PASS 2] Generating shards for IWF-Only Lifters (unlinked)...`);
        let lastIwfId = 0;
        let totalIwf = 0;

        while (true) {
            const res = await client.query(
                `SELECT il.db_lifter_id 
                 FROM iwf_lifters il 
                 LEFT JOIN athlete_aliases aa ON (il.db_lifter_id = aa.iwf_db_lifter_id OR il.db_lifter_id = aa.iwf_db_lifter_id_2)
                 WHERE aa.usaw_lifter_id IS NULL
                   AND il.db_lifter_id > $1
                 ORDER BY il.db_lifter_id ASC
                 LIMIT $2`,
                [lastIwfId, BATCH_SIZE]
            );

            if (res.rows.length === 0) break;

            for (let row of res.rows) {
                // Pass explicit iwf_db_lifter_id to prevent numeric iwf_lifter_id collisions
                await generateAthlete({ iwf_db_lifter_id: row.db_lifter_id }, client);
                lastIwfId = row.db_lifter_id;
            }

            totalIwf += res.rows.length;
            console.log(`[PASS 2] Progress: ${totalIwf} IWF-only profiles processed (last db_lifter_id: ${lastIwfId}).`);
        }

        // --- PASS 3: OWLCMS-ONLY POPULATION ---
        // This covers athletes with OWLCMS records who are not aliased to USAW or IWF.
        console.log(`\n[PASS 3] Generating shards for OWLCMS-Only Lifters (unlinked)...`);
        let lastOwlcmsId = 0;
        let totalOwlcms = 0;

        while (true) {
            const res = await client.query(
                `SELECT DISTINCT ol.lifter_id 
                 FROM owlcms_lifters ol 
                 LEFT JOIN athlete_aliases aa ON (ol.lifter_id = aa.owlcms_lifter_id OR ol.lifter_id = aa.owlcms_lifter_id_2)
                 WHERE aa.usaw_lifter_id IS NULL AND aa.iwf_db_lifter_id IS NULL AND aa.iwf_db_lifter_id_2 IS NULL
                   AND ol.lifter_id > $1
                 ORDER BY ol.lifter_id ASC
                 LIMIT $2`,
                [lastOwlcmsId, BATCH_SIZE]
            );

            if (res.rows.length === 0) break;

            for (let row of res.rows) {
                await generateAthlete({ owlcms_id: row.lifter_id }, client);
                lastOwlcmsId = row.lifter_id;
            }

            totalOwlcms += res.rows.length;
            console.log(`[PASS 3] Progress: ${totalOwlcms} OWLCMS-only profiles processed (last lifter_id: ${lastOwlcmsId}).`);
        }

        console.log(`\n[DATA FACTORY] UNIVERSAL BULK RE-SEED COMPLETE.`);
        console.log(`- Batch 1 (Domestic/Linked): ${totalUsaw}`);
        console.log(`- Batch 2 (International-Only): ${totalIwf}`);
        console.log(`- Batch 3 (OWLCMS-Only): ${totalOwlcms}`);

    } catch (err) {
        console.error('[DATA FACTORY] CRITICAL ERROR:', err);
    } finally {
        await client.end();
    }
}

if (require.main === module) {
    run();
}

module.exports = { run };
