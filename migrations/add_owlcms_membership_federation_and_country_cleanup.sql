-- ============================================================================
-- Migration: Add membership_federation_id to owlcms_lifters & Clean country_code
-- Date: 2026-12-14
-- Purpose:
--   Part A:
--     1. Add membership_federation_id UUID referencing public.federation_registry(id)
--        so athlete membership numbers are scoped to their issuing governing body
--        (e.g., Federation d'halterophilie du Quebec vs. Weightlifting Canada).
--     2. Create partial index on (membership_federation_id, membership_number).
--     3. Backfill membership_federation_id for existing lifters with a non-null
--        membership_number using the issuing-federation rule from owlcms_meets.
--   Part B:
--     4. Normalize comma-separated Australian state federationCodes ('AUS,<STATE>')
--        to canonical International Olympic Committee (IOC) code 'AUS' in both
--        public.owlcms_lifters and public.owlcms_meet_results.
--     5. Clear non-IOC provincial/record codes ('QC', 'QCM') in
--        public.owlcms_lifters.country_code.
-- ============================================================================

BEGIN;

-- 1. Add membership_federation_id column
ALTER TABLE public.owlcms_lifters
    ADD COLUMN IF NOT EXISTS membership_federation_id UUID
    REFERENCES public.federation_registry(id) ON DELETE SET NULL;

-- 2. Partial index for fast federation-scoped membership lookups during ingestion
CREATE INDEX IF NOT EXISTS idx_owlcms_lifters_fed_membership
    ON public.owlcms_lifters (membership_federation_id, membership_number)
    WHERE membership_federation_id IS NOT NULL
      AND membership_number IS NOT NULL;

-- 3. Backfill membership_federation_id from linked owlcms_meets
--    Issuing-federation rule:
--      - If organizer_federation_id has level = 'regional_state_wso' (provincial/state),
--        that regional body issues the membership number.
--      - Otherwise, if federation_id has level IN ('national', 'regional_state_wso'),
--        use federation_id.
WITH lifter_issuing_fed AS (
    SELECT DISTINCT ON (r.lifter_id)
        r.lifter_id,
        CASE
            WHEN org_f.level = 'regional_state_wso' THEN m.organizer_federation_id
            WHEN fed_f.level IN ('national', 'regional_state_wso') THEN m.federation_id
            ELSE NULL
        END AS issuing_federation_id
    FROM public.owlcms_meet_results r
    JOIN public.owlcms_meets m
      ON m.meet_id = r.meet_id
    LEFT JOIN public.federation_registry org_f
      ON org_f.id = m.organizer_federation_id
    LEFT JOIN public.federation_registry fed_f
      ON fed_f.id = m.federation_id
    ORDER BY r.lifter_id, r.result_id ASC
)
UPDATE public.owlcms_lifters l
SET membership_federation_id = lif.issuing_federation_id,
    updated_at = NOW()
FROM lifter_issuing_fed lif
WHERE l.lifter_id = lif.lifter_id
  AND l.membership_number IS NOT NULL
  AND BTRIM(l.membership_number) <> ''
  AND l.membership_federation_id IS NULL
  AND lif.issuing_federation_id IS NOT NULL;

-- 4. Clean comma-separated Australian state codes ('AUS,QLD', 'AUS,NSW', etc.) -> 'AUS'
UPDATE public.owlcms_lifters
SET country_code = 'AUS',
    updated_at = NOW()
WHERE country_code LIKE 'AUS,%';

UPDATE public.owlcms_meet_results
SET country_code = 'AUS',
    updated_at = NOW()
WHERE country_code LIKE 'AUS,%';

-- 5. Clear non-IOC Quebec provincial/record codes ('QC', 'QCM')
UPDATE public.owlcms_lifters
SET country_code = NULL,
    updated_at = NOW()
WHERE country_code IN ('QC', 'QCM');

COMMIT;
