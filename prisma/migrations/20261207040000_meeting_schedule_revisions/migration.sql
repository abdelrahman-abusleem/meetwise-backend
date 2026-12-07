-- Preserve existing event vocabulary while adding manual scheduling revisions.
BEGIN;
ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_creation_check;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_creation_check CHECK ((
 (aggregate_type='Meeting' AND (
 (type='meeting.created.v1' AND aggregate_version=0 AND payload=jsonb_build_object('meetingId',aggregate_id::text)) OR
 (type IN ('cancellation.requested.v1','cancellation.decided.v1') AND aggregate_version>=0
  AND jsonb_typeof(payload->'requestId')='string'
  AND (payload->>'requestId') ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
  AND payload=jsonb_build_object('meetingId',aggregate_id::text,'requestId',payload->>'requestId')) OR
 (type IN ('meeting.cancelled.v1','meeting.scheduled.v1','meeting.rescheduled.v1') AND aggregate_version>=1
  AND jsonb_typeof(payload->'scheduleVersion')='number'
  AND (payload->>'scheduleVersion') ~ '^[1-9][0-9]*$'
  AND payload=jsonb_build_object('meetingId',aggregate_id::text,'scheduleVersion',payload->'scheduleVersion')) OR
 (type='transcript.revision_ready.v1' AND aggregate_version>=1
  AND jsonb_typeof(payload->'transcriptId')='string'
  AND (payload->>'transcriptId') ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
  AND payload=jsonb_build_object('meetingId',aggregate_id::text,'transcriptId',payload->>'transcriptId','revision',aggregate_version))
 )) OR
 (aggregate_type='AnalysisRun' AND type='analysis.requested.v1' AND aggregate_version=0
  AND payload=jsonb_build_object('runId',aggregate_id::text)) OR
 (aggregate_type='AnalysisRun' AND type='analysis.finished.v1' AND aggregate_version>=1
  AND jsonb_typeof(payload->'meetingId')='string'
  AND (payload->>'meetingId') ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
  AND payload=jsonb_build_object('analysisRunId',aggregate_id::text,'meetingId',payload->>'meetingId'))
 OR
 (aggregate_type='Execution' AND type='execution.requested.v1' AND aggregate_version=0
  AND payload=jsonb_build_object('executionId',aggregate_id::text))
) IS TRUE);
CREATE TABLE meeting_schedule_revisions (
 id UUID PRIMARY KEY,
 meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 command TEXT NOT NULL CHECK(command IN ('SCHEDULE','RESCHEDULE')),
 version INTEGER NOT NULL CHECK(version>0),
 schedule_version INTEGER NOT NULL CHECK(schedule_version>0),
 scheduled_at TIMESTAMPTZ(3) NOT NULL,
 key_hash VARCHAR(64) NOT NULL CHECK(key_hash ~ '^[a-f0-9]{64}$'),
 payload_hash VARCHAR(64) NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT meeting_schedule_revision_actor_key UNIQUE(actor_id,key_hash),
 CONSTRAINT meeting_schedule_revision_generation_key UNIQUE(meeting_id,schedule_version)
);
CREATE FUNCTION preserve_meeting_schedule_revision() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Meeting schedule revision is immutable';
END $$;
CREATE TRIGGER meeting_schedule_revision_immutable BEFORE UPDATE ON meeting_schedule_revisions
 FOR EACH ROW EXECUTE FUNCTION preserve_meeting_schedule_revision();
CREATE UNIQUE INDEX outbox_meeting_schedule_generation_idx ON outbox_events(aggregate_id,aggregate_version)
 WHERE aggregate_type='Meeting' AND type IN ('meeting.scheduled.v1','meeting.rescheduled.v1');
COMMIT;
