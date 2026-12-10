BEGIN;
ALTER TABLE meeting_assignment_audit DROP CONSTRAINT meeting_assignment_audit_action_check;
ALTER TABLE meeting_assignment_audit ADD CONSTRAINT meeting_assignment_audit_action_check
 CHECK(action IN ('meeting.assignment.granted.v1','meeting.assignment.revoked.v1'));
CREATE TABLE meeting_assignment_revocations (
 actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 key_hash VARCHAR(64) NOT NULL CHECK(key_hash ~ '^[a-f0-9]{64}$'),
 payload_hash VARCHAR(64) NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT,
 target_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 role TEXT NOT NULL CHECK(role IN ('REVIEWER','APPROVER')),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(actor_id,key_hash)
);
CREATE INDEX meeting_assignment_revocations_meeting_idx ON meeting_assignment_revocations(meeting_id);
CREATE FUNCTION preserve_assignment_revocation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Assignment revocation receipt is immutable';
END $$;
CREATE TRIGGER assignment_revocation_immutable BEFORE UPDATE OR DELETE ON meeting_assignment_revocations
 FOR EACH ROW EXECUTE FUNCTION preserve_assignment_revocation();
COMMIT;
