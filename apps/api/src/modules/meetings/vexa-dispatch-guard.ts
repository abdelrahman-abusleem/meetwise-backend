import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@meetwise/infrastructure/database';

// Call after acquiring the meeting row lock, in a READ COMMITTED transaction.
export async function assertNoVexaDispatch(
  tx: Prisma.TransactionClient,
  meetingId: string,
): Promise<void> {
  const capture = await tx.$queryRaw<{ id: string }[]>`
    SELECT s.id FROM bot_sessions s
    JOIN vexa_capture_dispatches d ON d.bot_session_id=s.id AND d.meeting_id=s.meeting_id
    WHERE s.meeting_id=${meetingId}::uuid LIMIT 1
  `;
  if (capture.length)
    throw new ConflictException('Capture coordination required');
}
