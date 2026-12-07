-- Explicitly activated Vexa start claims. No provider is contacted by a migration.
BEGIN;
CREATE TABLE vexa_capture_dispatches (
 bot_session_id UUID PRIMARY KEY,
 meeting_id UUID NOT NULL,
 schedule_version INTEGER NOT NULL CHECK(schedule_version>0),
 connection_id UUID NOT NULL,
 native_meeting_id TEXT NOT NULL CHECK(native_meeting_id ~ '^[a-z]{3}-[a-z]{4}-[a-z]{3}$'),
 attempt INTEGER NOT NULL CHECK(attempt>0),
 request_hash VARCHAR(64) NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 state TEXT NOT NULL DEFAULT 'DISPATCHING' CHECK(state IN ('DISPATCHING','UNKNOWN','BOUND')),
 provider_meeting_id BIGINT CHECK(provider_meeting_id>0 AND provider_meeting_id<=9007199254740991),
 observation TEXT CHECK(observation IN ('JOINING','WAITING_FOR_HOST','ADMITTED')),
 claimed_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 settled_at TIMESTAMPTZ(3),
 CONSTRAINT vexa_capture_dispatch_context_key UNIQUE(bot_session_id,meeting_id),
 CONSTRAINT vexa_capture_dispatch_session_fkey FOREIGN KEY(bot_session_id,meeting_id) REFERENCES bot_sessions(id,meeting_id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 CONSTRAINT vexa_capture_native_claim_key UNIQUE(connection_id,native_meeting_id),
 CONSTRAINT vexa_capture_provider_record_key UNIQUE(connection_id,provider_meeting_id),
 CONSTRAINT vexa_capture_dispatch_state_check CHECK(
  (state='DISPATCHING' AND provider_meeting_id IS NULL AND observation IS NULL AND settled_at IS NULL)
  OR (state='UNKNOWN' AND provider_meeting_id IS NULL AND observation IS NULL AND settled_at IS NOT NULL)
  OR (state='BOUND' AND provider_meeting_id IS NOT NULL AND observation IS NOT NULL AND settled_at IS NOT NULL)
 )
);
CREATE FUNCTION preserve_vexa_capture_dispatch() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Vexa dispatch history is immutable'; END IF;
 IF OLD.state<>'DISPATCHING' OR NEW.state NOT IN ('UNKNOWN','BOUND')
  OR ROW(NEW.bot_session_id,NEW.meeting_id,NEW.schedule_version,NEW.connection_id,NEW.native_meeting_id,NEW.attempt,NEW.request_hash,NEW.claimed_at)
  IS DISTINCT FROM ROW(OLD.bot_session_id,OLD.meeting_id,OLD.schedule_version,OLD.connection_id,OLD.native_meeting_id,OLD.attempt,OLD.request_hash,OLD.claimed_at)
 THEN RAISE EXCEPTION 'Vexa dispatch history is immutable'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER vexa_capture_dispatch_immutable BEFORE UPDATE OR DELETE ON vexa_capture_dispatches
 FOR EACH ROW EXECUTE FUNCTION preserve_vexa_capture_dispatch();
COMMIT;
