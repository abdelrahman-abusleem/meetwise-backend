-- Additive migration for durable actor-scoped initial analysis trigger idempotency receipts (MW-015 / Review #7 P1-1).
CREATE TABLE "analysis_run_trigger_receipts" (
  "actor_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  "request_hash" CHAR(64) NOT NULL CHECK ("request_hash" ~ '^[0-9a-f]{64}$'),
  "request_digest" CHAR(64) NOT NULL CHECK ("request_digest" ~ '^[0-9a-f]{64}$'),
  "meeting_id" UUID NOT NULL REFERENCES "meetings"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  "run_id" UUID NOT NULL,
  "analysis_language" TEXT NOT NULL CHECK ("analysis_language" IN ('ar', 'en')),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("actor_id", "request_hash"),
  CONSTRAINT "analysis_run_trigger_receipts_run_fkey"
    FOREIGN KEY ("run_id", "meeting_id")
    REFERENCES "analysis_runs"("id", "meeting_id")
    ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE INDEX "analysis_run_trigger_receipts_meeting_idx"
  ON "analysis_run_trigger_receipts"("meeting_id", "created_at" DESC);

CREATE OR REPLACE FUNCTION forbid_analysis_trigger_receipt_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'analysis_run_trigger_receipts are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER analysis_run_trigger_receipts_immutable
  BEFORE UPDATE OR DELETE ON "analysis_run_trigger_receipts"
  FOR EACH ROW EXECUTE FUNCTION forbid_analysis_trigger_receipt_mutation();
