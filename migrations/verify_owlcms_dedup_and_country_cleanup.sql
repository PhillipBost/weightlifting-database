-- ============================================================================
-- Verification Queries: OWLCMS Membership Deduplication & Country Cleanup
-- Date: 2026-12-14
-- Run AFTER executing:
--   1. migrations/add_owlcms_membership_federation_and_country_cleanup.sql
--   2. migrations/consolidate_duplicate_owlcms_lifters_by_federation_membership.sql
-- ============================================================================

-- 1. Verify Matt Darsigny is consolidated (2 rows: 1 FHQ #5175 with 5 results, 1 Nationals without membership)
SELECT
    l.lifter_id,
    l.athlete_name,
    l.exact_birth_date,
    l.country_code,
    l.membership_number,
    f.canonical_name AS membership_federation,
    COUNT(r.result_id) AS result_count
FROM public.owlcms_lifters l
LEFT JOIN public.federation_registry f ON f.id = l.membership_federation_id
LEFT JOIN public.owlcms_meet_results r ON r.lifter_id = l.lifter_id
WHERE l.athlete_name ILIKE '%matt%darsigny%'
GROUP BY l.lifter_id, l.athlete_name, l.exact_birth_date, l.country_code, l.membership_number, f.canonical_name
ORDER BY l.lifter_id;

-- 2. Verify zero polluted country_code values remain ('QC', 'QCM', 'AUS,%')
SELECT 'owlcms_lifters' AS table_name, country_code, COUNT(*)
FROM public.owlcms_lifters
WHERE country_code IN ('QC', 'QCM') OR country_code LIKE 'AUS,%'
GROUP BY country_code
UNION ALL
SELECT 'owlcms_meet_results' AS table_name, country_code, COUNT(*)
FROM public.owlcms_meet_results
WHERE country_code IN ('QC', 'QCM') OR country_code LIKE 'AUS,%'
GROUP BY country_code;

-- 3. Verify total owlcms_meet_results is preserved (no results lost) and total owlcms_lifters dropped
SELECT
    (SELECT COUNT(*) FROM public.owlcms_lifters) AS total_owlcms_lifters,
    (SELECT COUNT(*) FROM public.owlcms_meet_results) AS total_owlcms_meet_results;

-- 4. Verify distinct people sharing a membership number were NOT falsely merged
--    (e.g. FHQ #241028 Lucile Lefebvre & Zee Alhassan, FHQ #10205 Coralie Leclerc & Andre Boutin)
SELECT lifter_id, athlete_name, gender, birth_year, membership_number
FROM public.owlcms_lifters
WHERE membership_number IN ('241028', '10205')
ORDER BY membership_number, lifter_id;
