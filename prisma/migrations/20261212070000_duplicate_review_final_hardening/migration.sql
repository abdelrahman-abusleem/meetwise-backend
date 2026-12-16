-- Final MW-021 DB constraint parity & actor-scoped approval idempotency.
-- Additive migration; preserves all existing committed migrations and constraints.
BEGIN;

-- P1-1: Enforce actor-scoped Idempotency-Key uniqueness across items on approval_decisions.
ALTER TABLE approval_decisions
  ADD CONSTRAINT approval_decisions_approver_request_hash_unique
  UNIQUE (approver_id, request_hash);

-- P2-5: Strengthen duplicate_decisions CHECK constraints.
ALTER TABLE duplicate_decisions
  ADD CONSTRAINT duplicate_decisions_non_link_source_check
  CHECK (choice = 'LINK_EXISTING' OR source = 'INTERNAL');

ALTER TABLE duplicate_decisions
  ADD CONSTRAINT duplicate_decisions_internal_no_url_check
  CHECK (source <> 'INTERNAL' OR external_url IS NULL);

-- P2-5: Verify external_references only link to a matching LINK_EXISTING duplicate_decisions row.
CREATE OR REPLACE FUNCTION verify_external_reference_duplicate_decision()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM duplicate_decisions d
    WHERE d.id = NEW.duplicate_decision_id
      AND d.item_id = NEW.analysis_item_id
      AND d.item_version = NEW.approved_revision
      AND d.choice = 'LINK_EXISTING'
      AND d.source = NEW.source
      AND d.candidate_ref = NEW.external_ref
  ) THEN
    RAISE EXCEPTION 'external_references must bind to a matching LINK_EXISTING duplicate_decisions row';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER external_references_duplicate_decision_check
  BEFORE INSERT ON external_references
  FOR EACH ROW
  EXECUTE FUNCTION verify_external_reference_duplicate_decision();

COMMIT;
