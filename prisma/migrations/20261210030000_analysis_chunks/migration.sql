BEGIN;
CREATE INDEX analysis_items_meeting_page_idx ON analysis_items(meeting_id,created_at,id);
ALTER TABLE analysis_run_audit DROP CONSTRAINT analysis_run_audit_command_check;
ALTER TABLE analysis_run_audit ADD CONSTRAINT analysis_run_audit_command_check
 CHECK(command IN ('CLAIM_RUN','RECORD_REPAIR','SETTLE_VALIDATED','SETTLE_NEEDS_REVIEW','SETTLE_FAILED','REANALYZE','YIELD_CHUNK','RECOVER_CHUNK'));
CREATE TABLE analysis_chunk_plans (
 run_id UUID PRIMARY KEY REFERENCES analysis_runs(id) ON DELETE RESTRICT,
 settings_hash VARCHAR(64) NOT NULL CHECK(settings_hash ~ '^[a-f0-9]{64}$'),
 plan JSONB,
 planning_failures INTEGER NOT NULL DEFAULT 0 CHECK(planning_failures BETWEEN 0 AND 3),
 max_input_tokens BIGINT NOT NULL CHECK(max_input_tokens>0),
 max_output_tokens BIGINT NOT NULL CHECK(max_output_tokens>0),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CHECK(plan IS NULL OR jsonb_typeof(plan)='array')
);
CREATE TABLE analysis_chunks (
 run_id UUID NOT NULL REFERENCES analysis_chunk_plans(run_id) ON DELETE RESTRICT,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0 AND ordinal<1000),
 state TEXT NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','CALLING','COMPLETE','PARTIAL')),
 calls INTEGER NOT NULL DEFAULT 0 CHECK(calls>=0 AND calls<=4),
 count_failures INTEGER NOT NULL DEFAULT 0 CHECK(count_failures BETWEEN 0 AND 3),
 input_reserved BIGINT NOT NULL DEFAULT 0 CHECK(input_reserved>=0),
 output_reserved BIGINT NOT NULL DEFAULT 0 CHECK(output_reserved>=0),
 result_attempt_id UUID,
 result_version INTEGER CHECK(result_version>=0),
 content_ref UUID,
 encrypted_result JSONB,
 PRIMARY KEY(run_id,ordinal),
 CHECK(((encrypted_result IS NULL AND result_attempt_id IS NULL AND result_version IS NULL AND content_ref IS NULL)
  OR (jsonb_typeof(encrypted_result)='object' AND result_attempt_id IS NOT NULL AND result_version IS NOT NULL AND content_ref IS NOT NULL)) IS TRUE)
);
CREATE FUNCTION preserve_chunk_plan() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Analysis chunk plan cannot be deleted'; END IF;
 IF NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.settings_hash IS DISTINCT FROM OLD.settings_hash
  OR NEW.max_input_tokens IS DISTINCT FROM OLD.max_input_tokens OR NEW.max_output_tokens IS DISTINCT FROM OLD.max_output_tokens
  OR NEW.created_at IS DISTINCT FROM OLD.created_at OR (OLD.plan IS NOT NULL AND NEW.plan IS DISTINCT FROM OLD.plan)
 THEN RAISE EXCEPTION 'Analysis chunk plan is immutable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER analysis_chunk_plan_immutable BEFORE UPDATE OR DELETE ON analysis_chunk_plans
 FOR EACH ROW EXECUTE FUNCTION preserve_chunk_plan();
CREATE TABLE analysis_chunk_review_batches (
 parent_run_id UUID NOT NULL REFERENCES analysis_runs(id) ON DELETE RESTRICT,
 ordinal INTEGER NOT NULL CHECK(ordinal>0),
 child_run_id UUID NOT NULL UNIQUE REFERENCES analysis_runs(id) ON DELETE RESTRICT,
 content_hash VARCHAR(64) NOT NULL CHECK(content_hash ~ '^[a-f0-9]{64}$'),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(parent_run_id,ordinal)
);
CREATE FUNCTION preserve_chunk_review_batch() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Analysis review batch lineage is immutable'; END $$;
CREATE TRIGGER analysis_chunk_review_batch_immutable BEFORE UPDATE OR DELETE ON analysis_chunk_review_batches
 FOR EACH ROW EXECUTE FUNCTION preserve_chunk_review_batch();
COMMIT;
