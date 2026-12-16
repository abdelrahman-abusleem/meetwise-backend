-- MW-021: Duplicate candidate detection, privacy-scoped human review,
-- LINK_EXISTING approval support without outbound Execution creation,
-- and keyed HMAC title fingerprints (zero plaintext analysis stored in SQL).
BEGIN;

ALTER TABLE approval_decisions
  DROP CONSTRAINT IF EXISTS approval_decisions_duplicate_decision_check;

ALTER TABLE approval_decisions
  ADD CONSTRAINT approval_decisions_duplicate_decision_check
  CHECK (duplicate_decision IN ('KEEP_INTERNAL', 'CREATE_NEW', 'LINK_EXISTING'));

CREATE TABLE analysis_item_title_fingerprints (
  item_id UUID PRIMARY KEY REFERENCES analysis_items(id) ON DELETE RESTRICT,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT,
  department_id UUID REFERENCES departments(id) ON DELETE RESTRICT,
  kind VARCHAR(64) NOT NULL CHECK (btrim(kind) <> ''),
  item_version INTEGER NOT NULL CHECK (item_version >= 0),
  exact_fingerprint CHAR(64) NOT NULL CHECK (exact_fingerprint ~ '^[a-f0-9]{64}$'),
  normalized_fingerprint CHAR(64) NOT NULL CHECK (normalized_fingerprint ~ '^[a-f0-9]{64}$'),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX analysis_item_fp_dept_norm_idx
  ON analysis_item_title_fingerprints(department_id, kind, normalized_fingerprint);

CREATE INDEX analysis_item_fp_dept_exact_idx
  ON analysis_item_title_fingerprints(department_id, kind, exact_fingerprint);

CREATE TABLE duplicate_candidates (
  id UUID PRIMARY KEY,
  item_id UUID NOT NULL REFERENCES analysis_items(id) ON DELETE RESTRICT,
  item_version INTEGER NOT NULL CHECK (item_version >= 0),
  source VARCHAR(32) NOT NULL CHECK (source IN ('INTERNAL', 'EXTERNAL_JIRA', 'EXTERNAL_GITHUB')),
  match_kind VARCHAR(32) NOT NULL CHECK (match_kind IN ('EXACT', 'NORMALIZED', 'EXTERNAL_EXACT')),
  candidate_ref VARCHAR(512) NOT NULL CHECK (btrim(candidate_ref) <> ''),
  candidate_item_id UUID REFERENCES analysis_items(id) ON DELETE RESTRICT,
  candidate_meeting_id UUID REFERENCES meetings(id) ON DELETE RESTRICT,
  score DOUBLE PRECISION NOT NULL CHECK (score >= 0 AND score <= 1),
  safe_preview VARCHAR(240) NOT NULL CHECK (btrim(safe_preview) <> ''),
  computed_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (item_id, item_version, source, candidate_ref),
  CONSTRAINT duplicate_candidate_not_self_check CHECK (
    candidate_item_id IS NULL OR candidate_item_id <> item_id
  ),
  CONSTRAINT duplicate_candidate_internal_links_check CHECK (
    (source = 'INTERNAL' AND candidate_item_id IS NOT NULL AND candidate_meeting_id IS NOT NULL) OR
    (source <> 'INTERNAL' AND candidate_item_id IS NULL AND candidate_meeting_id IS NULL)
  )
);

CREATE INDEX duplicate_candidates_item_version_idx
  ON duplicate_candidates(item_id, item_version, computed_at, id);

CREATE TABLE duplicate_decisions (
  id UUID PRIMARY KEY,
  item_id UUID NOT NULL REFERENCES analysis_items(id) ON DELETE RESTRICT,
  item_version INTEGER NOT NULL CHECK (item_version >= 0),
  approval_decision_id UUID REFERENCES approval_decisions(id) ON DELETE RESTRICT,
  choice VARCHAR(32) NOT NULL CHECK (choice IN ('LINK_EXISTING', 'CREATE_NEW', 'KEEP_INTERNAL')),
  source VARCHAR(32) NOT NULL DEFAULT 'INTERNAL' CHECK (source IN ('INTERNAL', 'EXTERNAL_JIRA', 'EXTERNAL_GITHUB')),
  candidate_ref VARCHAR(512),
  decided_by_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  key_hash CHAR(64) NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  payload_hash CHAR(64) NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  reason VARCHAR(256),
  decided_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (item_id, item_version),
  CONSTRAINT duplicate_decisions_actor_key_ux UNIQUE (decided_by_id, key_hash),
  CONSTRAINT duplicate_decision_link_ref_check CHECK (
    choice <> 'LINK_EXISTING' OR (candidate_ref IS NOT NULL AND btrim(candidate_ref) <> '')
  )
);

CREATE FUNCTION reject_duplicate_decision_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Duplicate decision is immutable';
END $$;

CREATE TRIGGER duplicate_decisions_immutable
  BEFORE UPDATE OR DELETE ON duplicate_decisions
  FOR EACH ROW EXECUTE FUNCTION reject_duplicate_decision_mutation();

CREATE TABLE external_references (
  id UUID PRIMARY KEY,
  analysis_item_id UUID NOT NULL REFERENCES analysis_items(id) ON DELETE RESTRICT,
  approved_revision INTEGER NOT NULL CHECK (approved_revision >= 0),
  duplicate_decision_id UUID NOT NULL REFERENCES duplicate_decisions(id) ON DELETE RESTRICT,
  source VARCHAR(32) NOT NULL CHECK (source IN ('INTERNAL', 'EXTERNAL_JIRA', 'EXTERNAL_GITHUB')),
  external_ref VARCHAR(512) NOT NULL CHECK (btrim(external_ref) <> ''),
  external_url VARCHAR(2048),
  linked_by_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (analysis_item_id, approved_revision, source, external_ref)
);

CREATE INDEX external_references_item_idx
  ON external_references(analysis_item_id, approved_revision);

CREATE FUNCTION reject_external_reference_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'External reference is immutable';
END $$;

CREATE TRIGGER external_references_immutable
  BEFORE UPDATE OR DELETE ON external_references
  FOR EACH ROW EXECUTE FUNCTION reject_external_reference_mutation();

COMMIT;
