-- Explicit audited transcript-access grants and revocations (MW-025).
-- Additive migration; never implies transcript access from admin/reviewer/approver assignment.
BEGIN;

CREATE TABLE meeting_transcript_access_audit (
  id UUID PRIMARY KEY,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  target_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  action TEXT NOT NULL CHECK (action IN ('GRANT', 'REVOKE')),
  reason TEXT NULL CHECK (reason IS NULL OR char_length(btrim(reason)) BETWEEN 1 AND 256),
  key_hash TEXT NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  payload_hash TEXT NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  response JSONB NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT meeting_transcript_access_audit_actor_key_unique UNIQUE (actor_id, key_hash)
);

CREATE INDEX meeting_transcript_access_audit_meeting_created_idx
  ON meeting_transcript_access_audit (meeting_id, created_at DESC, id DESC);

CREATE TRIGGER meeting_transcript_access_audit_immutable
  BEFORE UPDATE OR DELETE ON meeting_transcript_access_audit
  FOR EACH ROW EXECUTE FUNCTION preserve_review_approval_history();

COMMIT;
