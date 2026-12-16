-- ==============================================================================
-- Migration: Synchronize Latest Chronological Club & Country on
--            public.owlcms_lifters and Add public.v_owlcms_search_index_athletes
-- Description:
--   Owner-run migration.
--   1. Backfills public.owlcms_lifters.club_name from each athlete's
--      chronologically most recent competition appearance (resolving both
--      raw_payload->>'club' and owlcms_meet_teams non-delegation team_name
--      ordered by owlcms_meets.start_date DESC NULLS LAST, r.result_id DESC),
--      correcting stale pre-consolidation club names (e.g. 'Géants' -> 'Les Géants').
--   2. Backfills public.owlcms_lifters.country_code (where NULL, e.g. after
--      clearing non-IOC provincial 'QC'/'QCM' codes) from the athlete's latest
--      valid result country_code or issuing domestic federation's
--      federation_registry.country_code (e.g. FHQ -> 'CAN').
--   3. Creates read-only SECURITY INVOKER view public.v_owlcms_search_index_athletes
--      pre-resolving membership_federation_code (via federation_registry.short_code
--      with active federation_localizations.acronym fallback so provincial bodies
--      like FHQ resolve to 'FHQ'), chronological recent_club, ordered all_clubs,
--      and country_code for the Omnisearch index builder.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Backfill public.owlcms_lifters.club_name From Chronologically Latest Meet
-- ------------------------------------------------------------------------------
WITH per_result_clubs AS (
    SELECT
        r.lifter_id,
        m.start_date,
        r.result_id,
        COALESCE(
            NULLIF(BTRIM(r.raw_payload->>'club'), ''),
            (
                SELECT NULLIF(BTRIM(mt.team_name), '')
                FROM public.owlcms_meet_teams mt
                WHERE mt.meet_id = r.meet_id
                  AND mt.team_code = (r.raw_payload->>'team')
                  AND mt.team_kind <> 'delegation'
                LIMIT 1
            ),
            CASE
                WHEN NULLIF(BTRIM(r.raw_payload->>'team'), '') IS NOT NULL
                     AND BTRIM(r.raw_payload->>'team') !~ '^[0-9]+$'
                     AND BTRIM(r.raw_payload->>'team') !~ '^[A-Z]{3}$'
                THEN BTRIM(r.raw_payload->>'team')
                ELSE NULL
            END
        ) AS resolved_club
    FROM public.owlcms_meet_results r
    JOIN public.owlcms_meets m ON m.meet_id = r.meet_id
),
latest_lifter_club AS (
    SELECT DISTINCT ON (prc.lifter_id)
        prc.lifter_id,
        prc.resolved_club
    FROM per_result_clubs prc
    WHERE prc.resolved_club IS NOT NULL
    ORDER BY prc.lifter_id, prc.start_date DESC NULLS LAST, prc.result_id DESC
)
UPDATE public.owlcms_lifters l
SET club_name = llc.resolved_club,
    updated_at = NOW()
FROM latest_lifter_club llc
WHERE l.lifter_id = llc.lifter_id
  AND l.club_name IS DISTINCT FROM llc.resolved_club;

-- ------------------------------------------------------------------------------
-- 2. Backfill Missing public.owlcms_lifters.country_code From Results / Issuing Federation
-- ------------------------------------------------------------------------------
WITH resolved_lifter_country AS (
    SELECT
        l.lifter_id,
        COALESCE(
            (
                SELECT NULLIF(BTRIM(r.country_code), '')
                FROM public.owlcms_meet_results r
                JOIN public.owlcms_meets m ON m.meet_id = r.meet_id
                WHERE r.lifter_id = l.lifter_id
                  AND r.country_code IS NOT NULL
                  AND BTRIM(r.country_code) ~ '^[A-Z]{3}$'
                ORDER BY m.start_date DESC NULLS LAST, r.result_id DESC
                LIMIT 1
            ),
            (
                SELECT NULLIF(BTRIM(mf.country_code), '')
                FROM public.federation_registry mf
                WHERE mf.id = l.membership_federation_id
                  AND mf.country_code IS NOT NULL
                  AND BTRIM(mf.country_code) ~ '^[A-Z]{3}$'
                LIMIT 1
            ),
            (
                SELECT COALESCE(
                    CASE WHEN org_f.level IN ('national', 'regional_state_wso') THEN NULLIF(BTRIM(org_f.country_code), '') END,
                    CASE WHEN fed_f.level IN ('national', 'regional_state_wso') THEN NULLIF(BTRIM(fed_f.country_code), '') END
                )
                FROM public.owlcms_meet_results r
                JOIN public.owlcms_meets m ON m.meet_id = r.meet_id
                LEFT JOIN public.federation_registry org_f ON org_f.id = m.organizer_federation_id
                LEFT JOIN public.federation_registry fed_f ON fed_f.id = m.federation_id
                WHERE r.lifter_id = l.lifter_id
                  AND (
                      (org_f.level IN ('national', 'regional_state_wso') AND org_f.country_code ~ '^[A-Z]{3}$')
                      OR (fed_f.level IN ('national', 'regional_state_wso') AND fed_f.country_code ~ '^[A-Z]{3}$')
                  )
                ORDER BY m.start_date DESC NULLS LAST, r.result_id DESC
                LIMIT 1
            )
        ) AS inferred_country_code
    FROM public.owlcms_lifters l
    WHERE l.country_code IS NULL OR BTRIM(l.country_code) = ''
)
UPDATE public.owlcms_lifters l
SET country_code = rlc.inferred_country_code,
    updated_at = NOW()
FROM resolved_lifter_country rlc
WHERE l.lifter_id = rlc.lifter_id
  AND rlc.inferred_country_code IS NOT NULL
  AND l.country_code IS DISTINCT FROM rlc.inferred_country_code;

-- ------------------------------------------------------------------------------
-- 3. Read-Only Helper View for Omnisearch Index Builder:
--    public.v_owlcms_search_index_athletes
-- ------------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_owlcms_search_index_athletes
WITH (security_invoker = true)
AS
WITH resolved_fed AS (
    SELECT
        l.lifter_id,
        COALESCE(
            l.membership_federation_id,
            CASE
                WHEN l.membership_number IS NOT NULL AND BTRIM(l.membership_number) <> '' THEN (
                    SELECT
                        CASE
                            WHEN org_f.level = 'regional_state_wso' THEN m_fb.organizer_federation_id
                            WHEN fed_f.level IN ('national', 'regional_state_wso') THEN m_fb.federation_id
                            ELSE NULL
                        END
                    FROM public.owlcms_meet_results r_fb
                    JOIN public.owlcms_meets m_fb ON m_fb.meet_id = r_fb.meet_id
                    LEFT JOIN public.federation_registry org_f ON org_f.id = m_fb.organizer_federation_id
                    LEFT JOIN public.federation_registry fed_f ON fed_f.id = m_fb.federation_id
                    WHERE r_fb.lifter_id = l.lifter_id
                    ORDER BY m_fb.start_date DESC NULLS LAST, r_fb.result_id DESC
                    LIMIT 1
                )
                ELSE NULL
            END
        ) AS effective_federation_id
    FROM public.owlcms_lifters l
),
result_clubs AS (
    SELECT
        r.lifter_id,
        m.start_date,
        r.result_id,
        r.country_code AS result_country_code,
        COALESCE(
            NULLIF(BTRIM(r.raw_payload->>'club'), ''),
            (
                SELECT NULLIF(BTRIM(mt.team_name), '')
                FROM public.owlcms_meet_teams mt
                WHERE mt.meet_id = r.meet_id
                  AND mt.team_code = (r.raw_payload->>'team')
                  AND mt.team_kind <> 'delegation'
                LIMIT 1
            ),
            CASE
                WHEN NULLIF(BTRIM(r.raw_payload->>'team'), '') IS NOT NULL
                     AND BTRIM(r.raw_payload->>'team') !~ '^[0-9]+$'
                     AND BTRIM(r.raw_payload->>'team') !~ '^[A-Z]{3}$'
                THEN BTRIM(r.raw_payload->>'team')
                ELSE NULL
            END
        ) AS club_name
    FROM public.owlcms_meet_results r
    JOIN public.owlcms_meets m ON m.meet_id = r.meet_id
)
SELECT
    l.lifter_id,
    l.athlete_name,
    l.first_name,
    l.last_name,
    l.gender,
    l.birth_year,
    NULLIF(BTRIM(l.membership_number), '') AS membership_number,
    rf.effective_federation_id AS membership_federation_id,
    CASE
        WHEN NULLIF(BTRIM(l.membership_number), '') IS NOT NULL AND f.id IS NOT NULL THEN
            COALESCE(
                NULLIF(BTRIM(f.short_code), ''),
                (
                    SELECT NULLIF(BTRIM(fl.acronym), '')
                    FROM public.federation_localizations fl
                    WHERE fl.federation_id = f.id
                      AND fl.acronym IS NOT NULL
                      AND BTRIM(fl.acronym) <> ''
                      AND fl.valid_until IS NULL
                    ORDER BY (fl.full_name = f.canonical_name) DESC, fl.valid_from DESC NULLS LAST
                    LIMIT 1
                )
            )
        ELSE NULL
    END AS membership_federation_code,
    CASE
        WHEN NULLIF(BTRIM(l.membership_number), '') IS NOT NULL THEN f.canonical_name
        ELSE NULL
    END AS membership_federation_name,
    COALESCE(
        NULLIF(BTRIM(l.country_code), ''),
        (
            SELECT NULLIF(BTRIM(rc.result_country_code), '')
            FROM result_clubs rc
            WHERE rc.lifter_id = l.lifter_id
              AND rc.result_country_code IS NOT NULL
              AND BTRIM(rc.result_country_code) ~ '^[A-Z]{3}$'
            ORDER BY rc.start_date DESC NULLS LAST, rc.result_id DESC
            LIMIT 1
        ),
        NULLIF(BTRIM(f.country_code), '')
    ) AS country_code,
    COALESCE(
        (
            SELECT rc.club_name
            FROM result_clubs rc
            WHERE rc.lifter_id = l.lifter_id
              AND rc.club_name IS NOT NULL
            ORDER BY rc.start_date DESC NULLS LAST, rc.result_id DESC
            LIMIT 1
        ),
        NULLIF(BTRIM(l.club_name), '')
    ) AS recent_club,
    COALESCE(
        (
            SELECT ARRAY_AGG(ordered_clubs.club_name ORDER BY ordered_clubs.max_date DESC NULLS LAST, ordered_clubs.max_result_id DESC)
            FROM (
                SELECT
                    rc.club_name,
                    MAX(rc.start_date) AS max_date,
                    MAX(rc.result_id) AS max_result_id
                FROM result_clubs rc
                WHERE rc.lifter_id = l.lifter_id
                  AND rc.club_name IS NOT NULL
                GROUP BY rc.club_name
            ) ordered_clubs
        ),
        CASE
            WHEN NULLIF(BTRIM(l.club_name), '') IS NOT NULL THEN ARRAY[BTRIM(l.club_name)]
            ELSE ARRAY[]::TEXT[]
        END
    ) AS all_clubs,
    (
        SELECT MAX(rc.start_date)
        FROM result_clubs rc
        WHERE rc.lifter_id = l.lifter_id
    ) AS latest_meet_date,
    (
        SELECT COUNT(*)::INTEGER
        FROM result_clubs rc
        WHERE rc.lifter_id = l.lifter_id
    ) AS meet_count
FROM public.owlcms_lifters l
LEFT JOIN resolved_fed rf ON rf.lifter_id = l.lifter_id
LEFT JOIN public.federation_registry f ON f.id = rf.effective_federation_id;

GRANT SELECT ON public.v_owlcms_search_index_athletes TO anon, authenticated, service_role;

COMMIT;
