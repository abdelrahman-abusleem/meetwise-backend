import { assertNoVexaDispatch } from './vexa-dispatch-guard';
import { unlinkMeetingCalendarBinding } from '../../../../../libs/meetings/src/infrastructure/calendar/postgres-calendar-sync.repository';
import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@meetwise/infrastructure/database';
import { randomUUID } from 'node:crypto';

export interface CurrentCancellation {
  id: string;
  meetingId: string;
  requestedById: string;
  status: string;
  version: number;
  reason: string;
}
export interface CancellationDecisionView {
  id: string;
  meetingId: string;
  requestedById: string;
  status: 'APPROVED' | 'REJECTED';
  version: number;
}
@Injectable()
export class CancellationDecisionStore {
  async locate(tx: Prisma.TransactionClient, id: string) {
    return (
      await tx.$queryRaw<
        { meetingId: string }[]
      >`SELECT meeting_id AS "meetingId" FROM cancellation_requests WHERE id=${id}::uuid`
    )[0];
  }
  async current(tx: Prisma.TransactionClient, id: string, meetingId: string) {
    return (
      await tx.$queryRaw<CurrentCancellation[]>`
      SELECT id,meeting_id AS "meetingId",requested_by_id AS "requestedById",status,version,reason
      FROM cancellation_requests WHERE id=${id}::uuid AND meeting_id=${meetingId}::uuid FOR UPDATE`
    )[0];
  }
  async receipt(
    tx: Prisma.TransactionClient,
    actorId: string,
    keyHash: string,
  ) {
    return (
      await tx.$queryRaw<
        { payloadHash: string; response: CancellationDecisionView }[]
      >`
      SELECT payload_hash AS "payloadHash",response FROM cancellation_decisions
      WHERE actor_id=${actorId}::uuid AND key_hash=${keyHash}`
    )[0];
  }
  async persist(
    tx: Prisma.TransactionClient,
    request: CurrentCancellation,
    actorId: string,
    status: 'APPROVED' | 'REJECTED',
    reason: string,
    identity: { keyHash: string; payloadHash: string },
    meeting: { version: number; scheduleVersion: number; lifecycle: string },
    appliesMw43StopSemantics = false,
  ) {
    let stopEnqueue: Readonly<{
      botSessionId: string;
      stopCommandId: string;
    }> | null = null;

    if (status === 'APPROVED') {
      if (!appliesMw43StopSemantics) {
        await assertNoVexaDispatch(tx, request.meetingId);
      }
      const updated = await tx.$executeRaw`
        UPDATE meetings SET lifecycle='CANCELLED',version=version+1,schedule_version=schedule_version+1
        WHERE id=${request.meetingId}::uuid AND version=${meeting.version} AND schedule_version=${meeting.scheduleVersion} AND lifecycle=${meeting.lifecycle}`;
      if (updated !== 1) throw new ConflictException('Meeting version changed');
      await unlinkMeetingCalendarBinding(tx, request.meetingId);

      if (appliesMw43StopSemantics) {
        // MW-043: Preserve captured segments as PARTIAL (never delete, never mark COMPLETE).
        await tx.$executeRaw`
          UPDATE transcripts SET state='PARTIAL', is_partial=true
          WHERE meeting_id=${request.meetingId}::uuid AND state='RECEIVING'
        `;
        // Enqueue durable provider stop command if a Vexa dispatch exists.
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
          WHERE meeting_id = ${request.meetingId}::uuid
          ORDER BY claimed_at DESC, bot_session_id DESC
          LIMIT 1
          FOR SHARE
        `;
        if (dispatch) {
          const stopCommandId = randomUUID();
          const inserted = await tx.$executeRaw`
            INSERT INTO vexa_capture_stop_commands(
              id, bot_session_id, meeting_id, connection_id, native_meeting_id,
              provider_meeting_id, requested_by_id, reason, state
            )
            VALUES(
              ${stopCommandId}::uuid, ${dispatch.botSessionId}::uuid,
              ${request.meetingId}::uuid, ${dispatch.connectionId}::uuid,
              ${dispatch.nativeMeetingId}, ${dispatch.providerMeetingId}::bigint,
              ${actorId}::uuid, ${reason}, 'REQUESTED'
            )
            ON CONFLICT (bot_session_id) DO NOTHING
          `;
          if (inserted === 1) {
            stopEnqueue = {
              botSessionId: dispatch.botSessionId,
              stopCommandId,
            };
          }
        }
      }
    }

    const updated = await tx.$executeRaw`
      UPDATE cancellation_requests SET status=${status},version=version+1,decided_by_id=${actorId}::uuid,
      decision_at=CURRENT_TIMESTAMP,decision_reason=${reason}
      WHERE id=${request.id}::uuid AND version=${request.version} AND status='REQUESTED'`;
    if (updated !== 1)
      throw new ConflictException('Cancellation request changed');
    await this.appendAudit(tx, request.id, actorId, status);
    await this.appendOutbox(
      tx,
      request.id,
      request.meetingId,
      meeting.version + (status === 'APPROVED' ? 1 : 0),
      status === 'APPROVED' ? meeting.scheduleVersion + 1 : undefined,
      stopEnqueue,
    );
    const response: CancellationDecisionView = {
      id: request.id,
      meetingId: request.meetingId,
      requestedById: request.requestedById,
      status,
      version: request.version + 1,
    };
    await tx.$executeRaw`
      INSERT INTO cancellation_decisions(actor_id,key_hash,payload_hash,request_id,response)
      VALUES(${actorId}::uuid,${identity.keyHash},${identity.payloadHash},${request.id}::uuid,${JSON.stringify(response)}::jsonb)`;
    return response;
  }

  async persistReassign(
    tx: Prisma.TransactionClient,
    request: CurrentCancellation,
    actorId: string,
    newMeetingAdminId: string,
    reason: string,
    identity: { keyHash: string; payloadHash: string },
    transferKeyHash: string,
    meeting: {
      id: string;
      meetingAdminId: string;
      version: number;
      scheduleVersion: number;
      lifecycle: string;
    },
  ): Promise<CancellationDecisionView> {
    const existing = (
      await tx.$queryRaw<{ role: string }[]>`
        SELECT role FROM meeting_access
        WHERE meeting_id = ${meeting.id}::uuid AND user_id = ${newMeetingAdminId}::uuid
        FOR UPDATE
      `
    )[0];
    if (
      existing &&
      existing.role !== 'MEETING_ADMIN' &&
      existing.role !== 'VIEWER'
    )
      throw new ConflictException(
        'Revoke the target existing meeting role before transfer',
      );

    await tx.$executeRaw`
      INSERT INTO meeting_access(meeting_id, user_id, role)
      VALUES(${meeting.id}::uuid, ${newMeetingAdminId}::uuid, 'MEETING_ADMIN')
      ON CONFLICT (meeting_id, user_id) DO NOTHING
    `;
    if (existing?.role === 'VIEWER') {
      await tx.$executeRaw`
        UPDATE meeting_access SET role = 'MEETING_ADMIN'
        WHERE meeting_id = ${meeting.id}::uuid
          AND user_id = ${newMeetingAdminId}::uuid
          AND role = 'VIEWER'
      `;
    }

    const nextMeetingVersion = meeting.version + 1;
    const moved = await tx.$executeRaw`
      UPDATE meetings
      SET meeting_admin_id = ${newMeetingAdminId}::uuid, version = version + 1
      WHERE id = ${meeting.id}::uuid AND version = ${meeting.version}
    `;
    if (moved !== 1) throw new ConflictException('Meeting version changed');

    await tx.$executeRaw`
      UPDATE meeting_access SET role = 'VIEWER'
      WHERE meeting_id = ${meeting.id}::uuid
        AND user_id = ${meeting.meetingAdminId}::uuid
        AND role = 'MEETING_ADMIN'
        AND can_read_transcript = true
    `;
    await tx.$executeRaw`
      DELETE FROM meeting_access
      WHERE meeting_id = ${meeting.id}::uuid
        AND user_id = ${meeting.meetingAdminId}::uuid
        AND role = 'MEETING_ADMIN'
        AND can_read_transcript = false
    `;

    const unlinked = await unlinkMeetingCalendarBinding(tx, meeting.id);
    if (unlinked.length > 0) {
      await tx.$executeRaw`
        INSERT INTO notifications(id,recipient_user_id,kind,resource_id,body_safe,state,created_at)
        VALUES(${randomUUID()},${newMeetingAdminId}::uuid,'calendar.binding_lost.v1',${meeting.id},
          'Calendar link removed after management transfer; the schedule was kept','UNREAD',now())
      `;
    }

    const transferId = randomUUID();
    const transferResponse = {
      id: transferId,
      meetingId: meeting.id,
      meetingAdminId: newMeetingAdminId,
      version: nextMeetingVersion,
    };
    await tx.$executeRaw`
      INSERT INTO meeting_management_transfers(
        id, meeting_id, actor_id, old_admin_id, new_admin_id, reason,
        consumed_version, key_hash, payload_hash, response
      )
      VALUES(
        ${transferId}::uuid, ${meeting.id}::uuid, ${actorId}::uuid,
        ${meeting.meetingAdminId}::uuid, ${newMeetingAdminId}::uuid,
        ${reason}, ${meeting.version}, ${transferKeyHash},
        ${identity.payloadHash}, ${JSON.stringify(transferResponse)}::jsonb
      )
    `;
    await tx.$executeRaw`
      INSERT INTO outbox_events(id, type, aggregate_id, aggregate_version, payload)
      VALUES(
        ${randomUUID()}::uuid, 'meeting.manager_transferred.v1',
        ${meeting.id}::uuid, ${nextMeetingVersion},
        ${JSON.stringify({ meetingId: meeting.id, transferId })}::jsonb
      )
    `;
    for (const recipientId of [meeting.meetingAdminId, newMeetingAdminId]) {
      await tx.$executeRaw`
        INSERT INTO notifications(id,recipient_user_id,kind,resource_id,body_safe,state,created_at)
        VALUES(${randomUUID()},${recipientId}::uuid,'meeting.manager_transferred.v1',${meeting.id},'Meeting management changed','UNREAD',CURRENT_TIMESTAMP)
      `;
    }

    const updated = await tx.$executeRaw`
      UPDATE cancellation_requests
      SET status = 'REJECTED', version = version + 1,
        decided_by_id = ${actorId}::uuid,
        decision_at = CURRENT_TIMESTAMP,
        decision_reason = ${reason}
      WHERE id = ${request.id}::uuid AND version = ${request.version} AND status = 'REQUESTED'
    `;
    if (updated !== 1)
      throw new ConflictException('Cancellation request changed');
    await tx.$executeRaw`
      INSERT INTO cancellation_request_audit(id, request_id, actor_id, action)
      VALUES(${randomUUID()}::uuid, ${request.id}::uuid, ${actorId}::uuid, 'cancellation.reassigned.v1')
    `;
    await this.appendOutbox(
      tx,
      request.id,
      request.meetingId,
      nextMeetingVersion,
    );
    const response: CancellationDecisionView = {
      id: request.id,
      meetingId: request.meetingId,
      requestedById: request.requestedById,
      status: 'REJECTED',
      version: request.version + 1,
    };
    await tx.$executeRaw`
      INSERT INTO cancellation_decisions(actor_id, key_hash, payload_hash, request_id, response)
      VALUES(${actorId}::uuid, ${identity.keyHash}, ${identity.payloadHash}, ${request.id}::uuid, ${JSON.stringify(response)}::jsonb)
    `;
    return response;
  }

  async appendAudit(
    tx: Prisma.TransactionClient,
    requestId: string,
    actorId: string,
    status: 'APPROVED' | 'REJECTED',
  ) {
    const action =
      status === 'APPROVED'
        ? 'cancellation.approved.v1'
        : 'cancellation.rejected.v1';
    await tx.$executeRaw`INSERT INTO cancellation_request_audit(id,request_id,actor_id,action)
      VALUES(${randomUUID()}::uuid,${requestId}::uuid,${actorId}::uuid,${action})`;
  }
  async appendOutbox(
    tx: Prisma.TransactionClient,
    requestId: string,
    meetingId: string,
    version: number,
    cancelledScheduleVersion?: number,
    stopEnqueue?: Readonly<{
      botSessionId: string;
      stopCommandId: string;
    }> | null,
  ) {
    await tx.$executeRaw`INSERT INTO outbox_events(id,type,aggregate_id,aggregate_version,payload)
      VALUES(${randomUUID()}::uuid,'cancellation.decided.v1',${meetingId}::uuid,${version},${JSON.stringify({ meetingId, requestId })}::jsonb)`;
    if (cancelledScheduleVersion !== undefined) {
      await tx.$executeRaw`INSERT INTO outbox_events(id,type,aggregate_id,aggregate_version,payload)
        VALUES(${randomUUID()}::uuid,'meeting.cancelled.v1',${meetingId}::uuid,${version},${JSON.stringify({ meetingId, scheduleVersion: cancelledScheduleVersion })}::jsonb)`;
    }
    if (stopEnqueue) {
      await tx.$executeRaw`INSERT INTO outbox_events(id,type,aggregate_type,aggregate_id,aggregate_version,event_version,payload)
        VALUES(${randomUUID()}::uuid,'capture.stop_requested.v1','Meeting',${meetingId}::uuid,${version},1,${JSON.stringify({ meetingId, botSessionId: stopEnqueue.botSessionId, stopCommandId: stopEnqueue.stopCommandId })}::jsonb)`;
    }
  }
}
