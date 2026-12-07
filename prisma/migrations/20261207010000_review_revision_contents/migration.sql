-- Immutable encrypted revision snapshots. Existing historical rows are preserved.
BEGIN;
CREATE TABLE review_revision_contents (
 revision_id UUID PRIMARY KEY REFERENCES review_revisions(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 encrypted_snapshot JSONB NOT NULL CHECK(jsonb_typeof(encrypted_snapshot)='object'),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TRIGGER review_revision_content_immutable BEFORE UPDATE OR DELETE ON review_revision_contents
 FOR EACH ROW EXECUTE FUNCTION preserve_review_approval_history();
COMMIT;
