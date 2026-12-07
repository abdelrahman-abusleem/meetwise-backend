-- Preserve historical kinds and add the agreed cancellation-request notification.
BEGIN;
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (
  kind IN ('meeting.created.v1','meeting.cancelled.v1',
    'meeting.manager_transferred.v1','analysis.finished.v1',
    'execution.unknown.v1','execution.succeeded.v1','cancellation.requested.v1')
);
COMMIT;
