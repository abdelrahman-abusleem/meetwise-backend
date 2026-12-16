-- Actor-correlated operator audit and durable, attempt-fenced retry intents.
BEGIN;
ALTER TABLE execution_reconciliations
 ADD COLUMN operator_actor_id UUID REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 ADD COLUMN operator_key_hash VARCHAR(64),
 ADD COLUMN operator_command_hash VARCHAR(64),
 ADD CONSTRAINT execution_reconciliation_operator_context CHECK (
   (operator_actor_id IS NULL AND operator_key_hash IS NULL AND operator_command_hash IS NULL) OR
   (operator_actor_id IS NOT NULL AND operator_key_hash IS NOT NULL AND operator_command_hash IS NOT NULL
    AND operator_key_hash ~ '^[a-f0-9]{64}$' AND operator_command_hash ~ '^[a-f0-9]{64}$')
 ),
 ADD CONSTRAINT execution_reconciliation_operator_key
 UNIQUE(execution_id,operator_actor_id,operator_key_hash);

CREATE TABLE execution_retry_requests (
 execution_id UUID NOT NULL,
 attempt_number INTEGER NOT NULL CHECK(attempt_number>0),
 expected_version INTEGER NOT NULL CHECK(expected_version>=0),
 actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 request_key_hash VARCHAR(64) NOT NULL CHECK(request_key_hash ~ '^[a-f0-9]{64}$'),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(execution_id,actor_id,request_key_hash),
 CONSTRAINT execution_retry_request_attempt_fkey FOREIGN KEY(execution_id,attempt_number)
 REFERENCES execution_attempts(execution_id,attempt_number) ON DELETE RESTRICT ON UPDATE NO ACTION
);
CREATE INDEX execution_retry_request_fence_idx ON execution_retry_requests(execution_id,attempt_number,expected_version);

CREATE FUNCTION guard_execution_retry_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Execution retry request is immutable'; END IF;
 IF NOT EXISTS (
  SELECT 1 FROM executions e WHERE e.id=NEW.execution_id
   AND e.status='RETRYABLE_FAILED' AND e.attempt_count=NEW.attempt_number
   AND e.version=NEW.expected_version FOR UPDATE
 ) THEN RAISE EXCEPTION 'Execution retry request binding invalid'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER execution_retry_request_guard BEFORE INSERT OR UPDATE OR DELETE ON execution_retry_requests
 FOR EACH ROW EXECUTE FUNCTION guard_execution_retry_request();

-- Shared by dispatch discovery and the claim-time authorization fence.
CREATE VIEW dispatchable_execution_retries AS
 SELECT q.execution_id,q.attempt_number,q.expected_version,q.actor_id
 FROM execution_retry_requests q
 JOIN executions e ON e.id=q.execution_id AND e.status='RETRYABLE_FAILED'
  AND e.attempt_count=q.attempt_number AND e.version=q.expected_version
 JOIN analysis_items i ON i.id=e.analysis_item_id
 JOIN meetings m ON m.id=i.meeting_id
 JOIN users u ON u.id=q.actor_id AND u.is_active AND NOT u.must_change_password
 WHERE u.role IN ('OWNER','MANAGER')
    OR EXISTS (
      SELECT 1 FROM department_memberships d WHERE d.department_id=m.department_id
       AND d.user_id=q.actor_id AND d.role='ADMIN' AND d.revoked_at IS NULL
    )
    OR EXISTS (
      SELECT 1 FROM meeting_access a WHERE a.meeting_id=m.id AND a.user_id=q.actor_id AND a.role='APPROVER'
    );
COMMIT;
