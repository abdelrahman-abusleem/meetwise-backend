import { randomUUID } from 'node:crypto';
import { ConflictException, PreconditionFailedException } from '@nestjs/common';
import { Prisma } from '@meetwise/infrastructure/database';
import { unlinkMeetingCalendarBinding } from '../../../../../libs/meetings/src/infrastructure/calendar/postgres-calendar-sync.repository';

export interface MeetingTransferMutationInput {
  readonly meetingId: string;
  readonly actorId: string;
  readonly oldMeetingAdminId: string;
  readonly newMeetingAdminId: string;
  readonly expectedVersion: number;
  readonly reason: string;
  readonly keyHash: string;
  readonly payloadHash: string;
}

export interface MeetingTransferMutationResult {
  readonly id: string;
  readonly meetingId: string;
  readonly meetingAdminId: string;
  readonly version: number;
}

/**
 * Single authoritative transactional persistence helper for meeting management
 * transfer (shared by MeetingTransfersService and CancellationDecisionStore
 * REASSIGN to eliminate SQL drift).
 *
 * Caller MUST hold `meetings FOR UPDATE` and canonical sorted `users` locks
 * for actor, oldMeetingAdminId, and newMeetingAdminId before invoking.
 */
export async function applyMeetingTransfer(
  tx: Prisma.TransactionClient,
  input: MeetingTransferMutationInput,
): Promise<MeetingTransferMutationResult> {
  const existing = (
    await tx.$queryRaw<{ role: string }[]>`
      SELECT role FROM meeting_access
      WHERE meeting_id = ${input.meetingId}::uuid
        AND user_id = ${input.newMeetingAdminId}::uuid
      FOR UPDATE
    `
  )[0];
  if (
    existing &&
    existing.role !== 'MEETING_ADMIN' &&
    existing.role !== 'VIEWER'
  ) {
    throw new ConflictException(
      'Revoke the target existing meeting role before transfer',
    );
  }
  await tx.$executeRaw`
    INSERT INTO meeting_access(meeting_id, user_id, role)
    VALUES(${input.meetingId}::uuid, ${input.newMeetingAdminId}::uuid, 'MEETING_ADMIN')
    ON CONFLICT (meeting_id, user_id) DO NOTHING
  `;
  if (existing?.role === 'VIEWER') {
    await tx.$executeRaw`
      UPDATE meeting_access SET role = 'MEETING_ADMIN'
      WHERE meeting_id = ${input.meetingId}::uuid
        AND user_id = ${input.newMeetingAdminId}::uuid
        AND role = 'VIEWER'
    `;
  }

  const nextVersion = input.expectedVersion + 1;
  const changed = await tx.$executeRaw`
    UPDATE meetings
    SET meeting_admin_id = ${input.newMeetingAdminId}::uuid,
      version = version + 1
    WHERE id = ${input.meetingId}::uuid AND version = ${input.expectedVersion}
  `;
  if (changed !== 1) {
    throw new PreconditionFailedException('Meeting version changed');
  }

  // Preserve an independently granted transcript permission without keeping
  // the former administrator's management authority.
  await tx.$executeRaw`
    UPDATE meeting_access SET role = 'VIEWER'
    WHERE meeting_id = ${input.meetingId}::uuid
      AND user_id = ${input.oldMeetingAdminId}::uuid
      AND role = 'MEETING_ADMIN'
      AND can_read_transcript = true
  `;
  await tx.$executeRaw`
    DELETE FROM meeting_access
    WHERE meeting_id = ${input.meetingId}::uuid
      AND user_id = ${input.oldMeetingAdminId}::uuid
      AND role = 'MEETING_ADMIN'
      AND can_read_transcript = false
  `;

  const unlinked = await unlinkMeetingCalendarBinding(tx, input.meetingId);
  if (unlinked.length > 0) {
    await tx.$executeRaw`
      INSERT INTO notifications(
        id, recipient_user_id, kind, resource_id, body_safe, state, created_at
      )
      VALUES(
        ${randomUUID()}, ${input.newMeetingAdminId}::uuid,
        'calendar.binding_lost.v1', ${input.meetingId},
        'Calendar link removed after management transfer; the schedule was kept',
        'UNREAD', CURRENT_TIMESTAMP
      )
    `;
  }

  const id = randomUUID();
  const response: MeetingTransferMutationResult = {
    id,
    meetingId: input.meetingId,
    meetingAdminId: input.newMeetingAdminId,
    version: nextVersion,
  };
  await tx.$executeRaw`
    INSERT INTO meeting_management_transfers(
      id, meeting_id, actor_id, old_admin_id, new_admin_id, reason,
      consumed_version, key_hash, payload_hash, response
    )
    VALUES(
      ${id}::uuid, ${input.meetingId}::uuid, ${input.actorId}::uuid,
      ${input.oldMeetingAdminId}::uuid, ${input.newMeetingAdminId}::uuid,
      ${input.reason}, ${input.expectedVersion}, ${input.keyHash},
      ${input.payloadHash}, ${JSON.stringify(response)}::jsonb
    )
  `;
  await tx.$executeRaw`
    INSERT INTO outbox_events(id, type, aggregate_id, aggregate_version, payload)
    VALUES(
      ${randomUUID()}::uuid, 'meeting.manager_transferred.v1',
      ${input.meetingId}::uuid, ${nextVersion},
      ${JSON.stringify({ meetingId: input.meetingId, transferId: id })}::jsonb
    )
  `;
  for (const recipientId of [
    input.oldMeetingAdminId,
    input.newMeetingAdminId,
  ]) {
    await tx.$executeRaw`
      INSERT INTO notifications(
        id, recipient_user_id, kind, resource_id, body_safe, state, created_at
      )
      VALUES(
        ${randomUUID()}, ${recipientId}::uuid,
        'meeting.manager_transferred.v1', ${input.meetingId},
        'Meeting management changed', 'UNREAD', CURRENT_TIMESTAMP
      )
    `;
  }

  return response;
}
