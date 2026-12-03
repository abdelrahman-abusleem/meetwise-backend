-- Extend the event catalogue for the bounded analysis settlement candidate.
-- No historical migration, data row, lease, or payload rule is removed.
BEGIN;
ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_creation_check;
ALTER TABLE outbox_events DROP CONSTRAINT outbox_dispatch_aggregate_check;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_dispatch_aggregate_check
 CHECK(aggregate_type IN ('Meeting','AnalysisRun'));
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_creation_check CHECK ((
 (aggregate_type='Meeting' AND (
 (type='meeting.created.v1' AND aggregate_version=0 AND payload=jsonb_build_object('meetingId',aggregate_id::text)) OR
 (type IN ('cancellation.requested.v1','cancellation.decided.v1') AND aggregate_version>=0
  AND jsonb_typeof(payload->'requestId')='string'
  AND (payload->>'requestId') ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
  AND payload=jsonb_build_object('meetingId',aggregate_id::text,'requestId',payload->>'requestId')) OR
 (type='meeting.cancelled.v1' AND aggregate_version>=1
  AND jsonb_typeof(payload->'scheduleVersion')='number'
  AND (payload->>'scheduleVersion') ~ '^[1-9][0-9]*$'
  AND payload=jsonb_build_object('meetingId',aggregate_id::text,'scheduleVersion',payload->'scheduleVersion')) OR
 (type='transcript.revision_ready.v1' AND aggregate_version>=1
  AND jsonb_typeof(payload->'transcriptId')='string'
  AND (payload->>'transcriptId') ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
  AND payload=jsonb_build_object('meetingId',aggregate_id::text,'transcriptId',payload->>'transcriptId','revision',aggregate_version))
 )) OR
 (aggregate_type='AnalysisRun' AND type='analysis.finished.v1' AND aggregate_version>=1
  AND jsonb_typeof(payload->'meetingId')='string'
  AND (payload->>'meetingId') ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
  AND payload=jsonb_build_object('analysisRunId',aggregate_id::text,'meetingId',payload->>'meetingId'))
) IS TRUE);
CREATE UNIQUE INDEX outbox_analysis_finished_once_idx ON outbox_events(aggregate_id)
 WHERE aggregate_type='AnalysisRun' AND type='analysis.finished.v1';
COMMIT;
