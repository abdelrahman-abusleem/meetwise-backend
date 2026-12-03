-- Add protected reason storage without changing historical rejection records.
BEGIN;
CREATE TABLE review_rejection_contents (
 rejection_id UUID PRIMARY KEY REFERENCES review_rejections(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 encrypted_reason JSONB NOT NULL CHECK(jsonb_typeof(encrypted_reason)='object'),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TRIGGER review_rejection_content_immutable BEFORE UPDATE OR DELETE ON review_rejection_contents
 FOR EACH ROW EXECUTE FUNCTION preserve_review_approval_history();
COMMIT;
