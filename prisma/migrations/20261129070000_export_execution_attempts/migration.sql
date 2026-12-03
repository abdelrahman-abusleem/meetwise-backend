-- Additive export execution fencing; no automatic retry or retention policy.
BEGIN;
CREATE TABLE export_execution_attempts (
 export_id UUID PRIMARY KEY REFERENCES export_requests(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 attempt_id UUID NOT NULL UNIQUE,
 source_fingerprint VARCHAR(64) NOT NULL CHECK(source_fingerprint ~ '^[a-f0-9]{64}$'),
 leased_until TIMESTAMPTZ(3) NOT NULL,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CHECK(leased_until>created_at)
);
CREATE FUNCTION preserve_export_execution_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Export execution attempt is immutable'; END;
$$;
CREATE TRIGGER export_execution_attempt_immutable BEFORE UPDATE OR DELETE ON export_execution_attempts FOR EACH ROW EXECUTE FUNCTION preserve_export_execution_attempt();
COMMIT;
