-- Store signed terminal provenance separately from transcript completeness.
BEGIN;
CREATE TABLE vexa_completion_attestations (
 bot_session_id UUID PRIMARY KEY,
 meeting_id UUID NOT NULL,
 connection_id UUID NOT NULL,
 provider_meeting_id BIGINT NOT NULL CHECK(provider_meeting_id>0 AND provider_meeting_id<=9007199254740991),
 provider_event_id VARCHAR(36) NOT NULL CHECK(provider_event_id ~ '^evt_[a-f0-9]{32}$'),
 event_hash VARCHAR(64) NOT NULL CHECK(event_hash ~ '^[a-f0-9]{64}$'),
 admitted_at TIMESTAMPTZ(3) NOT NULL,
 departed_at TIMESTAMPTZ(3) NOT NULL,
 verified_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 transcription_provider TEXT NOT NULL CHECK(transcription_provider IN ('vexa','customer')),
 CONSTRAINT vexa_completion_dispatch_fkey FOREIGN KEY(bot_session_id,meeting_id) REFERENCES vexa_capture_dispatches(bot_session_id,meeting_id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 CONSTRAINT vexa_completion_attestations_bot_session_id_meeting_id_key UNIQUE(bot_session_id,meeting_id),
 CONSTRAINT vexa_completion_event_key UNIQUE(connection_id,provider_event_id),
 CONSTRAINT vexa_completion_time_check CHECK(departed_at>=admitted_at)
);
CREATE FUNCTION enforce_vexa_completion_binding() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Vexa completion history is immutable'; END IF;
 IF NOT EXISTS(SELECT 1 FROM vexa_capture_dispatches d WHERE d.bot_session_id=NEW.bot_session_id AND d.meeting_id=NEW.meeting_id AND d.connection_id=NEW.connection_id AND d.provider_meeting_id=NEW.provider_meeting_id AND d.state='BOUND') THEN
  RAISE EXCEPTION 'Vexa completion binding invalid';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER vexa_completion_binding_guard BEFORE INSERT OR UPDATE OR DELETE ON vexa_completion_attestations
 FOR EACH ROW EXECUTE FUNCTION enforce_vexa_completion_binding();
COMMIT;
