-- Record resolution separately; original provider attempt outcomes are immutable.
BEGIN;
CREATE TABLE execution_reconciliations (
 execution_id UUID NOT NULL,
 attempt_number INTEGER NOT NULL CHECK(attempt_number>0),
 resolution TEXT NOT NULL CHECK(resolution IN ('FOUND','PROVEN_NO_EFFECT')),
 external_id TEXT,
 external_url TEXT,
 reason_code TEXT NOT NULL CHECK(reason_code ~ '^[a-z][a-z0-9-]{0,79}$'),
 resolved_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(execution_id,attempt_number),
 CONSTRAINT execution_reconciliation_attempt_fkey FOREIGN KEY(execution_id,attempt_number)
 REFERENCES execution_attempts(execution_id,attempt_number) ON DELETE RESTRICT ON UPDATE NO ACTION,
 CHECK((resolution='FOUND' AND external_id IS NOT NULL AND length(external_id) BETWEEN 1 AND 256)
 OR (resolution='PROVEN_NO_EFFECT' AND external_id IS NULL AND external_url IS NULL))
);
CREATE FUNCTION guard_execution_reconciliation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Execution reconciliation is immutable'; END IF;
 IF NOT EXISTS(SELECT 1 FROM execution_attempts a JOIN executions e ON e.id=a.execution_id
 WHERE a.execution_id=NEW.execution_id AND a.attempt_number=NEW.attempt_number
 AND a.outcome='UNKNOWN' AND e.attempt_count=a.attempt_number AND
 ((NEW.resolution='FOUND' AND e.status='SUCCEEDED' AND e.external_id=NEW.external_id AND e.external_url IS NOT DISTINCT FROM NEW.external_url)
 OR (NEW.resolution='PROVEN_NO_EFFECT' AND e.status='RETRYABLE_FAILED'))) THEN
 RAISE EXCEPTION 'Execution reconciliation binding invalid'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER execution_reconciliation_guard BEFORE INSERT OR UPDATE OR DELETE ON execution_reconciliations
 FOR EACH ROW EXECUTE FUNCTION guard_execution_reconciliation();
COMMIT;
