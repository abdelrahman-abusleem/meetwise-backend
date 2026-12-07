-- Additive protected analysis output storage. No default key or retention policy.
BEGIN;
CREATE TABLE analysis_output_contents (
 id UUID PRIMARY KEY,
 run_id UUID NOT NULL REFERENCES analysis_runs(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 attempt_id UUID NOT NULL,
 expected_version INTEGER NOT NULL CHECK(expected_version>=0 AND expected_version<2147483647),
 encrypted_content JSONB NOT NULL,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 purpose TEXT NOT NULL CHECK(purpose IN ('TITLE','BODY','QUOTE')),

 CONSTRAINT analysis_output_contents_envelope CHECK(
  jsonb_typeof(encrypted_content)='object'
  AND encrypted_content ?& ARRAY['version','keyVersion','nonce','tag','ciphertext','wrapNonce','wrapTag','wrappedKey']
  AND encrypted_content - ARRAY['version','keyVersion','nonce','tag','ciphertext','wrapNonce','wrapTag','wrappedKey']='{}'::jsonb
  AND encrypted_content->'version'='1'::jsonb
  AND jsonb_typeof(encrypted_content->'keyVersion')='string'
  AND jsonb_typeof(encrypted_content->'nonce')='string'
  AND jsonb_typeof(encrypted_content->'tag')='string'
  AND jsonb_typeof(encrypted_content->'ciphertext')='string'
  AND jsonb_typeof(encrypted_content->'wrapNonce')='string'
  AND jsonb_typeof(encrypted_content->'wrapTag')='string'
  AND jsonb_typeof(encrypted_content->'wrappedKey')='string')
);
CREATE INDEX analysis_output_contents_attempt_idx ON analysis_output_contents(run_id,attempt_id,expected_version);
CREATE FUNCTION preserve_analysis_output_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Analysis output content is immutable'; END;
$$;
CREATE TRIGGER analysis_output_content_immutable BEFORE UPDATE ON analysis_output_contents FOR EACH ROW EXECUTE FUNCTION preserve_analysis_output_content();
COMMIT;
