import { randomUUID } from 'node:crypto';
import { Prisma } from '@meetwise/infrastructure/database';

export interface CaptureStopEnqueueResult {
  readonly meetingId: string;
  readonly botSessionId: string;
  readonly stopCommandId: string;
  readonly state: 'REQUESTED' | 'STOPPED' | 'FAILED' | 'UNKNOWN';
  readonly newlyCreated: boolean;
  readonly partialTranscriptPreserved: boolean;
}

/**
 * Shared transactional helper for MW-032 / MW-043 capture stop & partial
 * transcript preservation (used by CaptureLifecycleService and
 * CancellationDecisionStore).
 *
 * - Marks any `RECEIVING` transcript as `PARTIAL` (never deletes segments,
 *   never marks `COMPLETE`).
 * - Looks up the Vexa dispatch bound strictly to `(meeting_id, schedule_version)`.
 * - Idempotently creates (or returns existing) `vexa_capture_stop_commands`.
 * - Optionally emits `capture.stop_requested.v1` outbox event when newly created.
 */
export async function enqueueCaptureStopAndPreservePartial(
  tx: Prisma.TransactionClient,
  input: Readonly<{
    meetingId: string;
    scheduleVersion: number;
    outboxAggregateVersion: number;
    actorId: string;
    reason: string;
    emitOutbox: boolean;
  }>,
): Promise<CaptureStopEnqueueResult | null> {
  const partialUpdated = await tx.$executeRaw`
    UPDATE transcripts
    SET state = 'PARTIAL', is_partial = true
    WHERE meeting_id = ${input.meetingId}::uuid AND state = 'RECEIVING'
  `;

  const [dispatch] = await tx.$queryRaw<
    {
      botSessionId: string;
      connectionId: string;
      nativeMeetingId: string;
      providerMeetingId: bigint | null;
    }[]
  >`
    SELECT bot_session_id AS "botSessionId", connection_id AS "connectionId",
      native_meeting_id AS "nativeMeetingId",
      provider_meeting_id AS "providerMeetingId"
    FROM vexa_capture_dispatches
    WHERE meeting_id = ${input.meetingId}::uuid
      AND schedule_version = ${input.scheduleVersion}::integer
    ORDER BY claimed_at DESC, bot_session_id DESC
    LIMIT 1
    FOR SHARE
  `;
  if (!dispatch) return null;

  const [existing] = await tx.$queryRaw<
    { id: string; state: 'REQUESTED' | 'STOPPED' | 'FAILED' | 'UNKNOWN' }[]
  >`
    SELECT id, state FROM vexa_capture_stop_commands
    WHERE bot_session_id = ${dispatch.botSessionId}::uuid
    FOR UPDATE
  `;
  if (existing) {
    return Object.freeze({
      meetingId: input.meetingId,
      botSessionId: dispatch.botSessionId,
      stopCommandId: existing.id,
      state: existing.state,
      newlyCreated: false,
      partialTranscriptPreserved: partialUpdated > 0,
    });
  }

  const stopCommandId = randomUUID();
  await tx.$executeRaw`
    INSERT INTO vexa_capture_stop_commands(
      id, bot_session_id, meeting_id, connection_id, native_meeting_id,
      provider_meeting_id, requested_by_id, reason, state
    )
    VALUES(
      ${stopCommandId}::uuid, ${dispatch.botSessionId}::uuid,
      ${input.meetingId}::uuid, ${dispatch.connectionId}::uuid,
      ${dispatch.nativeMeetingId}, ${dispatch.providerMeetingId}::bigint,
      ${input.actorId}::uuid, ${input.reason}, 'REQUESTED'
    )
  `;

  if (input.emitOutbox) {
    await tx.$executeRaw`
      INSERT INTO outbox_events(
        id, type, aggregate_type, aggregate_id, aggregate_version,
        event_version, payload
      )
      VALUES(
        ${randomUUID()}::uuid,
        'capture.stop_requested.v1',
        'Meeting',
        ${input.meetingId}::uuid,
        ${input.outboxAggregateVersion},
        1,
        ${JSON.stringify({
          meetingId: input.meetingId,
          botSessionId: dispatch.botSessionId,
          stopCommandId,
        })}::jsonb
      )
    `;
  }

  return Object.freeze({
    meetingId: input.meetingId,
    botSessionId: dispatch.botSessionId,
    stopCommandId,
    state: 'REQUESTED',
    newlyCreated: true,
    partialTranscriptPreserved: partialUpdated > 0,
  });
}
