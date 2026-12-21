#!/usr/bin/env node
/**
 * PRODUCTION: Direct USAW <-> IWF Meet Overlap Detector & Linker
 *
 * Detects same-event competitions between USA Weightlifting (USAW) and
 * International Weightlifting Federation (IWF) meets directly via
 * public.athlete_aliases, date proximity (default ±14 days), and exact
 * snatch + clean & jerk matches — including meets with no OWLCMS upload.
 *
 * Records discovered pairs in public.cross_federation_meet_links with
 * source_federation = 'usaw', target_federation = 'iwf', status = 'detected'.
 * Never overwrites rows where manual_override = true or status = 'rejected'.
 * Shard enrichment in assembler.js strictly requires status = 'confirmed'.
 *
 * Usage:
 *   node scripts/production/link-usaw-iwf-meets.js --all --dry-run
 *   node scripts/production/link-usaw-iwf-meets.js --all
 *   node scripts/production/link-usaw-iwf-meets.js --days=7
 *   node scripts/production/link-usaw-iwf-meets.js --usaw-meet-ids=7496,7026
 *   node scripts/production/link-usaw-iwf-meets.js --iwf-meet-ids=705 --day-window=14
 */

require('dotenv').config();
const { Pool } = require('pg');
const { classifyRelationship } = require('./link-owlcms-meets');

const ALGORITHM_VERSION = 'v1.0-usaw-iwf-date-lift-overlap';

function hasDirectPgConfig() {
    return Boolean(process.env.DATABASE_URL || process.env.DB_PASSWORD);
}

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

function parseIdList(raw) {
    if (!raw) return null;
    const ids = String(raw)
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    return ids.length > 0 ? ids : null;
}

function parseCliArgs(argv) {
    const args = {
        all: false,
        days: null,
        usawMeetIds: null,
        iwfMeetIds: null,
        dayWindow: 14,
        dryRun: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dry-run' || arg === '-d') {
            args.dryRun = true;
        } else if (arg === '--all') {
            args.all = true;
        } else if (arg.startsWith('--days=')) {
            args.days = parseInt(arg.split('=')[1], 10);
        } else if (arg === '--days' && argv[i + 1]) {
            args.days = parseInt(argv[++i], 10);
        } else if (arg.startsWith('--day-window=')) {
            args.dayWindow = parseInt(arg.split('=')[1], 10);
        } else if (arg === '--day-window' && argv[i + 1]) {
            args.dayWindow = parseInt(argv[++i], 10);
        } else if (arg.startsWith('--usaw-meet-ids=')) {
            args.usawMeetIds = parseIdList(arg.split('=')[1]);
        } else if (arg === '--usaw-meet-ids' && argv[i + 1]) {
            args.usawMeetIds = parseIdList(argv[++i]);
        } else if (arg.startsWith('--iwf-meet-ids=')) {
            args.iwfMeetIds = parseIdList(arg.split('=')[1]);
        } else if (arg === '--iwf-meet-ids' && argv[i + 1]) {
            args.iwfMeetIds = parseIdList(argv[++i]);
        }
    }
    if (!Number.isFinite(args.dayWindow) || args.dayWindow < 0 || args.dayWindow > 30) {
        throw new Error(`Invalid --day-window value: ${args.dayWindow} (expected 0..30)`);
    }
    if (!args.all && args.days === null && !args.usawMeetIds && !args.iwfMeetIds) {
        args.days = 7;
    }
    return args;
}

const DETECT_USAW_IWF_SQL = `
WITH usaw_meet_sizes AS (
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
    SELECT
        um.meet_id::text AS source_meet_id,
        um."Meet" AS source_meet_name,
        COALESCE(
            um."Date",
            CASE
                WHEN ur.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ur.date FROM 1 FOR 10)::date
                ELSE NULL
            END
        ) AS source_meet_date,
        COALESCE(im.iwf_meet_id, im.db_meet_id::text) AS target_meet_id,
        im.meet AS target_meet_name,
        COALESCE(
            im.date_iso,
            CASE
                WHEN ir.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ir.date FROM 1 FOR 10)::date
                ELSE NULL
            END
        ) AS target_meet_date,
        ums.total_athletes AS source_total_athletes,
        ims.total_athletes AS target_total_athletes,
        aa.usaw_lifter_id,
        (
            ur.total ~ '^\\d+(\\.\\d+)?$'
            AND ir.total ~ '^\\d+(\\.\\d+)?$'
            AND ur.total::numeric > 0
            AND ur.total::numeric = ir.total::numeric
        ) AS is_exact_total_match,
        (
            ur.best_snatch ~ '^\\d+(\\.\\d+)?$'
            AND ur.best_cj ~ '^\\d+(\\.\\d+)?$'
            AND ir.best_snatch ~ '^\\d+(\\.\\d+)?$'
            AND ir.best_cj ~ '^\\d+(\\.\\d+)?$'
            AND ur.best_snatch::numeric = ir.best_snatch::numeric
            AND ur.best_cj::numeric = ir.best_cj::numeric
        ) AS is_exact_snatch_cj_match
    FROM public.athlete_aliases aa
    JOIN public.usaw_meet_results ur
        ON ur.lifter_id = aa.usaw_lifter_id
    JOIN public.usaw_meets um
        ON um.meet_id = ur.meet_id
    JOIN usaw_meet_sizes ums
        ON ums.meet_id = um.meet_id
    JOIN public.iwf_meet_results ir
        ON ir.db_lifter_id = aa.iwf_db_lifter_id
    JOIN public.iwf_meets im
        ON im.db_meet_id = ir.db_meet_id
    JOIN iwf_meet_sizes ims
        ON ims.db_meet_id = im.db_meet_id
    WHERE aa.usaw_lifter_id IS NOT NULL
      AND aa.iwf_db_lifter_id IS NOT NULL
      AND ($2::text[] IS NULL OR um.meet_id::text = ANY($2::text[]))
      AND ($3::text[] IS NULL OR COALESCE(im.iwf_meet_id, im.db_meet_id::text) = ANY($3::text[]))
      AND (
          $4::int IS NULL
          OR ur.updated_at >= NOW() - ($4::int * INTERVAL '1 day')
          OR ir.updated_at >= NOW() - ($4::int * INTERVAL '1 day')
          OR im.updated_at >= NOW() - ($4::int * INTERVAL '1 day')
      )
      AND COALESCE(
          um."Date",
          CASE
              WHEN ur.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ur.date FROM 1 FOR 10)::date
              ELSE NULL
          END
      ) IS NOT NULL
      AND COALESCE(
          im.date_iso,
          CASE
              WHEN ir.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ir.date FROM 1 FOR 10)::date
              ELSE NULL
          END
      ) IS NOT NULL
      AND ABS(
          COALESCE(
              im.date_iso,
              CASE
                  WHEN ir.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ir.date FROM 1 FOR 10)::date
                  ELSE NULL
              END
          ) - COALESCE(
              um."Date",
              CASE
                  WHEN ur.date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN substring(ur.date FROM 1 FOR 10)::date
                  ELSE NULL
              END
          )
      ) <= $1::int
)
SELECT
    oc.source_meet_id,
    oc.source_meet_name,
    oc.source_meet_date,
    oc.target_meet_id,
    oc.target_meet_name,
    oc.target_meet_date,
    (oc.target_meet_date - oc.source_meet_date)::int AS date_delta_days,
    COUNT(DISTINCT oc.usaw_lifter_id)::int AS shared_linked_athletes,
    oc.source_total_athletes,
    oc.target_total_athletes,
    COUNT(DISTINCT oc.usaw_lifter_id) FILTER (WHERE oc.is_exact_total_match)::int AS exact_total_matches,
    COUNT(DISTINCT oc.usaw_lifter_id) FILTER (WHERE oc.is_exact_snatch_cj_match)::int AS exact_snatch_cj_matches
FROM overlap_candidates oc
GROUP BY
    oc.source_meet_id,
    oc.source_meet_name,
    oc.source_meet_date,
    oc.target_meet_id,
    oc.target_meet_name,
    oc.target_meet_date,
    oc.source_total_athletes,
    oc.target_total_athletes
HAVING COUNT(DISTINCT oc.usaw_lifter_id) FILTER (WHERE oc.is_exact_snatch_cj_match) >= 1
ORDER BY
    exact_snatch_cj_matches DESC,
    exact_total_matches DESC,
    shared_linked_athletes DESC,
    oc.source_meet_date DESC;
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
    'usaw', $1, 'iwf', $2, $3, 'detected',
    $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13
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

async function runLinkUsawIwfMeets(options = {}) {
    if (!hasDirectPgConfig()) {
        console.log('[USAW-IWF-MEET-LINKER] Skipping (DATABASE_URL / DB_PASSWORD not configured in this environment).');
        return { skipped_no_pg_creds: true, scanned_pairs: 0, upserted: 0 };
    }

    const dayWindow = options.dayWindow ?? 14;
    const usawMeetIds = options.usawMeetIds ?? null;
    const iwfMeetIds = options.iwfMeetIds ?? null;
    const days = options.all ? null : (options.days ?? null);
    const dryRun = Boolean(options.dryRun);

    const pool = new Pool(getPgConfig());
    const client = await pool.connect();

    try {
        const res = await client.query(DETECT_USAW_IWF_SQL, [
            dayWindow,
            usawMeetIds,
            iwfMeetIds,
            days
        ]);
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
                usaw_meet_name: row.source_meet_name,
                usaw_meet_date: row.source_meet_date,
                iwf_meet_name: row.target_meet_name,
                iwf_meet_date: row.target_meet_date,
                day_window: dayWindow
            };

            summary.pairs.push({
                usaw_meet_id: row.source_meet_id,
                iwf_meet_id: row.target_meet_id,
                relationship_type: relationshipType,
                date_delta_days: row.date_delta_days,
                exact_snatch_cj_matches: row.exact_snatch_cj_matches,
                source_coverage_pct: sourceCoveragePct,
                target_coverage_pct: targetCoveragePct
            });

            if (dryRun) {
                console.log(
                    `[USAW-IWF-MEET-LINKER][DRY-RUN] usaw:${row.source_meet_id} <-> iwf:${row.target_meet_id} ` +
                    `(${relationshipType}, delta=${row.date_delta_days}d, exact=${row.exact_snatch_cj_matches}, ` +
                    `usaw=${sourceCoveragePct}%, iwf=${targetCoveragePct}%)`
                );
                continue;
            }

            const upsertRes = await client.query(UPSERT_LINK_SQL, [
                row.source_meet_id,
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
            `[USAW-IWF-MEET-LINKER] Complete (dry_run=${dryRun}): ${summary.scanned_pairs} pairs detected, ` +
            `${summary.upserted} upserted, ${summary.skipped_locked_or_rejected} skipped (manual/rejected).`
        );
        return summary;
    } catch (err) {
        if (err && err.code === '42P01') {
            console.warn('[USAW-IWF-MEET-LINKER] Table public.cross_federation_meet_links does not exist yet; run migration migrations/create_cross_federation_meet_links.sql first.');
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
        console.error(`[USAW-IWF-MEET-LINKER] ${err.message}`);
        process.exit(1);
    }

    runLinkUsawIwfMeets(args)
        .then(() => process.exit(0))
        .catch(err => {
            console.error('[USAW-IWF-MEET-LINKER] Fatal error:', err.message);
            process.exit(1);
        });
}

module.exports = {
    runLinkUsawIwfMeets,
    ALGORITHM_VERSION
};
