-- MW-017 (Master MW-015): Meeting participants, speaker identity mappings,
-- immutable segment-speaker provenance links, and audited human corrections.
BEGIN;

CREATE TABLE meeting_participants (
  id UUID PRIMARY KEY,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  internal BOOLEAN NOT NULL,
  display_name VARCHAR(200) NOT NULL CHECK (btrim(display_name) <> ''),
  email VARCHAR(320),
  provider_participant_id VARCHAR(256),
  speaker_trust VARCHAR(16) NOT NULL CHECK (speaker_trust IN ('INTERNAL', 'EXTERNAL')),
  created_by_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT meeting_participants_identity_check CHECK (
    (internal AND user_id IS NOT NULL AND speaker_trust = 'INTERNAL') OR
    (NOT internal AND user_id IS NULL AND speaker_trust = 'EXTERNAL')
  ),
  CONSTRAINT meeting_participants_email_check CHECK (
    email IS NULL OR (btrim(email) <> '' AND email = lower(email))
  ),
  CONSTRAINT meeting_participants_provider_id_check CHECK (
    provider_participant_id IS NULL OR btrim(provider_participant_id) <> ''
  )
);

CREATE INDEX meeting_participants_meeting_idx
  ON meeting_participants(meeting_id, created_at, id);

CREATE UNIQUE INDEX meeting_participants_meeting_user_ux
  ON meeting_participants(meeting_id, user_id)
  WHERE user_id IS NOT NULL;

CREATE UNIQUE INDEX meeting_participants_meeting_provider_ux
  ON meeting_participants(meeting_id, provider_participant_id)
  WHERE provider_participant_id IS NOT NULL;

CREATE UNIQUE INDEX meeting_participants_meeting_email_ux
  ON meeting_participants(meeting_id, email)
  WHERE email IS NOT NULL;

CREATE TABLE speaker_identity_mappings (
  id UUID PRIMARY KEY,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  speaker_external_id VARCHAR(256) NOT NULL CHECK (btrim(speaker_external_id) <> ''),
  speaker_label VARCHAR(256),
  participant_id UUID REFERENCES meeting_participants(id) ON DELETE SET NULL,
  user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  identity_status VARCHAR(24) NOT NULL CHECK (
    identity_status IN ('UNRESOLVED', 'SUGGESTED', 'AMBIGUOUS', 'VERIFIED')
  ),
  resolution_method VARCHAR(32) NOT NULL CHECK (
    resolution_method IN ('NONE', 'PROVIDER_ID', 'VERIFIED_EMAIL', 'NAME_SUGGESTION', 'HUMAN_VERIFIED')
  ),
  confidence DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (confidence >= 0 AND confidence <= 1),
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  verified_by_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  verified_at TIMESTAMPTZ(3),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (meeting_id, speaker_external_id),
  CONSTRAINT speaker_mapping_status_consistency CHECK (
    (identity_status = 'VERIFIED' AND resolution_method IN ('PROVIDER_ID', 'VERIFIED_EMAIL', 'HUMAN_VERIFIED') AND participant_id IS NOT NULL) OR
    (identity_status = 'SUGGESTED' AND resolution_method = 'NAME_SUGGESTION' AND participant_id IS NOT NULL AND user_id IS NULL) OR
    (identity_status IN ('UNRESOLVED', 'AMBIGUOUS') AND resolution_method = 'NONE' AND participant_id IS NULL AND user_id IS NULL)
  ),
  CONSTRAINT speaker_mapping_human_verification_check CHECK (
    (resolution_method = 'HUMAN_VERIFIED' AND verified_by_id IS NOT NULL AND verified_at IS NOT NULL) OR
    (resolution_method <> 'HUMAN_VERIFIED' AND verified_by_id IS NULL AND verified_at IS NULL)
  )
);

CREATE INDEX speaker_identity_mappings_meeting_idx
  ON speaker_identity_mappings(meeting_id, created_at, id);

CREATE TABLE transcript_segment_speakers (
  segment_id UUID PRIMARY KEY REFERENCES transcript_segments(id) ON DELETE RESTRICT,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT,
  mapping_id UUID NOT NULL REFERENCES speaker_identity_mappings(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX transcript_segment_speakers_meeting_idx
  ON transcript_segment_speakers(meeting_id, mapping_id);

CREATE FUNCTION reject_segment_speaker_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Transcript segment speaker provenance is immutable';
END $$;

CREATE TRIGGER transcript_segment_speakers_immutable
  BEFORE UPDATE OR DELETE ON transcript_segment_speakers
  FOR EACH ROW EXECUTE FUNCTION reject_segment_speaker_mutation();

CREATE TABLE speaker_identity_correction_audit (
  id UUID PRIMARY KEY,
  mapping_id UUID NOT NULL REFERENCES speaker_identity_mappings(id) ON DELETE RESTRICT,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT,
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  key_hash CHAR(64) NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  payload_hash CHAR(64) NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  version_before INTEGER NOT NULL CHECK (version_before >= 0),
  version_after INTEGER NOT NULL CHECK (version_after = version_before + 1),
  previous_state JSONB NOT NULL CHECK (jsonb_typeof(previous_state) = 'object'),
  next_state JSONB NOT NULL CHECK (jsonb_typeof(next_state) = 'object'),
  reason VARCHAR(256),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (mapping_id, actor_id, key_hash)
);

CREATE INDEX speaker_identity_correction_audit_meeting_idx
  ON speaker_identity_correction_audit(meeting_id, created_at DESC, id);

CREATE FUNCTION reject_speaker_correction_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Speaker identity correction audit is immutable';
END $$;

CREATE TRIGGER speaker_identity_correction_audit_immutable
  BEFORE UPDATE OR DELETE ON speaker_identity_correction_audit
  FOR EACH ROW EXECUTE FUNCTION reject_speaker_correction_audit_mutation();

COMMIT;
