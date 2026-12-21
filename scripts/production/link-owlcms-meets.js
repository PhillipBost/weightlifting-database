#!/usr/bin/env node
/**
 * PRODUCTION: Cross-Federation OWLCMS Meet Overlap Detector & Linker
 *
 * Detects same-event competitions between OWLCMS meets and USAW/IWF meets
 * using linked athletes (public.athlete_aliases), date proximity (default ±7 days),
 * and exact snatch + clean & jerk matches.
 *
 * Records discovered pairs in public.cross_federation_meet_links with status = 'detected'.
 * Never overwrites rows where manual_override = true or status = 'rejected'.
 * Shard enrichment in assembler.js strictly requires status = 'confirmed'.
 *
 * Usage:
 *   node scripts/production/link-owlcms-meets.js
 *   node scripts/production/link-owlcms-meets.js --meet-id=4
 *   node scripts/production/link-owlcms-meets.js --dry-run --day-window=7
 */

require('dotenv').config();
const { Pool } = require('pg');

const ALGORITHM_VERSION = 'v1.0-date-lift-overlap';

function getPgConfig() {
    if (process.env.DATABASE_URL) {
        return {
            connectionString: process.env.DATABASE_URL,
            ssl: process.env.DATABASE_URL.includes('sslmode=require') || process.env.DB_SSL === 'true'
                ? { rejectUnauthorized: false }
                : false
        };
    }
    return {
        user: process.env.DB_USER || 'postgres',
        host: process.env.DB_HOST || 'localhost',
        database: process.env.DB_NAME || 'postgres',
        password: process.env.DB_PASSWORD,
        port: parseInt(process.env.DB_PORT || '5432', 10),
        ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false
    };
}

function classifyRelationship(exactSnatchCjMatches, sourceCoveragePct, targetCoveragePct) {
    if (exactSnatchCjMatches >= 3 && sourceCoveragePct >= 80 && targetCoveragePct >= 80) {
        return 'full_1_to_1';
    }
    const maxCoverage = Math.max(sourceCoveragePct || 0, targetCoveragePct || 0);
    if (exactSnatchCjMatches >= 3 || (exactSnatchCjMatches >= 2 && maxCoverage >= 50)) {
        return 'subset_overlap';
    }
    return 'single_athlete_overlap';
}

function parseCliArgs(argv) {
    const args = {
        meetId: null,
        dayWindow: 7,
        dryRun: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dry-run' || arg === '-d') {
            args.dryRun = true;
        } else if (arg.startsWith('--meet-id=')) {
            args.meetId = parseInt(arg.split('=')[1], 10);
        } else if ((arg === '--meet-id' || arg === '--meet') && argv[i + 1]) {
            args.meetId = parseInt(argv[++i], 10);
        } else if (arg.startsWith('--day-window=')) {
            args.dayWindow = parseInt(arg.split('=')[1], 10);
        } else if (arg === '--day-window' && argv[i + 1]) {
            args.dayWindow = parseInt(argv[++i], 10);
        }
    }
    if (!Number.isFinite(args.dayWindow) || args.dayWindow < 0 || args.dayWindow > 30) {
        throw new Error(`Invalid --day-window value: ${args.dayWindow} (expected 0..30)`);
    }
    if (args.meetId !== null && !Number.isFinite(args.meetId)) {
        throw new Error(`Invalid --meet-id value: ${args.meetId}`);
    }
    return args;
}

const DETECT_OVERLAPS_SQL = `
WITH owlcms_meet_sizes AS (
    SELECT
        r.meet_id,
        COUNT(DISTINCT r.lifter_id)::int AS total_athletes
    FROM public.owlcms_meet_results r
    GROUP BY r.meet_id
),
usaw_meet_sizes AS (
    SELECT
        r.meet_id,
        COUNT(DISTINCT r.lifter_id)::int AS total_athletes
    FROM public.usaw_meet_results r
    GROUP BY r.meet_id
),
iwf_meet_sizes AS (
    SELECT
        r.db_meet_id,
        COUNT(DISTINCT r.db_lifter_id)::int AS total_athletes
    FROM public.iwf_meet_results r
    GROUP BY r.db_meet_id
),
overlap_candidates AS (
    -- 1. OWLCMS <-> USAW overlaps via athlete_aliases
    SELECT
        om.meet_id AS owlcms_meet_id,
        om.meet_name AS owlcms_meet_name,
        om.start_date AS owlcms_start_date,
        COALESCE(om.end_date, om.start_date) AS owlcms_end_date,
        'usaw'::text AS target_federation,
        um.meet_id::text AS target_meet_id,
        um."Meet" AS target_meet_name,
        COALESCE(
            um."Date",
            CASE
                WHEN ur.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ur.date FROM 1 FOR 10)::date
                ELSE NULL
            END
        ) AS target_meet_date,
        oms.total_athletes AS source_total_athletes,
        ums.total_athletes AS target_total_athletes,
        omr.lifter_id AS owlcms_lifter_id,
        (
            omr.total IS NOT NULL
            AND omr.total > 0
            AND ur.total ~ '^\\d+(\\.\\d+)?$'
            AND ur.total::numeric = omr.total
        ) AS is_exact_total_match,
        (
            omr.best_snatch IS NOT NULL
            AND omr.best_cj IS NOT NULL
            AND ur.best_snatch ~ '^\\d+(\\.\\d+)?$'
            AND ur.best_cj ~ '^\\d+(\\.\\d+)?$'
            AND ur.best_snatch::numeric = omr.best_snatch
            AND ur.best_cj::numeric = omr.best_cj
        ) AS is_exact_snatch_cj_match
    FROM public.owlcms_meets om
    JOIN public.owlcms_meet_results omr
        ON omr.meet_id = om.meet_id
    JOIN owlcms_meet_sizes oms
        ON oms.meet_id = om.meet_id
    JOIN public.athlete_aliases aa
        ON aa.usaw_lifter_id IS NOT NULL
       AND (aa.owlcms_lifter_id = omr.lifter_id OR aa.owlcms_lifter_id_2 = omr.lifter_id)
    JOIN public.usaw_meet_results ur
        ON ur.lifter_id = aa.usaw_lifter_id
    JOIN public.usaw_meets um
        ON um.meet_id = ur.meet_id
    JOIN usaw_meet_sizes ums
        ON ums.meet_id = um.meet_id
    WHERE om.start_date IS NOT NULL
      AND ($1::bigint IS NULL OR om.meet_id = $1::bigint)
      AND COALESCE(
          um."Date",
          CASE
              WHEN ur.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ur.date FROM 1 FOR 10)::date
              ELSE NULL
          END
      ) BETWEEN om.start_date - ($2::int * INTERVAL '1 day')
            AND COALESCE(om.end_date, om.start_date) + ($2::int * INTERVAL '1 day')

    UNION ALL

    -- 2. OWLCMS <-> IWF overlaps via athlete_aliases
    SELECT
        om.meet_id AS owlcms_meet_id,
        om.meet_name AS owlcms_meet_name,
        om.start_date AS owlcms_start_date,
        COALESCE(om.end_date, om.start_date) AS owlcms_end_date,
        'iwf'::text AS target_federation,
        COALESCE(im.iwf_meet_id, im.db_meet_id::text) AS target_meet_id,
        im.meet AS target_meet_name,
        COALESCE(
            im.date_iso,
            CASE
                WHEN ir.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ir.date FROM 1 FOR 10)::date
                ELSE NULL
            END
        ) AS target_meet_date,
        oms.total_athletes AS source_total_athletes,
        ims.total_athletes AS target_total_athletes,
        omr.lifter_id AS owlcms_lifter_id,
        (
            omr.total IS NOT NULL
            AND omr.total > 0
            AND ir.total ~ '^\\d+(\\.\\d+)?$'
            AND ir.total::numeric = omr.total
        ) AS is_exact_total_match,
        (
            omr.best_snatch IS NOT NULL
            AND omr.best_cj IS NOT NULL
            AND ir.best_snatch ~ '^\\d+(\\.\\d+)?$'
            AND ir.best_cj ~ '^\\d+(\\.\\d+)?$'
            AND ir.best_snatch::numeric = omr.best_snatch
            AND ir.best_cj::numeric = omr.best_cj
        ) AS is_exact_snatch_cj_match
    FROM public.owlcms_meets om
    JOIN public.owlcms_meet_results omr
        ON omr.meet_id = om.meet_id
    JOIN owlcms_meet_sizes oms
        ON oms.meet_id = om.meet_id
    JOIN public.athlete_aliases aa
        ON aa.iwf_db_lifter_id IS NOT NULL
       AND (aa.owlcms_lifter_id = omr.lifter_id OR aa.owlcms_lifter_id_2 = omr.lifter_id)
    JOIN public.iwf_meet_results ir
        ON ir.db_lifter_id = aa.iwf_db_lifter_id
    JOIN public.iwf_meets im
        ON im.db_meet_id = ir.db_meet_id
    JOIN iwf_meet_sizes ims
        ON ims.db_meet_id = im.db_meet_id
    WHERE om.start_date IS NOT NULL
      AND ($1::bigint IS NULL OR om.meet_id = $1::bigint)
      AND COALESCE(
          im.date_iso,
          CASE
              WHEN ir.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ir.date FROM 1 FOR 10)::date
              ELSE NULL
          END
      ) BETWEEN om.start_date - ($2::int * INTERVAL '1 day')
            AND COALESCE(om.end_date, om.start_date) + ($2::int * INTERVAL '1 day')
)
SELECT
    oc.owlcms_meet_id,
    oc.owlcms_meet_name,
    oc.owlcms_start_date,
    oc.owlcms_end_date,
    oc.target_federation,
    oc.target_meet_id,
    oc.target_meet_name,
    oc.target_meet_date,
    (oc.target_meet_date - oc.owlcms_start_date)::int AS date_delta_days,
    COUNT(DISTINCT oc.owlcms_lifter_id)::int AS shared_linked_athletes,
    oc.source_total_athletes,
    oc.target_total_athletes,
    COUNT(DISTINCT oc.owlcms_lifter_id) FILTER (WHERE oc.is_exact_total_match)::int AS exact_total_matches,
    COUNT(DISTINCT oc.owlcms_lifter_id) FILTER (WHERE oc.is_exact_snatch_cj_match)::int AS exact_snatch_cj_matches
FROM overlap_candidates oc
GROUP BY
    oc.owlcms_meet_id,
    oc.owlcms_meet_name,
    oc.owlcms_start_date,
    oc.owlcms_end_date,
    oc.target_federation,
    oc.target_meet_id,
    oc.target_meet_name,
    oc.target_meet_date,
    oc.source_total_athletes,
    oc.target_total_athletes
HAVING COUNT(DISTINCT oc.owlcms_lifter_id) FILTER (WHERE oc.is_exact_snatch_cj_match) >= 1
ORDER BY
    exact_snatch_cj_matches DESC,
    exact_total_matches DESC,
    shared_linked_athletes DESC;
`;

const UPSERT_LINK_SQL = `
INSERT INTO public.cross_federation_meet_links (
    source_federation,
    source_meet_id,
    target_federation,
    target_meet_id,
    relationship_type,
    status,
    date_delta_days,
    shared_linked_athletes,
    exact_total_matches,
    exact_snatch_cj_matches,
    source_total_athletes,
    target_total_athletes,
    source_coverage_pct,
    target_coverage_pct,
    evidence,
    algorithm_version
)
VALUES (
    'owlcms', $1, $2, $3, $4, 'detected',
    $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14
)
ON CONFLICT (source_federation, source_meet_id, target_federation, target_meet_id)
DO UPDATE SET
    relationship_type       = EXCLUDED.relationship_type,
    date_delta_days         = EXCLUDED.date_delta_days,
    shared_linked_athletes  = EXCLUDED.shared_linked_athletes,
    exact_total_matches     = EXCLUDED.exact_total_matches,
    exact_snatch_cj_matches = EXCLUDED.exact_snatch_cj_matches,
    source_total_athletes   = EXCLUDED.source_total_athletes,
    target_total_athletes   = EXCLUDED.target_total_athletes,
    source_coverage_pct     = EXCLUDED.source_coverage_pct,
    target_coverage_pct     = EXCLUDED.target_coverage_pct,
    evidence                = EXCLUDED.evidence,
    algorithm_version       = EXCLUDED.algorithm_version,
    updated_at              = NOW()
WHERE public.cross_federation_meet_links.manual_override = FALSE
  AND public.cross_federation_meet_links.status <> 'rejected'
RETURNING link_id, status;
`;

async function runLinkOwlcmsMeets(options = {}) {
    const meetId = options.meetId ?? null;
    const dayWindow = options.dayWindow ?? 7;
    const dryRun = Boolean(options.dryRun);

    const pool = new Pool(getPgConfig());
    const client = await pool.connect();

    try {
        const res = await client.query(DETECT_OVERLAPS_SQL, [meetId, dayWindow]);
        const candidates = res.rows || [];

        const summary = {
            scanned_pairs: candidates.length,
            upserted: 0,
            skipped_locked_or_rejected: 0,
            dry_run: dryRun,
            pairs: []
        };

        for (const row of candidates) {
            const sourceCoveragePct = row.source_total_athletes > 0
                ? Number(((100.0 * row.exact_snatch_cj_matches) / row.source_total_athletes).toFixed(2))
                : 0;
            const targetCoveragePct = row.target_total_athletes > 0
                ? Number(((100.0 * row.exact_snatch_cj_matches) / row.target_total_athletes).toFixed(2))
                : 0;

            const relationshipType = classifyRelationship(
                row.exact_snatch_cj_matches,
                sourceCoveragePct,
                targetCoveragePct
            );

            const evidence = {
                owlcms_meet_name: row.owlcms_meet_name,
                owlcms_start_date: row.owlcms_start_date,
                owlcms_end_date: row.owlcms_end_date,
                target_meet_name: row.target_meet_name,
                target_meet_date: row.target_meet_date,
                day_window: dayWindow
            };

            summary.pairs.push({
                owlcms_meet_id: String(row.owlcms_meet_id),
                target_federation: row.target_federation,
                target_meet_id: row.target_meet_id,
                relationship_type: relationshipType,
                date_delta_days: row.date_delta_days,
                exact_snatch_cj_matches: row.exact_snatch_cj_matches,
                source_coverage_pct: sourceCoveragePct,
                target_coverage_pct: targetCoveragePct
            });

            if (dryRun) {
                console.log(
                    `[MEET-LINKER][DRY-RUN] owlcms:${row.owlcms_meet_id} <-> ${row.target_federation}:${row.target_meet_id} ` +
                    `(${relationshipType}, delta=${row.date_delta_days}d, exact=${row.exact_snatch_cj_matches}, ` +
                    `src=${sourceCoveragePct}%, tgt=${targetCoveragePct}%)`
                );
                continue;
            }

            const upsertRes = await client.query(UPSERT_LINK_SQL, [
                String(row.owlcms_meet_id),
                row.target_federation,
                row.target_meet_id,
                relationshipType,
                row.date_delta_days,
                row.shared_linked_athletes,
                row.exact_total_matches,
                row.exact_snatch_cj_matches,
                row.source_total_athletes,
                row.target_total_athletes,
                sourceCoveragePct,
                targetCoveragePct,
                JSON.stringify(evidence),
                ALGORITHM_VERSION
            ]);

            if (upsertRes.rowCount > 0) {
                summary.upserted++;
            } else {
                summary.skipped_locked_or_rejected++;
            }
        }

        console.log(
            `[MEET-LINKER] Complete (dry_run=${dryRun}): ${summary.scanned_pairs} pairs detected, ` +
            `${summary.upserted} upserted, ${summary.skipped_locked_or_rejected} skipped (manual/rejected).`
        );
        return summary;
    } catch (err) {
        if (err && err.code === '42P01') {
            console.warn('[MEET-LINKER] Table public.cross_federation_meet_links does not exist yet; run migration migrations/create_cross_federation_meet_links.sql first.');
            return { skipped_missing_table: true, scanned_pairs: 0, upserted: 0 };
        }
        throw err;
    } finally {
        client.release();
        await pool.end();
    }
}

if (require.main === module) {
    let args;
    try {
        args = parseCliArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`[MEET-LINKER] ${err.message}`);
        process.exit(1);
    }

    runLinkOwlcmsMeets(args)
        .then(() => process.exit(0))
        .catch(err => {
            console.error('[MEET-LINKER] Fatal error:', err.message);
            process.exit(1);
        });
}

module.exports = {
    runLinkOwlcmsMeets,
    classifyRelationship,
    ALGORITHM_VERSION
};
