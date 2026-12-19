-- ============================================================================
-- MIGRATION: owlcms Host Subdivision Columns, Verified Federation Short Codes,
--            and Historical Federation/Organizer Conflation Remediation
-- Date: 2026-12-19
--
-- Status: GENERATED FOR MANUAL EXECUTION. Per project protocol this file is
--         NEVER auto-applied; the owner runs it manually after review.
--
-- Purpose:
--   1. Add dedicated host subdivision columns (host_subdivision_code and
--      host_subdivision_name) to public.owlcms_meets to decouple physical
--      subnational host geography from organizational involvement.
--   2. Backfill federation_registry.short_code strictly from verified
--      primary entries in public.federation_localizations (including
--      Fédération d'haltérophilie du Québec -> 'FHQ').
--   3. Remediate historical federation/organizer conflation on published
--      owlcms_meets where authoritative evidence exists:
--        - Meets 2 & 3: standardize to federation_id = Weightlifting Canada
--          Haltérophilie (national) and organizer_federation_id = Fédération
--          d'haltérophilie du Québec (regional_state_wso) to match all 30
--          uploader-submitted Québec meets.
--        - Meet 15: link organizer_federation_id = Alberta Weightlifting
--          Association (matching raw_payload.competition.competitionOrganizer).
--        - Meet 4: link organizer_federation_id = federation_id (Pan American
--          Weightlifting Federation, matching competitionOrganizer).
--
-- Policy:
--   * Unknown values remain NULL. No unverified acronyms or associations are
--     synthesized.
--   * Idempotent: safe to re-run.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Dedicated host subdivision columns on public.owlcms_meets
-- ============================================================================

ALTER TABLE public.owlcms_meets
    ADD COLUMN IF NOT EXISTS host_subdivision_code TEXT,
    ADD COLUMN IF NOT EXISTS host_subdivision_name TEXT;

COMMENT ON COLUMN public.owlcms_meets.host_subdivision_code IS
    'Verified host administrative subdivision code in International Organization for Standardization (ISO) 3166-2 format (e.g. CA-QC, US-OH, AU-SA). NULL when unverified. Distinct from organizational involvement.';
COMMENT ON COLUMN public.owlcms_meets.host_subdivision_name IS
    'Verified host administrative subdivision display name (e.g. Québec, Alberta, South Australia). NULL when unverified. Distinct from organizational involvement.';

CREATE INDEX IF NOT EXISTS idx_owlcms_meets_host_subdivision_code
    ON public.owlcms_meets (host_subdivision_code)
    WHERE host_subdivision_code IS NOT NULL;

-- ============================================================================
-- 2. Backfill federation_registry.short_code from verified primary localizations
-- ============================================================================

WITH primary_acronyms AS (
    SELECT DISTINCT ON (fl.federation_id)
        fl.federation_id,
        trim(fl.acronym) AS verified_acronym
    FROM public.federation_localizations fl
    WHERE fl.name_type = 'primary'
      AND fl.acronym IS NOT NULL
      AND trim(fl.acronym) <> ''
      AND length(trim(fl.acronym)) <= 15
    ORDER BY fl.federation_id,
             CASE fl.language_code WHEN 'fr' THEN 0 WHEN 'en' THEN 1 ELSE 2 END,
             fl.full_name ASC
)
UPDATE public.federation_registry f
SET short_code = pa.verified_acronym
FROM primary_acronyms pa
WHERE f.id = pa.federation_id
  AND f.short_code IS NULL
  AND f.is_verified = true;

-- ============================================================================
-- 3. Remediate historical federation / organizer conflation on owlcms_meets
-- ============================================================================

-- Meets 2 & 3 (pre-uploader Québec meets): align with consistent national
-- governing body (federation_id) + provincial organizing body (organizer_federation_id)
UPDATE public.owlcms_meets
SET federation_id = '53499928-c84f-4681-811d-d8cb7e5cbdeb',          -- Weightlifting Canada Haltérophilie
    organizer_federation_id = '6d87b83f-10ed-410d-8c87-71ba3c69525d' -- Fédération d'haltérophilie du Québec
WHERE meet_id IN (2, 3)
  AND federation_id = '6d87b83f-10ed-410d-8c87-71ba3c69525d'
  AND organizer_federation_id IS NULL;

-- Meet 15 (2025 Canadian Senior National Weightlifting Championships):
-- raw_payload.competition.competitionOrganizer = 'Alberta Weightlifting Association'
UPDATE public.owlcms_meets
SET organizer_federation_id = '2ebd9675-34a2-4632-b6e7-20d62a70ffca' -- Alberta Weightlifting Association
WHERE meet_id = 15
  AND organizer_federation_id IS NULL;

-- Meet 4 (Pan American & South American Championships):
-- raw_payload.competition.competitionOrganizer = 'Federación Panamericana de Levantamiento de Pesas'
UPDATE public.owlcms_meets
SET organizer_federation_id = federation_id
WHERE meet_id = 4
  AND federation_id IS NOT NULL
  AND organizer_federation_id IS NULL;

COMMIT;
