-- MW-032 / MW-043 Vexa capture lifecycle hardening:
-- - Actor-scoped immutable stop idempotency receipts (vexa_capture_stop_receipts)
-- - Stop-command worker lease + retry backoff columns (next_retry_at, leased_until)
-- - Binding & immutability triggers across stop commands, reconciliations, and consents
-- Additive migration; preserves all committed historical migrations.
BEGIN;

-- 1. Actor-scoped immutable receipts for POST /meetings/:id/capture/stop (P0-2)
CREATE TABLE vexa_capture_stop_receipts (
  actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  key_hash CHAR(64) NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  payload_hash CHAR(64) NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  stop_command_id UUID NOT NULL REFERENCES vexa_capture_stop_commands(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
  response JSONB NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (actor_id, key_hash)
);

CREATE INDEX vexa_capture_stop_receipts_meeting_idx
  ON vexa_capture_stop_receipts (meeting_id, created_at DESC);

CREATE TRIGGER vexa_capture_stop_receipts_immutable
  BEFORE UPDATE OR DELETE ON vexa_capture_stop_receipts
  FOR EACH ROW EXECUTE FUNCTION preserve_review_approval_history();

-- 2. Stop command lease/backoff columns, binding trigger, and strict invariants (P0-5, P1-2)
ALTER TABLE vexa_capture_stop_commands
  ADD COLUMN next_retry_at TIMESTAMPTZ(3) NULL,
  ADD COLUMN leased_until TIMESTAMPTZ(3) NULL;

CREATE INDEX vexa_capture_stop_commands_dispatch_idx
  ON vexa_capture_stop_commands (state, next_retry_at, leased_until, requested_at, id);

ALTER TABLE vexa_capture_stop_commands
  ADD CONSTRAINT vexa_capture_stop_commands_state_settled_check
  CHECK (
    (state IN ('REQUESTED', 'UNKNOWN') AND settled_at IS NULL)
    OR (state IN ('STOPPED', 'FAILED') AND settled_at IS NOT NULL AND attempt_count >= 1)
  );

CREATE OR REPLACE FUNCTION enforce_capture_stop_command_binding()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vexa_capture_dispatches d
    WHERE d.bot_session_id = NEW.bot_session_id
      AND d.meeting_id = NEW.meeting_id
      AND d.connection_id = NEW.connection_id
      AND d.native_meeting_id = NEW.native_meeting_id
      AND d.provider_meeting_id IS NOT DISTINCT FROM NEW.provider_meeting_id
  ) THEN
    RAISE EXCEPTION 'Capture stop command must bind to the exact vexa_capture_dispatches identity';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER vexa_capture_stop_commands_binding_check
  BEFORE INSERT ON vexa_capture_stop_commands
  FOR EACH ROW EXECUTE FUNCTION enforce_capture_stop_command_binding();

CREATE OR REPLACE FUNCTION enforce_capture_stop_command_invariants()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Capture stop commands cannot be deleted';
  END IF;
  IF OLD.state IN ('STOPPED', 'FAILED') THEN
    RAISE EXCEPTION 'Settled capture stop command is immutable';
  END IF;
  IF NEW.id <> OLD.id
     OR NEW.bot_session_id <> OLD.bot_session_id
     OR NEW.meeting_id <> OLD.meeting_id
     OR NEW.connection_id <> OLD.connection_id
     OR NEW.native_meeting_id <> OLD.native_meeting_id
     OR NEW.provider_meeting_id IS DISTINCT FROM OLD.provider_meeting_id
     OR NEW.requested_by_id <> OLD.requested_by_id
     OR NEW.reason <> OLD.reason
     OR NEW.requested_at <> OLD.requested_at THEN
    RAISE EXCEPTION 'Capture stop command identity columns are immutable';
  END IF;
  IF NEW.attempt_count < OLD.attempt_count THEN
    RAISE EXCEPTION 'Capture stop command attempt_count must be monotonic';
  END IF;
  RETURN NEW;
END $$;

-- 3. Reconciliation binding trigger & CONFIRMED_ABSENT null-provider CHECK (P1-2)
ALTER TABLE vexa_capture_reconciliations
  ADD CONSTRAINT vexa_capture_reconciliations_absent_null_provider_check
  CHECK (outcome <> 'CONFIRMED_ABSENT' OR provider_meeting_id IS NULL);

CREATE OR REPLACE FUNCTION enforce_capture_reconciliation_binding()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vexa_capture_dispatches d
    WHERE d.bot_session_id = NEW.bot_session_id
      AND d.meeting_id = NEW.meeting_id
      AND d.connection_id = NEW.connection_id
      AND d.native_meeting_id = NEW.native_meeting_id
      AND d.state = 'UNKNOWN'
  ) THEN
    RAISE EXCEPTION 'Capture reconciliation must bind to an UNKNOWN vexa_capture_dispatches row';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER vexa_capture_reconciliations_binding_check
  BEFORE INSERT ON vexa_capture_reconciliations
  FOR EACH ROW EXECUTE FUNCTION enforce_capture_reconciliation_binding();

-- 4. Consent identity composite FK, immutability guard, and non-empty REVOKE reason (P1-2)
ALTER TABLE meeting_capture_consents
  ADD CONSTRAINT meeting_capture_consents_identity_key
  UNIQUE (id, meeting_id, schedule_version);

CREATE OR REPLACE FUNCTION enforce_capture_consent_invariants()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Meeting capture consent records cannot be deleted';
  END IF;
  IF NEW.id <> OLD.id
     OR NEW.meeting_id <> OLD.meeting_id
     OR NEW.schedule_version <> OLD.schedule_version THEN
    RAISE EXCEPTION 'Meeting capture consent identity columns are immutable';
  END IF;
  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'Meeting capture consent version must be monotonic';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER meeting_capture_consents_invariants_check
  BEFORE UPDATE OR DELETE ON meeting_capture_consents
  FOR EACH ROW EXECUTE FUNCTION enforce_capture_consent_invariants();

ALTER TABLE meeting_capture_consent_events
  ADD CONSTRAINT meeting_capture_consent_events_consent_identity_fkey
  FOREIGN KEY (consent_id, meeting_id, schedule_version)
  REFERENCES meeting_capture_consents (id, meeting_id, schedule_version)
  ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE meeting_capture_consent_events
  ADD CONSTRAINT meeting_capture_consent_events_revoke_reason_check
  CHECK (
    action <> 'REVOKE'
    OR (reason IS NOT NULL AND char_length(btrim(reason)) BETWEEN 1 AND 500)
  );

COMMIT;
