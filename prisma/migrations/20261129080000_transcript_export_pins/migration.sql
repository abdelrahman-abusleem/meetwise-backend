-- Additive immutable source pin; no implicit revision selection or new grant.
BEGIN;
CREATE TABLE transcript_export_pins (
 export_id UUID PRIMARY KEY,
 meeting_id UUID NOT NULL,
 requester_id UUID NOT NULL,
 transcript_id UUID NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),
 snapshot_hash VARCHAR(64) NOT NULL CHECK(snapshot_hash ~ '^[a-f0-9]{64}$'),
 UNIQUE(export_id,meeting_id,requester_id),
 FOREIGN KEY(export_id,meeting_id,requester_id) REFERENCES export_requests(id,meeting_id,requester_id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 FOREIGN KEY(transcript_id,meeting_id,revision,snapshot_hash) REFERENCES transcripts(id,meeting_id,revision,snapshot_hash) ON DELETE RESTRICT ON UPDATE NO ACTION
);
CREATE FUNCTION guard_transcript_export_pin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Transcript export pin is immutable'; END IF;
 PERFORM 1 FROM export_requests WHERE id=NEW.export_id AND kind='TRANSCRIPT' AND status='QUEUED' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Transcript export request unavailable'; END IF;
 PERFORM 1 FROM transcripts WHERE id=NEW.transcript_id AND state='COMPLETE' AND NOT is_partial FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Transcript export revision unavailable'; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER transcript_export_pin_guard BEFORE INSERT OR UPDATE OR DELETE ON transcript_export_pins FOR EACH ROW EXECUTE FUNCTION guard_transcript_export_pin();
COMMIT;
