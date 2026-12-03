-- Bounded reanalysis admission ledger; no automatic expiry or permission grant.
BEGIN;
ALTER TABLE analysis_runs ADD CONSTRAINT analysis_runs_meeting_key UNIQUE(id,meeting_id);
CREATE TABLE analysis_reanalysis_requests (
 meeting_id UUID NOT NULL,
 actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 request_hash VARCHAR(64) NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 request_digest VARCHAR(64) NOT NULL CHECK(request_digest ~ '^[a-f0-9]{64}$'),
 source_run_id UUID NOT NULL,
 source_state TEXT NOT NULL CHECK(source_state IN ('VALIDATED','NEEDS_REVIEW','FAILED')),
 source_version INTEGER NOT NULL CHECK(source_version >= 0),
 new_run_id UUID NOT NULL,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(meeting_id,actor_id,request_hash),
 UNIQUE(new_run_id,meeting_id),
 CHECK(source_run_id <> new_run_id),
 CONSTRAINT analysis_reanalysis_source_fkey FOREIGN KEY(source_run_id,meeting_id) REFERENCES analysis_runs(id,meeting_id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 CONSTRAINT analysis_reanalysis_result_fkey FOREIGN KEY(new_run_id,meeting_id) REFERENCES analysis_runs(id,meeting_id) ON DELETE RESTRICT ON UPDATE NO ACTION
);
CREATE FUNCTION preserve_analysis_reanalysis_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Analysis reanalysis request is immutable'; END;
$$;
CREATE TRIGGER analysis_reanalysis_request_immutable BEFORE UPDATE OR DELETE ON analysis_reanalysis_requests FOR EACH ROW EXECUTE FUNCTION preserve_analysis_reanalysis_request();
COMMIT;
