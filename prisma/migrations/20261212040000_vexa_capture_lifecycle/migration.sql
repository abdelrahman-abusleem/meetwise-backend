-- MW-032 & MW-043: Durable meeting capture consent & audit events,
-- durable capture stop commands, UNKNOWN dispatch reconciliations,
-- and cancellation REASSIGN / capture-stop outbox/audit vocabulary.
BEGIN;

CREATE TABLE meeting_capture_consents (
  id UUID PRIMARY KEY,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT,
  schedule_version INTEGER NOT NULL CHECK (schedule_version > 0),
  policy_version VARCHAR(64) NOT NULL CHECK (btrim(policy_version) <> ''),
  jurisdiction VARCHAR(64) NOT NULL CHECK (btrim(jurisdiction) <> ''),
  disclosure_mode VARCHAR(48) NOT NULL CHECK (
    disclosure_mode IN (
      'INVITE_AND_IN_MEETING_NOTICE',
      'EXPLICIT_HOST_AND_PARTICIPANT_NOTICE'
    )
  ),
  status VARCHAR(16) NOT NULL CHECK (status IN ('GRANTED', 'REVOKED')),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  attested_by_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  attested_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_by_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  revoked_at TIMESTAMPTZ(3),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (meeting_id, schedule_version),
  CONSTRAINT meeting_capture_consents_revocation_pair_check CHECK (
    (status = 'GRANTED' AND revoked_by_id IS NULL AND revoked_at IS NULL) OR
    (status = 'REVOKED' AND revoked_by_id IS NOT NULL AND revoked_at IS NOT NULL)
  )
);

CREATE INDEX meeting_capture_consents_meeting_idx
  ON meeting_capture_consents(meeting_id, schedule_version DESC);

CREATE TABLE meeting_capture_consent_events (
  id UUID PRIMARY KEY,
  consent_id UUID NOT NULL REFERENCES meeting_capture_consents(id) ON DELETE RESTRICT,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT,
  schedule_version INTEGER NOT NULL CHECK (schedule_version > 0),
  action VARCHAR(16) NOT NULL CHECK (action IN ('GRANT', 'REVOKE')),
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  key_hash CHAR(64) NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  payload_hash CHAR(64) NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  policy_version VARCHAR(64) NOT NULL CHECK (btrim(policy_version) <> ''),
  jurisdiction VARCHAR(64) NOT NULL CHECK (btrim(jurisdiction) <> ''),
  disclosure_mode VARCHAR(48) NOT NULL CHECK (
    disclosure_mode IN (
      'INVITE_AND_IN_MEETING_NOTICE',
      'EXPLICIT_HOST_AND_PARTICIPANT_NOTICE'
    )
  ),
  reason VARCHAR(500),
  response JSONB NOT NULL CHECK (jsonb_typeof(response) = 'object'),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT meeting_capture_consent_events_actor_key_ux UNIQUE (actor_id, key_hash)
);

CREATE INDEX meeting_capture_consent_events_meeting_idx
  ON meeting_capture_consent_events(meeting_id, created_at DESC, id);

CREATE FUNCTION reject_capture_consent_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Capture consent audit event is immutable';
END $$;

CREATE TRIGGER meeting_capture_consent_events_immutable
  BEFORE UPDATE OR DELETE ON meeting_capture_consent_events
  FOR EACH ROW EXECUTE FUNCTION reject_capture_consent_event_mutation();

CREATE TABLE vexa_capture_stop_commands (
  id UUID PRIMARY KEY,
  bot_session_id UUID NOT NULL UNIQUE,
  meeting_id UUID NOT NULL,
  connection_id UUID NOT NULL,
  native_meeting_id TEXT NOT NULL CHECK (native_meeting_id ~ '^[a-z]{3}-[a-z]{4}-[a-z]{3}$'),
  provider_meeting_id BIGINT CHECK (
    provider_meeting_id IS NULL OR
    (provider_meeting_id > 0 AND provider_meeting_id <= 9007199254740991)
  ),
  requested_by_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason VARCHAR(1000) NOT NULL CHECK (btrim(reason) <> ''),
  state VARCHAR(16) NOT NULL DEFAULT 'REQUESTED' CHECK (
    state IN ('REQUESTED', 'STOPPED', 'UNKNOWN', 'FAILED')
  ),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error_code VARCHAR(128),
  requested_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  settled_at TIMESTAMPTZ(3),
  UNIQUE (bot_session_id, meeting_id),
  CONSTRAINT vexa_capture_stop_dispatch_fkey
    FOREIGN KEY (bot_session_id, meeting_id)
    REFERENCES vexa_capture_dispatches(bot_session_id, meeting_id)
    ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE INDEX vexa_capture_stop_commands_state_idx
  ON vexa_capture_stop_commands(state, requested_at, id);

CREATE FUNCTION enforce_capture_stop_command_invariants() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Vexa capture stop command history is immutable';
  END IF;
  IF OLD.state = 'STOPPED' THEN
    RAISE EXCEPTION 'Settled Vexa capture stop command is immutable';
  END IF;
  IF ROW(NEW.id, NEW.bot_session_id, NEW.meeting_id, NEW.connection_id, NEW.native_meeting_id, NEW.requested_by_id, NEW.reason, NEW.requested_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.bot_session_id, OLD.meeting_id, OLD.connection_id, OLD.native_meeting_id, OLD.requested_by_id, OLD.reason, OLD.requested_at)
  THEN
    RAISE EXCEPTION 'Vexa capture stop command identity is immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER vexa_capture_stop_commands_invariants
  BEFORE UPDATE OR DELETE ON vexa_capture_stop_commands
  FOR EACH ROW EXECUTE FUNCTION enforce_capture_stop_command_invariants();

CREATE TABLE vexa_capture_reconciliations (
  id UUID PRIMARY KEY,
  bot_session_id UUID NOT NULL UNIQUE,
  meeting_id UUID NOT NULL,
  connection_id UUID NOT NULL,
  native_meeting_id TEXT NOT NULL CHECK (native_meeting_id ~ '^[a-z]{3}-[a-z]{4}-[a-z]{3}$'),
  outcome VARCHAR(24) NOT NULL CHECK (
    outcome IN ('CONFIRMED_ABSENT', 'CONFIRMED_BOUND', 'CONFIRMED_STOPPED')
  ),
  provider_meeting_id BIGINT CHECK (
    provider_meeting_id IS NULL OR
    (provider_meeting_id > 0 AND provider_meeting_id <= 9007199254740991)
  ),
  reconciled_by VARCHAR(16) NOT NULL CHECK (reconciled_by IN ('WORKER', 'OPERATOR')),
  actor_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  note VARCHAR(500),
  reconciled_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (bot_session_id, meeting_id),
  CONSTRAINT vexa_capture_reconciliations_dispatch_fkey
    FOREIGN KEY (bot_session_id, meeting_id)
    REFERENCES vexa_capture_dispatches(bot_session_id, meeting_id)
    ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT vexa_capture_reconciliations_actor_check CHECK (
    (reconciled_by = 'WORKER' AND actor_id IS NULL) OR
    (reconciled_by = 'OPERATOR' AND actor_id IS NOT NULL)
  ),
  CONSTRAINT vexa_capture_reconciliations_provider_check CHECK (
    (outcome = 'CONFIRMED_BOUND' AND provider_meeting_id IS NOT NULL) OR
    (outcome <> 'CONFIRMED_BOUND')
  )
);

CREATE INDEX vexa_capture_reconciliations_meeting_idx
  ON vexa_capture_reconciliations(meeting_id, reconciled_at DESC);

CREATE FUNCTION reject_capture_reconciliation_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Vexa capture reconciliation is immutable';
END $$;

CREATE TRIGGER vexa_capture_reconciliations_immutable
  BEFORE UPDATE OR DELETE ON vexa_capture_reconciliations
  FOR EACH ROW EXECUTE FUNCTION reject_capture_reconciliation_mutation();

ALTER TABLE cancellation_request_audit
  DROP CONSTRAINT cancellation_request_audit_action_check;

ALTER TABLE cancellation_request_audit
  ADD CONSTRAINT cancellation_request_audit_action_check
  CHECK (action IN (
    'cancellation.requested.v1',
    'cancellation.approved.v1',
    'cancellation.rejected.v1',
    'cancellation.reassigned.v1'
  ));

DO $$
DECLARE previous_expression TEXT;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT previous_expression
  FROM pg_constraint
  WHERE conrelid = 'outbox_events'::regclass AND conname = 'outbox_events_creation_check';
  ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_creation_check;
  EXECUTE 'ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_creation_check CHECK ((' ||
    previous_expression || ') OR ((aggregate_type=''Meeting'' AND type=''capture.stop_requested.v1''
      AND aggregate_version>=0
      AND jsonb_typeof(payload->''botSessionId'')=''string''
      AND (payload->>''botSessionId'') ~ ''^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$''
      AND jsonb_typeof(payload->''stopCommandId'')=''string''
      AND (payload->>''stopCommandId'') ~ ''^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$''
      AND payload=jsonb_build_object(''meetingId'',aggregate_id::text,''botSessionId'',payload->>''botSessionId'',''stopCommandId'',payload->>''stopCommandId'')) IS TRUE))';
END $$;

COMMIT;
