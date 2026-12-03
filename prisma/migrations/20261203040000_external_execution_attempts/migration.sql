-- Extend dispatch aggregate allowlist; persist every fenced provider attempt.
BEGIN;
ALTER TABLE outbox_events DROP CONSTRAINT outbox_dispatch_aggregate_check;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_dispatch_aggregate_check
 CHECK(aggregate_type IN ('Meeting','AnalysisRun','Execution'));
CREATE TABLE execution_attempts (
 id UUID PRIMARY KEY,
 execution_id UUID NOT NULL REFERENCES executions(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 attempt_number INTEGER NOT NULL CHECK(attempt_number>0),
 lease_token UUID NOT NULL UNIQUE,
 leased_until TIMESTAMPTZ(3) NOT NULL,
 started_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 outcome TEXT NOT NULL DEFAULT 'DISPATCHING' CHECK(outcome IN ('DISPATCHING','SUCCEEDED','RETRYABLE_FAILED','PERMANENT_FAILED','UNKNOWN')),
 settled_at TIMESTAMPTZ(3),
 reason_code TEXT CHECK(reason_code IS NULL OR reason_code ~ '^[a-z][a-z0-9-]{0,79}$'),
 CONSTRAINT execution_attempt_number_key UNIQUE(execution_id,attempt_number),
 CONSTRAINT execution_attempt_fence_key UNIQUE(execution_id,id,attempt_number,lease_token),
 CONSTRAINT execution_attempt_settlement_check CHECK((outcome='DISPATCHING' AND settled_at IS NULL AND reason_code IS NULL)
  OR (outcome<>'DISPATCHING' AND settled_at IS NOT NULL))
);
ALTER TABLE executions ADD CONSTRAINT execution_active_attempt_fkey
 FOREIGN KEY(id,active_attempt_id,attempt_count,lease_token)
 REFERENCES execution_attempts(execution_id,id,attempt_number,lease_token)
 ON DELETE RESTRICT ON UPDATE NO ACTION;
CREATE FUNCTION preserve_execution_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Execution attempt is immutable'; END IF;
 IF OLD.outcome<>'DISPATCHING' OR NEW.outcome='DISPATCHING'
  OR NEW.id IS DISTINCT FROM OLD.id OR NEW.execution_id IS DISTINCT FROM OLD.execution_id
  OR NEW.attempt_number IS DISTINCT FROM OLD.attempt_number OR NEW.lease_token IS DISTINCT FROM OLD.lease_token
  OR NEW.leased_until IS DISTINCT FROM OLD.leased_until OR NEW.started_at IS DISTINCT FROM OLD.started_at
 THEN RAISE EXCEPTION 'Execution attempt is immutable'; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER execution_attempt_immutable BEFORE UPDATE OR DELETE ON execution_attempts
 FOR EACH ROW EXECUTE FUNCTION preserve_execution_attempt();
CREATE FUNCTION guard_execution_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
 IF NEW.version<>OLD.version+1 OR NOT (
  (OLD.status IN ('PENDING','RETRYABLE_FAILED') AND NEW.status='DISPATCHING' AND NEW.attempt_count=OLD.attempt_count+1)
  OR (OLD.status='DISPATCHING' AND NEW.status IN ('SUCCEEDED','RETRYABLE_FAILED','PERMANENT_FAILED','UNKNOWN') AND NEW.attempt_count=OLD.attempt_count)
  OR (OLD.status='UNKNOWN' AND NEW.status IN ('SUCCEEDED','RETRYABLE_FAILED') AND NEW.attempt_count=OLD.attempt_count)
  OR (OLD.status IN ('PENDING','RETRYABLE_FAILED') AND NEW.status='CANCELLED' AND NEW.attempt_count=OLD.attempt_count)
 ) THEN RAISE EXCEPTION 'Invalid execution transition'; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER execution_transition_guard BEFORE UPDATE ON executions
 FOR EACH ROW EXECUTE FUNCTION guard_execution_transition();
CREATE FUNCTION require_execution_attempt_commit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target UUID;
BEGIN
 IF TG_TABLE_NAME='executions' THEN target:=NEW.id;
 ELSE target:=NEW.execution_id; END IF;
 IF EXISTS (
  SELECT 1 FROM executions e WHERE e.id=target AND (
   (SELECT count(*) FROM execution_attempts a WHERE a.execution_id=e.id)<>e.attempt_count
   OR (e.status='DISPATCHING' AND NOT EXISTS (
    SELECT 1 FROM execution_attempts a WHERE a.id=e.active_attempt_id AND a.execution_id=e.id
     AND a.outcome='DISPATCHING' AND a.leased_until=e.leased_until))
   OR (e.status<>'DISPATCHING' AND EXISTS (
    SELECT 1 FROM execution_attempts a WHERE a.execution_id=e.id AND a.outcome='DISPATCHING'))
  )
 ) THEN RAISE EXCEPTION 'Execution and attempt ledger must commit together'; END IF;
 RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER execution_attempt_commit AFTER INSERT OR UPDATE ON execution_attempts
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_execution_attempt_commit();
CREATE CONSTRAINT TRIGGER execution_ledger_commit AFTER INSERT OR UPDATE ON executions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_execution_attempt_commit();
COMMIT;
