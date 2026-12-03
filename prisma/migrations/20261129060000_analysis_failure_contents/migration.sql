-- Additive protected failure storage. No default key or retention policy.
BEGIN;
CREATE TABLE analysis_failure_contents (
 id UUID PRIMARY KEY,
 run_id UUID NOT NULL REFERENCES analysis_runs(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 attempt_id UUID NOT NULL,
 expected_version INTEGER NOT NULL CHECK(expected_version>=0 AND expected_version<2147483647),
 encrypted_reason JSONB NOT NULL,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT analysis_failure_contents_identity_key UNIQUE(run_id,attempt_id,expected_version),
 CONSTRAINT analysis_failure_contents_envelope CHECK(
  jsonb_typeof(encrypted_reason)='object'
  AND encrypted_reason ?& ARRAY['version','keyVersion','nonce','tag','ciphertext','wrapNonce','wrapTag','wrappedKey']
  AND encrypted_reason - ARRAY['version','keyVersion','nonce','tag','ciphertext','wrapNonce','wrapTag','wrappedKey']='{}'::jsonb
  AND encrypted_reason->'version'='1'::jsonb
  AND jsonb_typeof(encrypted_reason->'keyVersion')='string'
  AND jsonb_typeof(encrypted_reason->'nonce')='string'
  AND jsonb_typeof(encrypted_reason->'tag')='string'
  AND jsonb_typeof(encrypted_reason->'ciphertext')='string'
  AND jsonb_typeof(encrypted_reason->'wrapNonce')='string'
  AND jsonb_typeof(encrypted_reason->'wrapTag')='string'
  AND jsonb_typeof(encrypted_reason->'wrappedKey')='string')
);
CREATE FUNCTION preserve_analysis_failure_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Analysis failure content is immutable'; END;
$$;
CREATE TRIGGER analysis_failure_content_immutable BEFORE UPDATE ON analysis_failure_contents FOR EACH ROW EXECUTE FUNCTION preserve_analysis_failure_content();
COMMIT;
