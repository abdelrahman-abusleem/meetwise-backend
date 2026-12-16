-- MW-017 (Master MW-015) hardening:
-- 1. Enforce ON DELETE RESTRICT + cross-meeting composite FKs on all speaker/participant tables.
-- 2. Add explicit speaker_key_kind ('PROVIDER' | 'LABEL') and human_override flag so
--    human MARK_UNRESOLVED decisions are never silently overwritten by automatic resolution.
-- 3. Enforce speaker_identity_mappings immutability & VERIFIED participant user_id match via trigger.
-- 4. Store original correction response snapshot and enforce actor-scoped UNIQUE (actor_id, key_hash).
-- 5. Add immutable idempotency receipt table for POST /meetings/:meetingId/participants.
BEGIN;

ALTER TABLE transcript_segments
  ADD CONSTRAINT transcript_segments_id_meeting_id_key UNIQUE (id, meeting_id);

ALTER TABLE meeting_participants
  ADD CONSTRAINT meeting_participants_id_meeting_id_key UNIQUE (id, meeting_id);

ALTER TABLE speaker_identity_mappings
  ADD CONSTRAINT speaker_identity_mappings_id_meeting_id_key UNIQUE (id, meeting_id);

ALTER TABLE speaker_identity_mappings
  ADD COLUMN speaker_key_kind VARCHAR(16) NOT NULL DEFAULT 'PROVIDER'
    CHECK (speaker_key_kind IN ('PROVIDER', 'LABEL')),
  ADD COLUMN human_override BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE speaker_identity_mappings
SET speaker_key_kind = 'LABEL'
WHERE speaker_external_id LIKE 'label:%';

UPDATE speaker_identity_mappings
SET human_override = TRUE
WHERE resolution_method = 'HUMAN_VERIFIED';

ALTER TABLE speaker_identity_mappings
  ADD CONSTRAINT speaker_mapping_human_override_check CHECK (
    resolution_method <> 'HUMAN_VERIFIED' OR human_override = TRUE
  );

-- Replace CASCADE / SET NULL / single-column FKs with composite ON DELETE RESTRICT FKs.
ALTER TABLE meeting_participants
  DROP CONSTRAINT meeting_participants_meeting_id_fkey,
  ADD CONSTRAINT meeting_participants_meeting_id_fkey
    FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE RESTRICT;

ALTER TABLE speaker_identity_mappings
  DROP CONSTRAINT speaker_identity_mappings_meeting_id_fkey,
  DROP CONSTRAINT speaker_identity_mappings_participant_id_fkey,
  ADD CONSTRAINT speaker_identity_mappings_meeting_id_fkey
    FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE RESTRICT,
  ADD CONSTRAINT speaker_identity_mappings_participant_meeting_fkey
    FOREIGN KEY (participant_id, meeting_id)
    REFERENCES meeting_participants(id, meeting_id) ON DELETE RESTRICT;

ALTER TABLE transcript_segment_speakers
  DROP CONSTRAINT transcript_segment_speakers_segment_id_fkey,
  DROP CONSTRAINT transcript_segment_speakers_mapping_id_fkey,
  ADD CONSTRAINT transcript_segment_speakers_segment_meeting_key
    UNIQUE (segment_id, meeting_id),
  ADD CONSTRAINT transcript_segment_speakers_segment_meeting_fkey
    FOREIGN KEY (segment_id, meeting_id)
    REFERENCES transcript_segments(id, meeting_id) ON DELETE RESTRICT,
  ADD CONSTRAINT transcript_segment_speakers_mapping_meeting_fkey
    FOREIGN KEY (mapping_id, meeting_id)
    REFERENCES speaker_identity_mappings(id, meeting_id) ON DELETE RESTRICT;

ALTER TABLE speaker_identity_correction_audit
  DROP CONSTRAINT speaker_identity_correction_audit_mapping_id_fkey,
  ADD CONSTRAINT speaker_identity_correction_audit_mapping_meeting_fkey
    FOREIGN KEY (mapping_id, meeting_id)
    REFERENCES speaker_identity_mappings(id, meeting_id) ON DELETE RESTRICT;

-- Enforce mapping key immutability and VERIFIED user_id consistency with meeting_participants.
CREATE FUNCTION enforce_speaker_mapping_invariants() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  participant_internal BOOLEAN;
  participant_user_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.meeting_id IS DISTINCT FROM OLD.meeting_id
      OR NEW.speaker_external_id IS DISTINCT FROM OLD.speaker_external_id
      OR NEW.speaker_key_kind IS DISTINCT FROM OLD.speaker_key_kind
      OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Speaker identity mapping identity fields are immutable';
    END IF;
  END IF;

  IF NEW.identity_status = 'VERIFIED' THEN
    SELECT internal, user_id
    INTO participant_internal, participant_user_id
    FROM meeting_participants
    WHERE id = NEW.participant_id AND meeting_id = NEW.meeting_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Verified speaker mapping requires a same-meeting participant';
    END IF;

    IF participant_internal THEN
      IF NEW.user_id IS DISTINCT FROM participant_user_id THEN
        RAISE EXCEPTION 'Verified internal speaker user_id must match participant user_id';
      END IF;
    ELSE
      IF NEW.user_id IS NOT NULL THEN
        RAISE EXCEPTION 'Verified external speaker must not bind user_id';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER speaker_identity_mappings_invariants
  BEFORE INSERT OR UPDATE ON speaker_identity_mappings
  FOR EACH ROW EXECUTE FUNCTION enforce_speaker_mapping_invariants();

-- Store original correction response snapshot and upgrade correction idempotency to actor scope.
ALTER TABLE speaker_identity_correction_audit
  ADD COLUMN response JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(response) = 'object');

DO $$
DECLARE
  old_constraint TEXT;
BEGIN
  SELECT conname INTO old_constraint
  FROM pg_constraint
  WHERE conrelid = 'speaker_identity_correction_audit'::regclass
    AND contype = 'u';
  IF old_constraint IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE speaker_identity_correction_audit DROP CONSTRAINT %I',
      old_constraint
    );
  END IF;
END $$;

ALTER TABLE speaker_identity_correction_audit
  ADD CONSTRAINT speaker_identity_correction_audit_actor_key_ux
    UNIQUE (actor_id, key_hash);

-- Immutable actor-scoped idempotency receipts for participant registration.
CREATE TABLE meeting_participant_requests (
  id UUID PRIMARY KEY,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT,
  participant_id UUID NOT NULL,
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  key_hash CHAR(64) NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  payload_hash CHAR(64) NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  response JSONB NOT NULL CHECK (jsonb_typeof(response) = 'object'),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT meeting_participant_requests_actor_key_ux UNIQUE (actor_id, key_hash),
  CONSTRAINT meeting_participant_requests_participant_meeting_fkey
    FOREIGN KEY (participant_id, meeting_id)
    REFERENCES meeting_participants(id, meeting_id) ON DELETE RESTRICT
);

CREATE INDEX meeting_participant_requests_meeting_idx
  ON meeting_participant_requests(meeting_id, created_at DESC, id);

CREATE FUNCTION reject_participant_request_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Meeting participant request receipt is immutable';
END $$;

CREATE TRIGGER meeting_participant_requests_immutable
  BEFORE UPDATE OR DELETE ON meeting_participant_requests
  FOR EACH ROW EXECUTE FUNCTION reject_participant_request_mutation();

COMMIT;
