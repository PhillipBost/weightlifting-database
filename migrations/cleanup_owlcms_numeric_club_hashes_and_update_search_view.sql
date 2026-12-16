-- ==============================================================================
-- Migration: Clean Unresolved Numeric OWLCMS V1 team.id Hashes in club_name
--            and Harden public.v_owlcms_search_index_athletes
-- Description:
--   Owner-run migration.
--   1. Resolves any signed/unsigned numeric team.id hashes (e.g. '-773509932')
--      in public.owlcms_lifters.club_name against public.owlcms_meet_teams or
--      public.owlcms_meets.raw_payload->'teams', or clears them to NULL if
--      unresolvable.
--   2. Updates public.v_owlcms_search_index_athletes to reject signed/unsigned
--      numeric hashes ('^-?[0-9]+$') on raw_payload->>'club',
--      raw_payload->>'team', and owlcms_lifters.club_name.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Resolve or Clear Numeric team.id Hashes in public.owlcms_lifters.club_name
-- ------------------------------------------------------------------------------
WITH numeric_club_lifters AS (
    SELECT lifter_id, BTRIM(club_name) AS raw_code
    FROM public.owlcms_lifters
    WHERE club_name IS NOT NULL
      AND BTRIM(club_name) ~ '^-?[0-9]+$'
),
resolved_from_teams AS (
    SELECT DISTINCT ON (ncl.lifter_id)
        ncl.lifter_id,
        COALESCE(
            (
                SELECT NULLIF(BTRIM(mt.team_name), '')
                FROM public.owlcms_meet_teams mt
                WHERE mt.meet_id = r.meet_id
                  AND mt.team_code = ncl.raw_code
                  AND mt.team_kind <> 'delegation'
                  AND BTRIM(mt.team_name) !~ '^-?[0-9]+$'
                LIMIT 1
            ),
            (
                SELECT NULLIF(BTRIM(t->>'name'), '')
                FROM jsonb_array_elements(COALESCE(m.raw_payload->'teams', '[]'::jsonb)) AS t
                WHERE (t->>'id') = ncl.raw_code
                  AND NULLIF(BTRIM(t->>'name'), '') IS NOT NULL
                  AND BTRIM(t->>'name') !~ '^-?[0-9]+$'
                LIMIT 1
            )
        ) AS resolved_name
    FROM numeric_club_lifters ncl
    JOIN public.owlcms_meet_results r ON r.lifter_id = ncl.lifter_id
    JOIN public.owlcms_meets m ON m.meet_id = r.meet_id
    ORDER BY ncl.lifter_id, m.start_date DESC NULLS LAST, r.result_id DESC
)
UPDATE public.owlcms_lifters l
SET club_name = rft.resolved_name,
    updated_at = NOW()
FROM numeric_club_lifters ncl
LEFT JOIN resolved_from_teams rft ON rft.lifter_id = ncl.lifter_id
WHERE l.lifter_id = ncl.lifter_id
  AND l.club_name IS DISTINCT FROM rft.resolved_name;

-- ------------------------------------------------------------------------------
-- 2. Harden public.v_owlcms_search_index_athletes Against Signed Numeric Hashes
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
            CASE
                WHEN NULLIF(BTRIM(r.raw_payload->>'club'), '') IS NOT NULL
                     AND BTRIM(r.raw_payload->>'club') !~ '^-?[0-9]+$'
                THEN BTRIM(r.raw_payload->>'club')
                ELSE NULL
            END,
            (
                SELECT NULLIF(BTRIM(mt.team_name), '')
                FROM public.owlcms_meet_teams mt
                WHERE mt.meet_id = r.meet_id
                  AND mt.team_code = (r.raw_payload->>'team')
                  AND mt.team_kind <> 'delegation'
                  AND BTRIM(mt.team_name) !~ '^-?[0-9]+$'
                LIMIT 1
            ),
            CASE
                WHEN NULLIF(BTRIM(r.raw_payload->>'team'), '') IS NOT NULL
                     AND BTRIM(r.raw_payload->>'team') !~ '^-?[0-9]+$'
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
        CASE
            WHEN NULLIF(BTRIM(l.club_name), '') IS NOT NULL
                 AND BTRIM(l.club_name) !~ '^-?[0-9]+$'
            THEN BTRIM(l.club_name)
            ELSE NULL
        END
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
            WHEN NULLIF(BTRIM(l.club_name), '') IS NOT NULL
                 AND BTRIM(l.club_name) !~ '^-?[0-9]+$'
            THEN ARRAY[BTRIM(l.club_name)]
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
