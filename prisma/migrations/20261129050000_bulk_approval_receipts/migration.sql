-- Durable, ID-only internal batch results. No permission or execution grants.
BEGIN;
CREATE FUNCTION bulk_approval_result_valid(value JSONB, receipt_id UUID) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE entry JSONB; key TEXT; item_id TEXT; seen TEXT[] := ARRAY[]::TEXT[];
BEGIN
 IF jsonb_typeof(value) IS DISTINCT FROM 'object' OR NOT (value ?& ARRAY['requestId','approvedItemIds','alreadyApprovedItemIds','excluded','executionIds'])
 OR (value-'requestId'-'approvedItemIds'-'alreadyApprovedItemIds'-'excluded'-'executionIds') IS DISTINCT FROM '{}'::jsonb
 OR value->>'requestId' IS DISTINCT FROM receipt_id::text OR jsonb_typeof(value->'requestId') IS DISTINCT FROM 'string'
 OR value->'executionIds' IS DISTINCT FROM '[]'::jsonb THEN RETURN FALSE; END IF;
 FOREACH key IN ARRAY ARRAY['approvedItemIds','alreadyApprovedItemIds','excluded'] LOOP
  IF jsonb_typeof(value->key) IS DISTINCT FROM 'array' THEN RETURN FALSE; END IF;
  FOR entry IN SELECT jsonb_array_elements(value->key) LOOP
   IF key='excluded' THEN
    IF jsonb_typeof(entry) IS DISTINCT FROM 'object' OR NOT (entry ?& ARRAY['id','reason']) OR (entry-'id'-'reason') IS DISTINCT FROM '{}'::jsonb
    OR jsonb_typeof(entry->'id') IS DISTINCT FROM 'string' OR COALESCE(entry->>'reason','') NOT IN ('NOT_READY','DUPLICATE_PENDING','ALREADY_APPROVED') THEN RETURN FALSE; END IF;
    item_id:=entry->>'id';
   ELSE
    IF jsonb_typeof(entry) IS DISTINCT FROM 'string' THEN RETURN FALSE; END IF;
    item_id:=entry #>> '{}';
   END IF;
   IF item_id IS NULL OR item_id !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' OR item_id=ANY(seen) THEN RETURN FALSE; END IF;
   seen:=array_append(seen,item_id);
  END LOOP;
 END LOOP;
 RETURN TRUE;
END;
$$;
CREATE TABLE bulk_approval_receipts (
 id UUID PRIMARY KEY,
 meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 request_hash VARCHAR(64) NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 request_digest VARCHAR(64) NOT NULL CHECK(request_digest ~ '^[a-f0-9]{64}$'),
 result JSONB NOT NULL CHECK(bulk_approval_result_valid(result,id) IS TRUE),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(meeting_id,actor_id,request_hash)
);
-- The result cannot advertise approval for an unapproved or foreign item.
CREATE FUNCTION guard_bulk_approval_receipt_context() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_item UUID;
BEGIN
 FOR target_item IN SELECT value::uuid FROM jsonb_array_elements_text(NEW.result->'approvedItemIds') LOOP
  IF NOT EXISTS (SELECT 1 FROM analysis_items i JOIN approval_decisions a ON a.item_id=i.id AND a.approved_item_version=i.item_version JOIN approved_payload_snapshots s ON s.approval_decision_id=a.id WHERE i.id=target_item AND i.meeting_id=NEW.meeting_id AND i.status='APPROVED' AND a.approver_id=NEW.actor_id) THEN RAISE EXCEPTION 'Bulk receipt approval context invalid'; END IF;
 END LOOP;
 FOR target_item IN SELECT value::uuid FROM jsonb_array_elements_text(NEW.result->'alreadyApprovedItemIds') LOOP
  IF NOT EXISTS (SELECT 1 FROM analysis_items i WHERE i.id=target_item AND i.meeting_id=NEW.meeting_id AND i.status='APPROVED') THEN RAISE EXCEPTION 'Bulk receipt approval context invalid'; END IF;
 END LOOP;
 FOR target_item IN SELECT (value->>'id')::uuid FROM jsonb_array_elements(NEW.result->'excluded') LOOP
  IF NOT EXISTS (SELECT 1 FROM analysis_items i WHERE i.id=target_item AND i.meeting_id=NEW.meeting_id) THEN RAISE EXCEPTION 'Bulk receipt approval context invalid'; END IF;
 END LOOP;
 RETURN NEW;
END;
$$;
CREATE TRIGGER bulk_approval_receipt_context AFTER INSERT ON bulk_approval_receipts FOR EACH ROW EXECUTE FUNCTION guard_bulk_approval_receipt_context();
CREATE TRIGGER bulk_approval_receipt_immutable BEFORE UPDATE OR DELETE ON bulk_approval_receipts FOR EACH ROW EXECUTE FUNCTION preserve_review_approval_history();
COMMIT;
