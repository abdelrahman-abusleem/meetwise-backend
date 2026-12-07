import { timingSafeEqual } from 'node:crypto';
import type { ProtectedReviewContent } from '../../../meetings/src/infrastructure/analysis/protected-review-content';
import type {
  ExecutionDispatchAdmission,
  ExecutionSnapshotIdentity,
} from './postgres-external-execution.store';

type Read = Parameters<ExecutionDispatchAdmission['load']>[0];

export interface ExecutionContentPolicy {
  // Explicitly authorize the current protected content purpose, the approved
  // route and credential availability in this transaction. No network calls.
  authorize(read: Read, identity: ExecutionSnapshotIdentity): Promise<boolean>;
}

const HASH = /^[a-f0-9]{64}$/;
function equal(left: string, right: string): boolean {
  return (
    HASH.test(left) &&
    HASH.test(right) &&
    timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
  );
}

// Dispatch only the immutable content committed at approval. The snapshot's
// reference is not a bearer grant and cannot be substituted with newer output.
export class ProtectedExecutionAdmission implements ExecutionDispatchAdmission {
  constructor(
    private readonly content: Pick<ProtectedReviewContent, 'load'>,
    private readonly policy: ExecutionContentPolicy,
  ) {
    if (
      typeof content?.load !== 'function' ||
      typeof policy?.authorize !== 'function'
    )
      throw new Error('protected-execution-admission-invalid');
  }

  async load(read: Read, identity: ExecutionSnapshotIdentity) {
    if ((await this.policy.authorize(read, identity)) !== true) return null;
    const item = await this.content.load(
      read,
      identity.meetingId,
      identity.itemId,
    );
    if (
      !item ||
      item.itemId !== identity.itemId ||
      item.status !== 'APPROVED' ||
      item.version !== identity.itemVersion ||
      item.bodyRef !== identity.bodyRef ||
      !equal(item.fingerprint, identity.fingerprint) ||
      (await this.policy.authorize(read, identity)) !== true
    )
      return null;
    return Object.freeze({
      payload: Object.freeze({ title: item.title, body: item.body }),
    });
  }
}
