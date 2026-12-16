-- Harden Google Calendar schema: remove destructive cascades, bind OAuth state
-- to (owner_id, session_id), add sync claim lease, add btrim checks, and make
-- calendar_sync_notices append-only immutable.
BEGIN;

ALTER TABLE calendar_connections
  ADD COLUMN sync_leased_until TIMESTAMPTZ(3);

ALTER TABLE calendar_oauth_states
  DROP CONSTRAINT IF EXISTS calendar_oauth_states_owner_id_key,
  ADD CONSTRAINT calendar_oauth_states_owner_session_key UNIQUE (owner_id, session_id),
  ADD CONSTRAINT calendar_oauth_states_session_fkey
    FOREIGN KEY (session_id) REFERENCES auth_sessions(id) ON DELETE CASCADE;

ALTER TABLE calendar_series
  ADD CONSTRAINT calendar_series_event_id_nonempty CHECK (btrim(provider_event_id) <> ''),
  ADD CONSTRAINT calendar_series_tz_nonempty CHECK (btrim(time_zone) <> '');

ALTER TABLE calendar_bindings
  DROP CONSTRAINT IF EXISTS calendar_bindings_meeting_id_fkey,
  ADD CONSTRAINT calendar_bindings_meeting_id_fkey
    FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE RESTRICT,
  ADD CONSTRAINT calendar_bindings_provider_event_nonempty CHECK (btrim(provider_event_id) <> ''),
  ADD CONSTRAINT calendar_bindings_event_nonempty CHECK (btrim(event_id) <> ''),
  ADD CONSTRAINT calendar_bindings_revision_nonempty CHECK (btrim(source_revision) <> '');

ALTER TABLE calendar_sync_notices
  DROP CONSTRAINT IF EXISTS calendar_sync_notices_meeting_id_fkey,
  ADD CONSTRAINT calendar_sync_notices_meeting_id_fkey
    FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE RESTRICT,
  ADD CONSTRAINT calendar_sync_notices_revision_nonempty CHECK (btrim(source_revision) <> '');

CREATE FUNCTION reject_calendar_sync_notice_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Calendar sync notice is immutable';
END $$;

CREATE TRIGGER calendar_sync_notices_immutable
  BEFORE UPDATE OR DELETE ON calendar_sync_notices
  FOR EACH ROW EXECUTE FUNCTION reject_calendar_sync_notice_mutation();

COMMIT;
