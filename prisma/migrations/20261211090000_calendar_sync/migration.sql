BEGIN;

CREATE TABLE calendar_connections (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  refresh_token_ciphertext text,
  sync_token_ciphertext text,
  next_sync_at timestamptz(3) NOT NULL DEFAULT now(),
  last_synced_at timestamptz(3),
  CHECK (refresh_token_ciphertext IS NOT NULL OR sync_token_ciphertext IS NULL)
);

CREATE INDEX calendar_connections_due_idx
  ON calendar_connections (next_sync_at, id)
  WHERE refresh_token_ciphertext IS NOT NULL;

CREATE TABLE calendar_oauth_states (
  state_hash char(64) PRIMARY KEY,
  owner_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  pkce_ciphertext text NOT NULL,
  consumed_at timestamptz(3),
  expires_at timestamptz(3) NOT NULL
);

CREATE INDEX calendar_oauth_states_expiry_idx ON calendar_oauth_states(expires_at);

CREATE TABLE calendar_series (
  connection_id uuid NOT NULL REFERENCES calendar_connections(id) ON DELETE RESTRICT,
  provider_event_id varchar(1024) NOT NULL,
  recurrence jsonb NOT NULL CHECK (jsonb_typeof(recurrence) = 'array'),
  time_zone varchar(80) NOT NULL,
  PRIMARY KEY (connection_id, provider_event_id)
);

CREATE TABLE calendar_bindings (
  meeting_id uuid PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES calendar_connections(id) ON DELETE RESTRICT,
  provider_event_id varchar(1024) NOT NULL,
  event_id varchar(1024) NOT NULL,
  original_start_at timestamptz(3),
  source_revision varchar(1024) NOT NULL,
  bound_schedule_version integer NOT NULL CHECK (bound_schedule_version >= 0),
  UNIQUE (connection_id, provider_event_id)
);

CREATE UNIQUE INDEX calendar_bindings_occurrence_idx
  ON calendar_bindings (connection_id, event_id, original_start_at) NULLS NOT DISTINCT;

CREATE TABLE calendar_sync_notices (
  id uuid PRIMARY KEY,
  meeting_id uuid NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES calendar_connections(id) ON DELETE RESTRICT,
  source_revision varchar(1024) NOT NULL,
  reason text NOT NULL CHECK (reason IN (
    'SOURCE_CANCELLED', 'SOURCE_AUTHORITY_LOST',
    'MEETING_NOT_SCHEDULABLE', 'CAPTURE_COORDINATION_REQUIRED'
  )),
  created_at timestamptz(3) NOT NULL DEFAULT now()
);

CREATE INDEX calendar_sync_notices_connection_idx
  ON calendar_sync_notices(connection_id, created_at DESC, id);



ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (
  kind IN ('meeting.created.v1','meeting.cancelled.v1','meeting.manager_transferred.v1',
    'analysis.finished.v1','execution.unknown.v1','execution.succeeded.v1',
    'cancellation.requested.v1','calendar.schedule_notice.v1','calendar.binding_lost.v1')
);

COMMIT;
