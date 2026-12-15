-- ============================================================================
-- Migration: Consolidate Duplicate owlcms_lifters by Federation + Membership
-- Date: 2026-12-14
-- Prerequisite:
--   Run migrations/add_owlcms_membership_federation_and_country_cleanup.sql first.
--
-- Safety Guarantees:
--   1. Groups lifters strictly by (membership_federation_id, membership_number,
--      gender, birth_year).
--   2. Requires diacritic/punctuation-normalized name token overlap >= 0.5
--      against the canonical lifter in each group, preventing false merges when
--      two distinct athletes share a recycled or mistyped membership number
--      (e.g., FHQ #241028 Lucile Lefebvre vs. Zee Alhassan).
--   3. Skips any merge candidate that would violate uq_owlcms_result_entry
--      (meet_id, lifter_id, category).
--   4. Non-destructively preserves non-Jan-1 exact_birth_date and valid IOC
--      country_code on the canonical lifter before deleting duplicate rows.
--   5. Re-points and deduplicates public.athlete_aliases (honoring
--      ON DELETE RESTRICT and check_alias_type = 2) before deleting duplicates.
-- ============================================================================

BEGIN;

-- 1. Build normalized-name candidate clusters and pick one canonical lifter_id
--    per safe cluster (preferring real exact_birth_date not ending in '-01-01',
--    then lowest lifter_id).
CREATE TEMP TABLE _owlcms_merge_map (
    dup_lifter_id       BIGINT PRIMARY KEY,
    canonical_lifter_id BIGINT NOT NULL
) ON COMMIT DROP;

WITH normalized_lifters AS (
    SELECT
        l.lifter_id,
        l.membership_federation_id,
        BTRIM(l.membership_number) AS membership_number,
        l.gender,
        l.birth_year,
        l.exact_birth_date,
        l.country_code,
        BTRIM(
            REGEXP_REPLACE(
                LOWER(
                    TRANSLATE(
                        COALESCE(l.athlete_name, ''),
                        'ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿ',
                        'aaaaaaaceeeeiiiidnoooooouuuuybsaaaaaaaceeeeiiiidnoooooouuuuyby'
                    )
                ),
                '[^a-z0-9]+',
                ' ',
                'g'
            )
        ) AS norm_name
    FROM public.owlcms_lifters l
    WHERE l.membership_federation_id IS NOT NULL
      AND l.membership_number IS NOT NULL
      AND BTRIM(l.membership_number) <> ''
      AND l.gender IS NOT NULL
      AND l.birth_year IS NOT NULL
),
ranked_clusters AS (
    SELECT
        nl.*,
        FIRST_VALUE(nl.lifter_id) OVER (
            PARTITION BY nl.membership_federation_id, nl.membership_number, nl.gender, nl.birth_year
            ORDER BY
                (nl.exact_birth_date IS NOT NULL AND TO_CHAR(nl.exact_birth_date, 'MM-DD') <> '01-01') DESC,
                nl.lifter_id ASC
        ) AS canonical_lifter_id,
        FIRST_VALUE(nl.norm_name) OVER (
            PARTITION BY nl.membership_federation_id, nl.membership_number, nl.gender, nl.birth_year
            ORDER BY
                (nl.exact_birth_date IS NOT NULL AND TO_CHAR(nl.exact_birth_date, 'MM-DD') <> '01-01') DESC,
                nl.lifter_id ASC
        ) AS canonical_norm_name,
        COUNT(*) OVER (
            PARTITION BY nl.membership_federation_id, nl.membership_number, nl.gender, nl.birth_year
        ) AS cluster_size
    FROM normalized_lifters nl
),
name_scored AS (
    SELECT
        rc.lifter_id,
        rc.canonical_lifter_id,
        rc.norm_name,
        rc.canonical_norm_name,
        CASE
            WHEN rc.norm_name = rc.canonical_norm_name THEN 1.0
            ELSE (
                SELECT
                    COUNT(*)::NUMERIC / GREATEST(
                        (SELECT COUNT(DISTINCT t1) FROM UNNEST(STRING_TO_ARRAY(rc.norm_name, ' ')) t1 WHERE t1 <> ''),
                        (SELECT COUNT(DISTINCT t2) FROM UNNEST(STRING_TO_ARRAY(rc.canonical_norm_name, ' ')) t2 WHERE t2 <> ''),
                        1
                    )
                FROM (
                    SELECT DISTINCT t1 FROM UNNEST(STRING_TO_ARRAY(rc.norm_name, ' ')) t1 WHERE t1 <> ''
                    INTERSECT
                    SELECT DISTINCT t2 FROM UNNEST(STRING_TO_ARRAY(rc.canonical_norm_name, ' ')) t2 WHERE t2 <> ''
                ) shared_tokens
            )
        END AS token_overlap
    FROM ranked_clusters rc
    WHERE rc.cluster_size > 1
      AND rc.lifter_id <> rc.canonical_lifter_id
),
collision_free AS (
    SELECT ns.lifter_id AS dup_lifter_id, ns.canonical_lifter_id
    FROM name_scored ns
    WHERE ns.token_overlap >= 0.5
      AND NOT EXISTS (
          SELECT 1
          FROM public.owlcms_meet_results r_dup
          JOIN public.owlcms_meet_results r_can
            ON r_can.meet_id = r_dup.meet_id
           AND r_can.category = r_dup.category
           AND r_can.lifter_id = ns.canonical_lifter_id
          WHERE r_dup.lifter_id = ns.lifter_id
      )
)
INSERT INTO _owlcms_merge_map (dup_lifter_id, canonical_lifter_id)
SELECT dup_lifter_id, canonical_lifter_id
FROM collision_free;

-- 2. Non-destructively enrich canonical lifters with real exact_birth_date or
--    valid country_code from merged duplicates if canonical is missing them.
WITH best_dup_meta AS (
    SELECT
        m.canonical_lifter_id,
        (
            ARRAY_AGG(l.exact_birth_date ORDER BY l.lifter_id ASC)
            FILTER (WHERE l.exact_birth_date IS NOT NULL AND TO_CHAR(l.exact_birth_date, 'MM-DD') <> '01-01')
        )[1] AS best_dob,
        (
            ARRAY_AGG(l.country_code ORDER BY l.lifter_id ASC)
            FILTER (WHERE l.country_code IS NOT NULL AND BTRIM(l.country_code) <> '')
        )[1] AS best_country
    FROM _owlcms_merge_map m
    JOIN public.owlcms_lifters l ON l.lifter_id = m.dup_lifter_id
    GROUP BY m.canonical_lifter_id
)
UPDATE public.owlcms_lifters c
SET exact_birth_date = CASE
        WHEN (c.exact_birth_date IS NULL OR TO_CHAR(c.exact_birth_date, 'MM-DD') = '01-01')
             AND b.best_dob IS NOT NULL
        THEN b.best_dob
        ELSE c.exact_birth_date
    END,
    country_code = COALESCE(c.country_code, b.best_country),
    updated_at = NOW()
FROM best_dup_meta b
WHERE c.lifter_id = b.canonical_lifter_id
  AND (
      ((c.exact_birth_date IS NULL OR TO_CHAR(c.exact_birth_date, 'MM-DD') = '01-01') AND b.best_dob IS NOT NULL)
      OR (c.country_code IS NULL AND b.best_country IS NOT NULL)
  );

-- 3. Re-point owlcms_meet_results to canonical_lifter_id
UPDATE public.owlcms_meet_results r
SET lifter_id = m.canonical_lifter_id,
    updated_at = NOW()
FROM _owlcms_merge_map m
WHERE r.lifter_id = m.dup_lifter_id;

-- 4. Safely consolidate public.athlete_aliases before deleting duplicate lifters
--    (owlcms_lifter_id and owlcms_lifter_id_2 have ON DELETE RESTRICT).

-- 4a. Remove intra-OWLCMS alias rows that would become self-loops after merge
DELETE FROM public.athlete_aliases a
WHERE a.owlcms_lifter_id IS NOT NULL
  AND a.owlcms_lifter_id_2 IS NOT NULL
  AND COALESCE((SELECT m1.canonical_lifter_id FROM _owlcms_merge_map m1 WHERE m1.dup_lifter_id = a.owlcms_lifter_id), a.owlcms_lifter_id)
    = COALESCE((SELECT m2.canonical_lifter_id FROM _owlcms_merge_map m2 WHERE m2.dup_lifter_id = a.owlcms_lifter_id_2), a.owlcms_lifter_id_2);

-- 4b. Deduplicate pairwise edges that would collide after re-pointing to canonical_lifter_id
--     Keep the highest-priority row (manual_override DESC, match_confidence DESC, created_at ASC)
WITH remapped_aliases AS (
    SELECT
        a.id,
        a.usaw_lifter_id,
        a.iwf_db_lifter_id,
        a.iwf_db_lifter_id_2,
        CASE
            WHEN a.owlcms_lifter_id IS NOT NULL AND a.owlcms_lifter_id_2 IS NOT NULL THEN
                LEAST(
                    COALESCE(m1.canonical_lifter_id, a.owlcms_lifter_id),
                    COALESCE(m2.canonical_lifter_id, a.owlcms_lifter_id_2)
                )
            ELSE COALESCE(m1.canonical_lifter_id, a.owlcms_lifter_id)
        END AS new_owlcms_1,
        CASE
            WHEN a.owlcms_lifter_id IS NOT NULL AND a.owlcms_lifter_id_2 IS NOT NULL THEN
                GREATEST(
                    COALESCE(m1.canonical_lifter_id, a.owlcms_lifter_id),
                    COALESCE(m2.canonical_lifter_id, a.owlcms_lifter_id_2)
                )
            ELSE NULL
        END AS new_owlcms_2,
        a.manual_override,
        a.match_confidence,
        a.created_at
    FROM public.athlete_aliases a
    LEFT JOIN _owlcms_merge_map m1 ON m1.dup_lifter_id = a.owlcms_lifter_id
    LEFT JOIN _owlcms_merge_map m2 ON m2.dup_lifter_id = a.owlcms_lifter_id_2
    WHERE a.owlcms_lifter_id IS NOT NULL OR a.owlcms_lifter_id_2 IS NOT NULL
),
ranked_aliases AS (
    SELECT
        id,
        ROW_NUMBER() OVER (
            PARTITION BY usaw_lifter_id, iwf_db_lifter_id, iwf_db_lifter_id_2, new_owlcms_1, new_owlcms_2
            ORDER BY COALESCE(manual_override, FALSE) DESC, COALESCE(match_confidence, 0) DESC, created_at ASC, id ASC
        ) AS rn
    FROM remapped_aliases
)
DELETE FROM public.athlete_aliases a
USING ranked_aliases ra
WHERE a.id = ra.id
  AND ra.rn > 1;

-- 4c. Re-point remaining athlete_aliases rows to canonical_lifter_id
UPDATE public.athlete_aliases a
SET owlcms_lifter_id = CASE
        WHEN a.owlcms_lifter_id IS NOT NULL AND a.owlcms_lifter_id_2 IS NOT NULL THEN
            LEAST(
                COALESCE(sub.c1, a.owlcms_lifter_id),
                COALESCE(sub.c2, a.owlcms_lifter_id_2)
            )
        ELSE COALESCE(sub.c1, a.owlcms_lifter_id)
    END,
    owlcms_lifter_id_2 = CASE
        WHEN a.owlcms_lifter_id IS NOT NULL AND a.owlcms_lifter_id_2 IS NOT NULL THEN
            GREATEST(
                COALESCE(sub.c1, a.owlcms_lifter_id),
                COALESCE(sub.c2, a.owlcms_lifter_id_2)
            )
        ELSE a.owlcms_lifter_id_2
    END,
    updated_at = NOW()
FROM (
    SELECT
        a2.id,
        m1.canonical_lifter_id AS c1,
        m2.canonical_lifter_id AS c2
    FROM public.athlete_aliases a2
    LEFT JOIN _owlcms_merge_map m1 ON m1.dup_lifter_id = a2.owlcms_lifter_id
    LEFT JOIN _owlcms_merge_map m2 ON m2.dup_lifter_id = a2.owlcms_lifter_id_2
    WHERE m1.canonical_lifter_id IS NOT NULL OR m2.canonical_lifter_id IS NOT NULL
) sub
WHERE a.id = sub.id;

-- 5. Delete merged duplicate owlcms_lifters rows
--    (AFTER DELETE trigger automatically cleans up public.athlete_linking_evaluations)
DELETE FROM public.owlcms_lifters l
USING _owlcms_merge_map m
WHERE l.lifter_id = m.dup_lifter_id;

COMMIT;
