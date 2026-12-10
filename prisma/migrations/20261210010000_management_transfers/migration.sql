-- Durable idempotency receipt and audit for meeting management transfers.
BEGIN;
CREATE TABLE meeting_management_transfers (
 id UUID PRIMARY KEY,
 meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT,
 actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 old_admin_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 new_admin_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 reason VARCHAR(1000) NOT NULL CHECK (length(trim(reason)) > 0),
 consumed_version INTEGER NOT NULL CHECK (consumed_version >= 0),
 key_hash VARCHAR(64) NOT NULL,
 payload_hash VARCHAR(64) NOT NULL,
 response JSONB NOT NULL,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CHECK (old_admin_id <> new_admin_id),
 UNIQUE(actor_id,key_hash),
 UNIQUE(meeting_id,consumed_version)
);
CREATE INDEX meeting_management_transfers_meeting_idx ON meeting_management_transfers(meeting_id);
CREATE FUNCTION preserve_management_transfer() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Management transfer audit is immutable';
END $$;
CREATE TRIGGER management_transfer_immutable BEFORE UPDATE OR DELETE ON meeting_management_transfers
 FOR EACH ROW EXECUTE FUNCTION preserve_management_transfer();
-- Keep the exact existing vocabulary and payload restrictions; add only the
-- transfer event. Extract the trusted predecessor constraint, never input data.
DO $$
DECLARE previous_expression TEXT;
BEGIN
 SELECT pg_get_expr(conbin, conrelid) INTO STRICT previous_expression
 FROM pg_constraint WHERE conrelid='outbox_events'::regclass AND conname='outbox_events_creation_check';
 ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_creation_check;
 EXECUTE 'ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_creation_check CHECK ((' ||
  previous_expression || ') OR ((aggregate_type=''Meeting'' AND type=''meeting.manager_transferred.v1''
    AND aggregate_version>=1 AND jsonb_typeof(payload->''transferId'')=''string''
    AND (payload->>''transferId'') ~ ''^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$''
    AND payload=jsonb_build_object(''meetingId'',aggregate_id::text,''transferId'',payload->>''transferId'')) IS TRUE))';
END $$;
COMMIT;
