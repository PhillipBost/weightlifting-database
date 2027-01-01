BEGIN;

ALTER TABLE public.owlcms_review_audit
    DROP CONSTRAINT owlcms_review_audit_action_check;

ALTER TABLE public.owlcms_review_audit
    ADD CONSTRAINT owlcms_review_audit_action_check
    CHECK (action IN (
        'submitted',
        'approved',
        'approved_separate',
        'rejected',
        'rolled_back',
        'storage_repaired'
    ));

COMMIT;
