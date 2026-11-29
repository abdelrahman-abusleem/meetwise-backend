-- Protected rejection history; no content grants or reopen workflow.
BEGIN;
CREATE TABLE review_rejections (
 id UUID PRIMARY KEY,
 item_id UUID NOT NULL UNIQUE REFERENCES analysis_items(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 item_version INTEGER NOT NULL CHECK(item_version >= 0),
 actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 reason_ref UUID NOT NULL,
 recorded_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TRIGGER review_rejection_immutable BEFORE UPDATE OR DELETE ON review_rejections FOR EACH ROW EXECUTE FUNCTION preserve_review_approval_history();
CREATE FUNCTION require_committed_rejection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_id UUID; target_version INTEGER;
BEGIN
 IF TG_TABLE_NAME='analysis_items' THEN
  IF NEW.status<>'REJECTED' THEN RETURN NEW; END IF;
  target_id := NEW.id; target_version := NEW.item_version;
 ELSE
  target_id := NEW.item_id; target_version := NEW.item_version;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM analysis_items i JOIN review_rejections r ON r.item_id=i.id AND r.item_version=i.item_version WHERE i.id=target_id AND i.item_version=target_version AND i.status='REJECTED') THEN
  RAISE EXCEPTION 'Rejection state and reason must commit together';
 END IF;
 RETURN NEW;
END;
$$;
CREATE FUNCTION preserve_rejected_item() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='REJECTED' AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Rejected item is immutable'; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER rejected_item_immutable BEFORE UPDATE ON analysis_items FOR EACH ROW EXECUTE FUNCTION preserve_rejected_item();
CREATE CONSTRAINT TRIGGER item_rejection_commit AFTER INSERT OR UPDATE ON analysis_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_committed_rejection();
CREATE CONSTRAINT TRIGGER review_rejection_commit AFTER INSERT ON review_rejections DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_committed_rejection();
COMMIT;
