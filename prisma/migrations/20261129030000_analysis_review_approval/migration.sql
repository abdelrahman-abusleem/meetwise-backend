-- Additive history for review and internal approval. No authorization grants.
BEGIN;
CREATE TABLE review_revisions (
 id UUID PRIMARY KEY,
 item_id UUID NOT NULL REFERENCES analysis_items(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 version INTEGER NOT NULL CHECK(version > 0),
 editor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 snapshot_ref UUID NOT NULL,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(item_id,version),
 UNIQUE(item_id,version,editor_id)
);
CREATE TABLE approval_decisions (
 id UUID PRIMARY KEY,
 item_id UUID NOT NULL REFERENCES analysis_items(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 approved_item_version INTEGER NOT NULL CHECK(approved_item_version >= 0),
 reviewer_id UUID REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 approver_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 decision TEXT NOT NULL CHECK(decision='APPROVED'),
 duplicate_decision TEXT NOT NULL CHECK(duplicate_decision='KEEP_INTERNAL'),
 request_hash VARCHAR(64) NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 request_digest VARCHAR(64) NOT NULL CHECK(request_digest ~ '^[a-f0-9]{64}$'),
 recorded_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(item_id,approved_item_version),
 UNIQUE(item_id,approver_id,request_hash),
 UNIQUE(id,item_id,approved_item_version),
 CHECK((approved_item_version=0 AND reviewer_id IS NULL) OR (approved_item_version>0 AND reviewer_id IS NOT NULL)),
 CONSTRAINT approval_decisions_review_fkey FOREIGN KEY(item_id,approved_item_version,reviewer_id) REFERENCES review_revisions(item_id,version,editor_id) ON DELETE RESTRICT ON UPDATE NO ACTION
);
CREATE TABLE approved_payload_snapshots (
 id UUID PRIMARY KEY,
 approval_decision_id UUID NOT NULL UNIQUE,
 item_id UUID NOT NULL,
 approved_revision INTEGER NOT NULL CHECK(approved_revision >= 0),
 body_encrypted_ref UUID NOT NULL,
 fingerprint VARCHAR(64) NOT NULL CHECK(fingerprint ~ '^[a-f0-9]{64}$'),
 immutable_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(approval_decision_id,item_id,approved_revision),
 CONSTRAINT approved_payload_decision_fkey FOREIGN KEY(approval_decision_id,item_id,approved_revision) REFERENCES approval_decisions(id,item_id,approved_item_version) ON DELETE RESTRICT ON UPDATE NO ACTION
);
CREATE FUNCTION preserve_review_approval_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Review approval history is immutable'; END;
$$;
CREATE TRIGGER review_revision_immutable BEFORE UPDATE OR DELETE ON review_revisions FOR EACH ROW EXECUTE FUNCTION preserve_review_approval_history();
CREATE TRIGGER approval_decision_immutable BEFORE UPDATE OR DELETE ON approval_decisions FOR EACH ROW EXECUTE FUNCTION preserve_review_approval_history();
CREATE TRIGGER approved_payload_immutable BEFORE UPDATE OR DELETE ON approved_payload_snapshots FOR EACH ROW EXECUTE FUNCTION preserve_review_approval_history();
CREATE FUNCTION preserve_approved_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='APPROVED' AND NEW IS DISTINCT FROM OLD THEN
  RAISE EXCEPTION 'Approved item is immutable';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER approved_item_immutable BEFORE UPDATE ON analysis_items FOR EACH ROW EXECUTE FUNCTION preserve_approved_item();
-- The state and both immutable history records must commit together.
CREATE FUNCTION require_committed_approval() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 target_id UUID;
 target_version INTEGER;
BEGIN
 IF TG_TABLE_NAME='analysis_items' THEN
  IF NEW.status<>'APPROVED' THEN RETURN NEW; END IF;
  target_id := NEW.id;
  target_version := NEW.item_version;
 ELSE
  target_id := NEW.item_id;
  target_version := NEW.approved_item_version;
 END IF;
 IF NOT EXISTS (
  SELECT 1 FROM analysis_items i
  JOIN approval_decisions a ON a.item_id=i.id AND a.approved_item_version=i.item_version
  JOIN approved_payload_snapshots s ON s.approval_decision_id=a.id AND s.item_id=i.id AND s.approved_revision=i.item_version
  WHERE i.id=target_id AND i.item_version=target_version AND i.status='APPROVED'
 ) THEN RAISE EXCEPTION 'Approval state and snapshot must commit together'; END IF;
 RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER analysis_item_approval_commit AFTER INSERT OR UPDATE ON analysis_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_committed_approval();
CREATE CONSTRAINT TRIGGER approval_decision_commit AFTER INSERT ON approval_decisions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_committed_approval();
COMMIT;
