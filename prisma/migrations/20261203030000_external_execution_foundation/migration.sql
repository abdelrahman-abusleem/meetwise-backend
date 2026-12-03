-- Durable, department-scoped CREATE requests. No credentials or live provider calls.
BEGIN;
ALTER TABLE approval_decisions DROP CONSTRAINT approval_decisions_duplicate_decision_check;
ALTER TABLE approval_decisions ADD CONSTRAINT approval_decisions_duplicate_decision_check
 CHECK(duplicate_decision IN ('KEEP_INTERNAL','CREATE_NEW'));
ALTER TABLE approved_payload_snapshots ADD CONSTRAINT approved_payload_execution_context_key
 UNIQUE(id,item_id,approved_revision);
CREATE TABLE external_execution_routes (
 id UUID PRIMARY KEY,
 department_id UUID NOT NULL REFERENCES departments(id) ON DELETE RESTRICT ON UPDATE NO ACTION,
 connection_id UUID NOT NULL,
 destination TEXT NOT NULL CHECK(destination IN ('github','jira')),
 target_key TEXT NOT NULL CHECK(length(target_key) BETWEEN 1 AND 256 AND target_key=btrim(target_key)),
 enabled BOOLEAN NOT NULL DEFAULT FALSE,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT external_route_target_key UNIQUE(connection_id,destination,target_key),
 CONSTRAINT external_route_identity_key UNIQUE(id,connection_id,destination,target_key)
);
CREATE TABLE executions (
 id UUID PRIMARY KEY,
 approved_snapshot_id UUID NOT NULL,
 analysis_item_id UUID NOT NULL,
 approved_revision INTEGER NOT NULL CHECK(approved_revision>=0),
 route_id UUID NOT NULL,
 connection_id UUID NOT NULL,
 destination TEXT NOT NULL,
 target_key TEXT NOT NULL,
 operation TEXT NOT NULL CHECK(operation='CREATE'),
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','DISPATCHING','SUCCEEDED','RETRYABLE_FAILED','PERMANENT_FAILED','UNKNOWN','CANCELLED')),
 attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
 version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
 active_attempt_id UUID,
 lease_token UUID,
 leased_until TIMESTAMPTZ(3),
 external_id TEXT,
 external_url TEXT,
 created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT execution_snapshot_context_fkey FOREIGN KEY(approved_snapshot_id,analysis_item_id,approved_revision)
  REFERENCES approved_payload_snapshots(id,item_id,approved_revision) ON DELETE RESTRICT ON UPDATE NO ACTION,
 CONSTRAINT execution_route_context_fkey FOREIGN KEY(route_id,connection_id,destination,target_key)
  REFERENCES external_execution_routes(id,connection_id,destination,target_key) ON DELETE RESTRICT ON UPDATE NO ACTION,
 CONSTRAINT execution_snapshot_route_key UNIQUE(analysis_item_id,approved_revision,connection_id,destination,operation),
 CONSTRAINT execution_canonical_create_key UNIQUE(analysis_item_id,connection_id,destination,target_key),
 CONSTRAINT execution_lease_check CHECK((status='DISPATCHING' AND active_attempt_id IS NOT NULL AND lease_token IS NOT NULL AND leased_until IS NOT NULL)
  OR (status<>'DISPATCHING' AND active_attempt_id IS NULL AND lease_token IS NULL AND leased_until IS NULL)),
 CONSTRAINT execution_external_reference_check CHECK((status='SUCCEEDED' AND external_id IS NOT NULL AND length(btrim(external_id))>0)
  OR (status<>'SUCCEEDED' AND external_id IS NULL AND external_url IS NULL))
);
CREATE INDEX executions_status_lease_idx ON executions(status,leased_until,id);
ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_creation_check;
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
CREATE UNIQUE INDEX outbox_execution_requested_once_idx ON outbox_events(aggregate_id)
 WHERE aggregate_type='Execution' AND type='execution.requested.v1';
CREATE FUNCTION guard_external_route_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.id IS DISTINCT FROM OLD.id OR NEW.department_id IS DISTINCT FROM OLD.department_id
  OR NEW.connection_id IS DISTINCT FROM OLD.connection_id OR NEW.destination IS DISTINCT FROM OLD.destination
  OR NEW.target_key IS DISTINCT FROM OLD.target_key OR NEW.created_at IS DISTINCT FROM OLD.created_at
 THEN RAISE EXCEPTION 'External route identity is immutable'; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER external_route_identity_immutable BEFORE UPDATE ON external_execution_routes
 FOR EACH ROW EXECUTE FUNCTION guard_external_route_identity();
CREATE FUNCTION guard_execution_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.approved_snapshot_id IS DISTINCT FROM OLD.approved_snapshot_id
   OR NEW.analysis_item_id IS DISTINCT FROM OLD.analysis_item_id OR NEW.approved_revision IS DISTINCT FROM OLD.approved_revision
   OR NEW.route_id IS DISTINCT FROM OLD.route_id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
   OR NEW.destination IS DISTINCT FROM OLD.destination OR NEW.target_key IS DISTINCT FROM OLD.target_key
   OR NEW.operation IS DISTINCT FROM OLD.operation OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN RAISE EXCEPTION 'Execution identity is immutable'; END IF;
  IF OLD.status='SUCCEEDED' AND NEW IS DISTINCT FROM OLD THEN
   RAISE EXCEPTION 'Successful execution is immutable';
  END IF;
  RETURN NEW;
 END IF;
 IF NEW.status<>'PENDING' OR NEW.attempt_count<>0 OR NEW.version<>0 OR NOT EXISTS (
  SELECT 1 FROM approved_payload_snapshots s
  JOIN approval_decisions a ON a.id=s.approval_decision_id
  JOIN analysis_items i ON i.id=s.item_id AND i.item_version=s.approved_revision
  JOIN meetings m ON m.id=i.meeting_id
  JOIN external_execution_routes r ON r.id=NEW.route_id AND r.department_id=m.department_id
  WHERE s.id=NEW.approved_snapshot_id AND s.item_id=NEW.analysis_item_id
   AND s.approved_revision=NEW.approved_revision AND a.duplicate_decision='CREATE_NEW'
   AND i.status='APPROVED' AND i.schema_fields_validated AND m.kind='TECH'
   AND r.enabled AND r.connection_id=NEW.connection_id AND r.destination=NEW.destination AND r.target_key=NEW.target_key
   AND EXISTS(SELECT 1 FROM item_evidence e WHERE e.item_id=i.id)
   AND NOT EXISTS(SELECT 1 FROM item_evidence e WHERE e.item_id=i.id AND e.verification_status<>'VERIFIED')
 ) THEN RAISE EXCEPTION 'Execution requires a scoped external approval'; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER execution_request_guard BEFORE INSERT OR UPDATE ON executions
 FOR EACH ROW EXECUTE FUNCTION guard_execution_request();
CREATE FUNCTION require_external_execution_commit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_snapshot UUID;
BEGIN
 IF TG_TABLE_NAME='approval_decisions' THEN
  IF NEW.duplicate_decision<>'CREATE_NEW' THEN RETURN NEW; END IF;
  SELECT id INTO target_snapshot FROM approved_payload_snapshots WHERE approval_decision_id=NEW.id;
 ELSE
  target_snapshot := NEW.approved_snapshot_id;
 END IF;
 IF NOT EXISTS (
  SELECT 1 FROM executions e JOIN outbox_events o ON o.aggregate_id=e.id
   AND o.aggregate_type='Execution' AND o.type='execution.requested.v1' AND o.aggregate_version=0
  WHERE e.approved_snapshot_id=target_snapshot
 ) THEN RAISE EXCEPTION 'External approval, execution and request event must commit together'; END IF;
 RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER external_approval_commit AFTER INSERT ON approval_decisions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_external_execution_commit();
CREATE CONSTRAINT TRIGGER execution_outbox_commit AFTER INSERT ON executions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_external_execution_commit();
COMMIT;
