import { randomUUID } from 'node:crypto';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';
import { PostgresReviewAuthorityStore } from './postgres-review-authority.store';
import { PostgresReviewRevisionStore } from './postgres-review-revision.store';
import type {
  ProtectedReviewContent,
  ProtectedReviewItem,
  ReviewContentPolicy,
  ReviewItemContext,
} from './protected-review-content';
import type { ReviewRevisionEnvelope } from './review-revision-envelope';

type Read = Pick<AnalysisRunSqlClient, '$queryRaw'>;
export interface ProtectedEditCommand extends ReviewItemContext {
  readonly expectedVersion: number;
  readonly title: string;
  readonly body: string;
}
export interface ProtectedEditValidation {
  validate(
    read: Read,
    original: ProtectedReviewItem,
    proposed: Readonly<{ title: string; body: string }>,
  ): Promise<boolean>;
}

const INVALID = 'review-edit-invalid';
const DENIED = 'review-edit-not-authorized';
const CONFLICT = 'review-edit-conflict';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const id = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

// The submitted text never becomes a client-controlled reference. Each edit
// has a new authenticated snapshot and both old and new history remain intact.
export type ProtectedEditRevisedHook = (
  tx: AnalysisRunSqlClient,
  revised: Readonly<{
    itemId: string;
    meetingId: string;
    kind: string;
    itemVersion: number;
    title: string;
  }>,
) => Promise<void>;

export class ProtectedReviewEdit {
  private readonly authority = new PostgresReviewAuthorityStore();

  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly content: ProtectedReviewContent,
    private readonly envelope: ReviewRevisionEnvelope,
    private readonly policy: ReviewContentPolicy,
    private readonly validation: ProtectedEditValidation,
    private readonly maxTextBytes: number,
    private readonly onRevised?: ProtectedEditRevisedHook,
  ) {
    if (
      typeof runner?.$transaction !== 'function' ||
      typeof content?.load !== 'function' ||
      typeof envelope?.seal !== 'function' ||
      typeof policy?.authorize !== 'function' ||
      typeof validation?.validate !== 'function' ||
      !Number.isSafeInteger(maxTextBytes) ||
      maxTextBytes < 1 ||
      maxTextBytes > 30000
    )
      throw new Error(INVALID);
  }

  async edit(input: ProtectedEditCommand) {
    if (
      !input ||
      ![input.itemId, input.actorId, input.meetingId, input.familyId].every(
        id,
      ) ||
      !Number.isInteger(input.expectedVersion) ||
      input.expectedVersion < 0 ||
      input.expectedVersion >= 2147483647 ||
      typeof input.title !== 'string' ||
      !input.title.trim() ||
      typeof input.body !== 'string' ||
      !input.body.trim() ||
      Buffer.byteLength(input.title, 'utf8') > this.maxTextBytes ||
      Buffer.byteLength(input.body, 'utf8') > this.maxTextBytes
    )
      throw new Error(INVALID);
    const command = Object.freeze({
      actorId: input.actorId,
      familyId: input.familyId,
      tokenVersion: input.tokenVersion,
      meetingId: input.meetingId,
      itemId: input.itemId,
      expectedVersion: input.expectedVersion,
      patchRef: randomUUID(),
    });
    const proposed = Object.freeze({ title: input.title, body: input.body });
    return this.runner.$transaction(async (tx) => {
      const read: Read = { $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v) };
      const allowed = async () => {
        const facts = await this.authority.lockFacts(read, command);
        return (
          !!facts &&
          facts.canReadTranscript &&
          facts.role === 'REVIEWER' &&
          (await this.policy.authorize(read, command, 'EDIT')) === true
        );
      };
      if (!(await allowed())) throw new Error(DENIED);
      const original = await this.content.load(
        read,
        command.meetingId,
        command.itemId,
      );
      if (!original) throw new Error(DENIED);
      if (
        original.version !== command.expectedVersion ||
        (original.status !== 'PENDING' && original.status !== 'NEEDS_EDITS')
      )
        throw new Error(CONFLICT);
      if ((await this.validation.validate(read, original, proposed)) !== true)
        throw new Error('review-edit-snapshot-unverified');
      if (!(await allowed())) throw new Error(DENIED);
      const binding = Object.freeze({
        itemId: command.itemId,
        actorId: command.actorId,
        version: original.version + 1,
        snapshotRef: command.patchRef,
      });
      const titleRef = randomUUID();
      const bodyRef = randomUUID();
      const snapshot = JSON.stringify({
        meetingId: command.meetingId,
        runId: original.runId,
        kind: original.kind,
        version: binding.version,
        titleRef,
        bodyRef,
        originalTitleRef: original.originalTitleRef,
        originalBodyRef: original.originalBodyRef,
        ...proposed,
      });
      const ciphertext = this.envelope.seal(snapshot, binding);
      const scoped: AnalysisRunSqlRunner = {
        $queryRaw: (q, ...v) => tx.$queryRaw(q, ...v),
        $executeRaw: (q, ...v) => tx.$executeRaw(q, ...v),
        $transaction: (work) => work(tx),
      };
      const store = new PostgresReviewRevisionStore(scoped, {
        authorize: () => allowed(),
        resolve: (_read, request, item) =>
          Promise.resolve(
            request.patchRef === binding.snapshotRef &&
              item.version === original.version &&
              item.runId === original.runId &&
              item.titleRef === original.titleRef &&
              item.bodyRef === original.bodyRef &&
              this.envelope.open(ciphertext, binding) === snapshot
              ? {
                  titleRef,
                  bodyRef,
                  snapshotRef: binding.snapshotRef,
                  schemaFieldsValidated: true,
                }
              : null,
          ),
      });
      const result = await store.edit(command);
      const written = await tx.$executeRaw`
        INSERT INTO review_revision_contents(revision_id,encrypted_snapshot)
        VALUES(${result.revisionId}::uuid,${JSON.stringify(ciphertext)}::jsonb)
      `;
      if (written !== 1) throw new Error(INVALID);
      if (this.onRevised) {
        await this.onRevised(tx, {
          itemId: command.itemId,
          meetingId: command.meetingId,
          kind: original.kind,
          itemVersion: binding.version,
          title: proposed.title,
        });
      }
      if (!(await allowed())) throw new Error(DENIED);
      return result;
    });
  }
}
