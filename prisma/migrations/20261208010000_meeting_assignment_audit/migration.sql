-- Additive upgrade: audit trail for MW-044 meeting reviewer/approver grants.
-- No existing data is deleted or rewritten.
BEGIN;
CREATE TABLE meeting_assignment_audit (
 id UUID PRIMARY KEY, meeting_id UUID NOT NULL, actor_id UUID NOT NULL, target_user_id UUID NOT NULL,
 role TEXT NOT NULL, action TEXT NOT NULL DEFAULT 'meeting.assignment.granted.v1',
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT meeting_assignment_audit_role_check CHECK(role IN ('APPROVER','REVIEWER')),
 CONSTRAINT meeting_assignment_audit_action_check CHECK(action='meeting.assignment.granted.v1'),
 CONSTRAINT meeting_assignment_audit_meeting_id_fkey FOREIGN KEY(meeting_id) REFERENCES meetings(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 CONSTRAINT meeting_assignment_audit_actor_id_fkey FOREIGN KEY(actor_id) REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 CONSTRAINT meeting_assignment_audit_target_user_id_fkey FOREIGN KEY(target_user_id) REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX meeting_assignment_audit_meeting_id_idx ON meeting_assignment_audit(meeting_id);
CREATE INDEX meeting_assignment_audit_target_user_id_idx ON meeting_assignment_audit(target_user_id);
COMMIT;
