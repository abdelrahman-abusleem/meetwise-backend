-- Harden dispatchable execution retries with active department/route/meeting
-- and approver eligibility checks, and audit actor-scoped KEEP_UNKNOWN decisions.
BEGIN;

CREATE TABLE execution_keep_unknown_audits (
  execution_id UUID NOT NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  operator_key_hash VARCHAR(64) NOT NULL CHECK (operator_key_hash ~ '^[a-f0-9]{64}$'),
  operator_command_hash VARCHAR(64) NOT NULL CHECK (operator_command_hash ~ '^[a-f0-9]{64}$'),
  reason VARCHAR(256) NOT NULL CHECK (btrim(reason) <> ''),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (execution_id, actor_id, operator_key_hash),
  CONSTRAINT execution_keep_unknown_attempt_fkey
    FOREIGN KEY (execution_id, attempt_number)
    REFERENCES execution_attempts(execution_id, attempt_number)
    ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE FUNCTION reject_keep_unknown_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Execution keep-unknown audit is immutable';
END $$;

CREATE TRIGGER execution_keep_unknown_audit_immutable
  BEFORE UPDATE OR DELETE ON execution_keep_unknown_audits
  FOR EACH ROW EXECUTE FUNCTION reject_keep_unknown_audit_mutation();

CREATE OR REPLACE VIEW dispatchable_execution_retries AS
  SELECT q.execution_id, q.attempt_number, q.expected_version, q.actor_id
  FROM execution_retry_requests q
  JOIN executions e ON e.id = q.execution_id
    AND e.status = 'RETRYABLE_FAILED'
    AND e.attempt_count = q.attempt_number
    AND e.version = q.expected_version
  JOIN analysis_items i ON i.id = e.analysis_item_id
  JOIN meetings m ON m.id = i.meeting_id
    AND m.lifecycle <> 'CANCELLED'
  JOIN external_execution_routes r ON r.id = e.route_id
    AND r.department_id = m.department_id
    AND r.enabled
  JOIN departments dept ON dept.id = r.department_id
    AND dept.status = 'ACTIVE'
  JOIN users u ON u.id = q.actor_id
    AND u.is_active
    AND NOT u.must_change_password
  WHERE u.role IN ('OWNER', 'MANAGER')
    OR EXISTS (
      SELECT 1 FROM department_memberships d
      WHERE d.department_id = m.department_id
        AND d.user_id = q.actor_id
        AND d.role = 'ADMIN'
        AND d.revoked_at IS NULL
    )
    OR (
      EXISTS (
        SELECT 1 FROM meeting_access a
        WHERE a.meeting_id = m.id
          AND a.user_id = q.actor_id
          AND a.role = 'APPROVER'
      )
      AND EXISTS (
        SELECT 1 FROM department_memberships d
        WHERE d.department_id = m.department_id
          AND d.user_id = q.actor_id
          AND d.revoked_at IS NULL
          AND d.can_approve_meetings
      )
    );

COMMIT;
