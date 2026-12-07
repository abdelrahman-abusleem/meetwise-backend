-- Permit one authenticated settlement manifest per exact attempt/version.
BEGIN;
ALTER TABLE analysis_output_contents DROP CONSTRAINT analysis_output_contents_purpose_check;
ALTER TABLE analysis_output_contents ADD CONSTRAINT analysis_output_contents_purpose_check
 CHECK(purpose IN ('TITLE','BODY','QUOTE','MANIFEST'));
CREATE UNIQUE INDEX analysis_output_contents_manifest_idx
 ON analysis_output_contents(run_id,attempt_id,expected_version)
 WHERE purpose='MANIFEST';
COMMIT;
