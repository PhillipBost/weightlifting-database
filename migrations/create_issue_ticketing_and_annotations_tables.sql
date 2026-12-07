-- ==============================================================================
-- Migration: Create End-User Issue Flagging, Ticketing & Public Annotations
-- Description: Authoritative PostgreSQL schema for OWLanalytics issue flagging
--              (GitHub Issue #8) and General Data Protection Regulation (GDPR)
--              privacy-request readiness (GitHub Issue #11), including sequence,
--              constraints, indexes, updated_at triggers, Discretionary Access
--              Control (DAC) grants, and Row-Level Security (RLS) policies.
-- Target: Supabase PostgreSQL (public schema)
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Sequence for Human-Readable Ticket Numbers (OWL-1001, OWL-1002, ...)
-- ------------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS public.issue_ticket_number_seq
    AS BIGINT
    START WITH 1001
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- ------------------------------------------------------------------------------
-- 2. Primary Ticket Header Table: public.issue_tickets
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.issue_tickets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_number TEXT NOT NULL UNIQUE
        DEFAULT ('OWL-' || nextval('public.issue_ticket_number_seq'::regclass)::text),
    lookup_token_hash TEXT NOT NULL UNIQUE
        CHECK (length(btrim(lookup_token_hash)) >= 32),
    ticket_type TEXT NOT NULL DEFAULT 'data_correction'
        CHECK (ticket_type IN ('data_correction', 'privacy_request')),
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'under_review', 'needs_info', 'resolved', 'verified_no_change')),
    page_data_source TEXT NOT NULL
        CHECK (page_data_source ~ '^[a-z0-9_-]{2,32}$'),
    page_entity_type TEXT NOT NULL
        CHECK (page_entity_type IN ('athlete', 'meet')),
    page_entity_id TEXT NOT NULL
        CHECK (btrim(page_entity_id) <> ''),
    page_url TEXT NOT NULL
        CHECK (btrim(page_url) <> ''),
    page_title_snapshot TEXT,
    summary_notes TEXT,
    reference_url TEXT,
    submitted_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    submitted_by_role TEXT,
    admin_internal_notes TEXT,
    public_resolution_note TEXT,
    resolved_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER SEQUENCE public.issue_ticket_number_seq
    OWNED BY public.issue_tickets.ticket_number;

COMMENT ON TABLE public.issue_tickets IS
    'Primary ticket header table for end-user data issue reports and future General Data Protection Regulation (GDPR) privacy requests';
COMMENT ON COLUMN public.issue_tickets.lookup_token_hash IS
    'Cryptographic hash (never plaintext) of the generated-once, reusable secret tracking code';
COMMENT ON COLUMN public.issue_tickets.admin_internal_notes IS
    'Strictly administrator-only internal triage notes; never exposed to reporters or public routes';

CREATE INDEX IF NOT EXISTS idx_issue_tickets_status_created_at
    ON public.issue_tickets USING btree (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_issue_tickets_submitted_by_user
    ON public.issue_tickets USING btree (submitted_by_user_id, created_at DESC)
    WHERE submitted_by_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_issue_tickets_page_entity
    ON public.issue_tickets USING btree (page_data_source, page_entity_type, page_entity_id);
CREATE INDEX IF NOT EXISTS idx_issue_tickets_type_status
    ON public.issue_tickets USING btree (ticket_type, status, created_at DESC);

DROP TRIGGER IF EXISTS trigger_update_issue_tickets_updated_at ON public.issue_tickets;
CREATE TRIGGER trigger_update_issue_tickets_updated_at
    BEFORE UPDATE ON public.issue_tickets
    FOR EACH ROW
    EXECUTE FUNCTION public.update_updated_at_column();

-- ------------------------------------------------------------------------------
-- 3. Ticket Items Table: public.issue_ticket_items
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.issue_ticket_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id UUID NOT NULL REFERENCES public.issue_tickets(id) ON DELETE CASCADE,
    target_data_source TEXT NOT NULL
        CHECK (target_data_source ~ '^[a-z0-9_-]{2,32}$'),
    target_entity_type TEXT NOT NULL
        CHECK (target_entity_type IN (
            'athlete_profile',
            'athlete_name',
            'athlete_metadata',
            'meet_metadata',
            'competition_result',
            'missing_result'
        )),
    target_entity_id TEXT
        CHECK (target_entity_id IS NULL OR btrim(target_entity_id) <> ''),
    issue_category TEXT NOT NULL
        CHECK (issue_category IN (
            'incorrect_result_data',
            'combined_same_name_athletes',
            'split_athlete_profiles',
            'name_spelling',
            'missing_results',
            'duplicate_result',
            'privacy_rectification',
            'privacy_erasure',
            'other'
        )),
    item_notes TEXT,
    target_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb
        CHECK (jsonb_typeof(target_snapshot) = 'object'),
    related_entities JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(related_entities) = 'array'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.issue_ticket_items IS
    'Child rows representing each individual flagged profile, metadata field, or cross-source competition result bundled into one ticket';
COMMENT ON COLUMN public.issue_ticket_items.target_snapshot IS
    'Immutable JavaScript Object Notation Binary (JSONB) snapshot of displayed fields at flag submission time';
COMMENT ON COLUMN public.issue_ticket_items.related_entities IS
    'JavaScript Object Notation Binary (JSONB) array of Omnisearch-selected associated profiles or meets';

CREATE INDEX IF NOT EXISTS idx_issue_ticket_items_ticket_id
    ON public.issue_ticket_items USING btree (ticket_id);
CREATE INDEX IF NOT EXISTS idx_issue_ticket_items_target_entity
    ON public.issue_ticket_items USING btree (target_data_source, target_entity_type, target_entity_id)
    WHERE target_entity_id IS NOT NULL;

-- ------------------------------------------------------------------------------
-- 4. Ticket Events Audit Timeline Table: public.issue_ticket_events
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.issue_ticket_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id UUID NOT NULL REFERENCES public.issue_tickets(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL
        CHECK (event_type IN (
            'submitted',
            'status_changed',
            'resolution_posted',
            'annotation_published',
            'annotation_removed',
            'internal_note_added'
        )),
    from_status TEXT
        CHECK (from_status IS NULL OR from_status IN ('open', 'under_review', 'needs_info', 'resolved', 'verified_no_change')),
    to_status TEXT
        CHECK (to_status IS NULL OR to_status IN ('open', 'under_review', 'needs_info', 'resolved', 'verified_no_change')),
    public_message TEXT,
    is_public BOOLEAN NOT NULL DEFAULT false,
    actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    actor_role TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_issue_ticket_events_internal_never_public
        CHECK (event_type <> 'internal_note_added' OR is_public = false)
);

COMMENT ON TABLE public.issue_ticket_events IS
    'Append-only status and audit timeline for reporter status tracking and future General Data Protection Regulation (GDPR) compliance logging';

CREATE INDEX IF NOT EXISTS idx_issue_ticket_events_ticket_created_at
    ON public.issue_ticket_events USING btree (ticket_id, created_at ASC);

-- ------------------------------------------------------------------------------
-- 5. Public Record Annotations Table: public.public_record_annotations
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.public_record_annotations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id UUID REFERENCES public.issue_tickets(id) ON DELETE SET NULL,
    data_source TEXT NOT NULL
        CHECK (data_source ~ '^[a-z0-9_-]{2,32}$'),
    entity_type TEXT NOT NULL
        CHECK (entity_type IN ('athlete', 'meet', 'competition_result')),
    entity_id TEXT NOT NULL
        CHECK (btrim(entity_id) <> ''),
    parent_data_source TEXT
        CHECK (parent_data_source IS NULL OR parent_data_source ~ '^[a-z0-9_-]{2,32}$'),
    parent_entity_type TEXT
        CHECK (parent_entity_type IS NULL OR parent_entity_type IN ('athlete', 'meet')),
    parent_entity_id TEXT
        CHECK (parent_entity_id IS NULL OR btrim(parent_entity_id) <> ''),
    annotation_type TEXT NOT NULL
        CHECK (annotation_type IN ('under_review', 'result_omitted', 'result_corrected', 'notice')),
    display_scope TEXT NOT NULL DEFAULT 'inline'
        CHECK (display_scope IN ('inline', 'page_banner')),
    public_message TEXT NOT NULL
        CHECK (btrim(public_message) <> ''),
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deactivated_at TIMESTAMPTZ,
    CONSTRAINT chk_public_record_annotations_parent_tuple CHECK (
        (parent_data_source IS NULL AND parent_entity_type IS NULL AND parent_entity_id IS NULL)
        OR
        (parent_data_source IS NOT NULL AND parent_entity_type IS NOT NULL AND parent_entity_id IS NOT NULL)
    )
);

COMMENT ON TABLE public.public_record_annotations IS
    'Administrator-controlled public notices and Under Review badges dynamically overlaid on Athlete and Meet pages without static shard rebuilds';

CREATE INDEX IF NOT EXISTS idx_public_record_annotations_active_entity
    ON public.public_record_annotations USING btree (data_source, entity_type, entity_id)
    WHERE is_active = true;
CREATE INDEX IF NOT EXISTS idx_public_record_annotations_active_parent
    ON public.public_record_annotations USING btree (parent_data_source, parent_entity_type, parent_entity_id)
    WHERE is_active = true AND parent_entity_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_public_record_annotations_ticket_id
    ON public.public_record_annotations USING btree (ticket_id)
    WHERE ticket_id IS NOT NULL;

DROP TRIGGER IF EXISTS trigger_update_public_record_annotations_updated_at ON public.public_record_annotations;
CREATE TRIGGER trigger_update_public_record_annotations_updated_at
    BEFORE UPDATE ON public.public_record_annotations
    FOR EACH ROW
    EXECUTE FUNCTION public.update_updated_at_column();

-- ------------------------------------------------------------------------------
-- 6. Discretionary Access Control (DAC) Table & Sequence Grants
-- ------------------------------------------------------------------------------
REVOKE ALL ON SEQUENCE public.issue_ticket_number_seq FROM PUBLIC, anon;
GRANT USAGE, SELECT ON SEQUENCE public.issue_ticket_number_seq TO service_role, authenticated;

REVOKE ALL ON TABLE public.issue_tickets FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.issue_ticket_items FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.issue_ticket_events FROM PUBLIC, anon;

GRANT ALL ON TABLE public.issue_tickets TO service_role, authenticated;
GRANT ALL ON TABLE public.issue_ticket_items TO service_role, authenticated;
GRANT ALL ON TABLE public.issue_ticket_events TO service_role, authenticated;

REVOKE ALL ON TABLE public.public_record_annotations FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.public_record_annotations TO anon;
GRANT ALL ON TABLE public.public_record_annotations TO service_role, authenticated;

-- ------------------------------------------------------------------------------
-- 7. Row-Level Security (RLS) Enablement & Policies
-- ------------------------------------------------------------------------------
ALTER TABLE public.issue_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.issue_ticket_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.issue_ticket_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.public_record_annotations ENABLE ROW LEVEL SECURITY;

-- public.issue_tickets
DROP POLICY IF EXISTS "Service role full access on issue_tickets" ON public.issue_tickets;
CREATE POLICY "Service role full access on issue_tickets"
    ON public.issue_tickets
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Admins can view and manage issue_tickets" ON public.issue_tickets;
CREATE POLICY "Admins can view and manage issue_tickets"
    ON public.issue_tickets
    FOR ALL
    TO authenticated
    USING (public.is_admin(auth.uid()))
    WITH CHECK (public.is_admin(auth.uid()));

-- public.issue_ticket_items
DROP POLICY IF EXISTS "Service role full access on issue_ticket_items" ON public.issue_ticket_items;
CREATE POLICY "Service role full access on issue_ticket_items"
    ON public.issue_ticket_items
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Admins can view and manage issue_ticket_items" ON public.issue_ticket_items;
CREATE POLICY "Admins can view and manage issue_ticket_items"
    ON public.issue_ticket_items
    FOR ALL
    TO authenticated
    USING (public.is_admin(auth.uid()))
    WITH CHECK (public.is_admin(auth.uid()));

-- public.issue_ticket_events
DROP POLICY IF EXISTS "Service role full access on issue_ticket_events" ON public.issue_ticket_events;
CREATE POLICY "Service role full access on issue_ticket_events"
    ON public.issue_ticket_events
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Admins can view and manage issue_ticket_events" ON public.issue_ticket_events;
CREATE POLICY "Admins can view and manage issue_ticket_events"
    ON public.issue_ticket_events
    FOR ALL
    TO authenticated
    USING (public.is_admin(auth.uid()))
    WITH CHECK (public.is_admin(auth.uid()));

-- public.public_record_annotations
DROP POLICY IF EXISTS "Service role full access on public_record_annotations" ON public.public_record_annotations;
CREATE POLICY "Service role full access on public_record_annotations"
    ON public.public_record_annotations
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Public can view active public_record_annotations" ON public.public_record_annotations;
CREATE POLICY "Public can view active public_record_annotations"
    ON public.public_record_annotations
    FOR SELECT
    TO anon, authenticated
    USING (is_active = true);

DROP POLICY IF EXISTS "Admins can view and manage public_record_annotations" ON public.public_record_annotations;
CREATE POLICY "Admins can view and manage public_record_annotations"
    ON public.public_record_annotations
    FOR ALL
    TO authenticated
    USING (public.is_admin(auth.uid()))
    WITH CHECK (public.is_admin(auth.uid()));

COMMIT;
