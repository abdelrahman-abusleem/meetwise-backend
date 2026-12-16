-- MW-021 hardening:
-- 1. Enforce composite cross-table FKs binding item_id + meeting_id and
--    approval_decision_id + item_id + item_version.
-- 2. Enforce INTERNAL candidate_ref = candidate_item_id::text.
-- 3. Store external_url on duplicate_decisions and forbid candidate_ref / external_url
--    when choice <> 'LINK_EXISTING'.
-- 4. Add deferred constraint trigger guaranteeing atomic LINK_EXISTING commit integrity
--    (matching duplicate_decisions + external_references, zero outbound executions).
BEGIN;

ALTER TABLE analysis_items
  ADD CONSTRAINT analysis_items_id_meeting_id_key UNIQUE (id, meeting_id);

ALTER TABLE duplicate_decisions
  ADD COLUMN external_url VARCHAR(2048),
  ADD CONSTRAINT duplicate_decisions_context_key UNIQUE (id, item_id, item_version),
  ADD CONSTRAINT duplicate_decision_non_link_clear_check CHECK (
    choice = 'LINK_EXISTING' OR (candidate_ref IS NULL AND external_url IS NULL)
  );

ALTER TABLE analysis_item_title_fingerprints
  ADD CONSTRAINT analysis_item_title_fingerprints_item_meeting_key UNIQUE (item_id, meeting_id),
  DROP CONSTRAINT analysis_item_title_fingerprints_item_id_fkey,
  ADD CONSTRAINT analysis_item_title_fingerprints_item_meeting_fkey
    FOREIGN KEY (item_id, meeting_id)
    REFERENCES analysis_items(id, meeting_id) ON DELETE RESTRICT;

ALTER TABLE duplicate_candidates
  DROP CONSTRAINT duplicate_candidates_candidate_item_id_fkey,
  ADD CONSTRAINT duplicate_candidates_candidate_item_meeting_fkey
    FOREIGN KEY (candidate_item_id, candidate_meeting_id)
    REFERENCES analysis_items(id, meeting_id) ON DELETE RESTRICT,
  ADD CONSTRAINT duplicate_candidate_internal_ref_match_check CHECK (
    source <> 'INTERNAL' OR candidate_ref = candidate_item_id::text
  );

ALTER TABLE duplicate_decisions
  DROP CONSTRAINT duplicate_decisions_approval_decision_id_fkey,
  ADD CONSTRAINT duplicate_decisions_approval_context_fkey
    FOREIGN KEY (approval_decision_id, item_id, item_version)
    REFERENCES approval_decisions(id, item_id, approved_item_version) ON DELETE RESTRICT;

ALTER TABLE external_references
  DROP CONSTRAINT external_references_duplicate_decision_id_fkey,
  ADD CONSTRAINT external_references_decision_context_fkey
    FOREIGN KEY (duplicate_decision_id, analysis_item_id, approved_revision)
    REFERENCES duplicate_decisions(id, item_id, item_version) ON DELETE RESTRICT;

CREATE FUNCTION verify_link_existing_approval_commit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.duplicate_decision = 'LINK_EXISTING' THEN
    IF NOT EXISTS (
      SELECT 1 FROM duplicate_decisions d
      WHERE d.item_id = NEW.item_id
        AND d.item_version = NEW.approved_item_version
        AND d.choice = 'LINK_EXISTING'
    ) THEN
      RAISE EXCEPTION 'LINK_EXISTING approval requires a matching duplicate_decisions record';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM external_references r
      WHERE r.analysis_item_id = NEW.item_id
        AND r.approved_revision = NEW.approved_item_version
    ) THEN
      RAISE EXCEPTION 'LINK_EXISTING approval requires an external_references record';
    END IF;
    IF EXISTS (
      SELECT 1 FROM executions e
      WHERE e.analysis_item_id = NEW.item_id
        AND e.approved_revision = NEW.approved_item_version
    ) THEN
      RAISE EXCEPTION 'LINK_EXISTING approval must never create outbound executions';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER approval_decisions_link_existing_commit
  AFTER INSERT ON approval_decisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.duplicate_decision = 'LINK_EXISTING')
  EXECUTE FUNCTION verify_link_existing_approval_commit();

COMMIT;
