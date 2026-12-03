import { createHash, randomUUID } from 'node:crypto';
import type {
  AnalysisRunSqlClient,
  AnalysisRunSqlRunner,
} from './postgres-analysis-run-lease.store';

export interface InitialAnalysisSource {
  readonly eventId: string;
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly transcriptRevision: number;
  readonly snapshotHash: string;
}

export interface InitialAnalysisSettings {
  readonly templateVersion: string;
  readonly promptVersion: string;
  readonly schemaVersion: string;
  readonly modelId: string;
  readonly analysisLanguage: string;
}

// The trusted local policy must authorize this exact protected source and
// select approved settings under the same transaction. No provider call here.
export interface InitialAnalysisAdmission {
  authorize(
    read: Pick<AnalysisRunSqlClient, '$queryRaw'>,
    source: InitialAnalysisSource,
  ): Promise<InitialAnalysisSettings | null>;
}

export type InitialAnalysisResult =
  | Readonly<{ kind: 'CREATED' | 'REPLAYED'; runId: string }>
  | Readonly<{ kind: 'REFUSED' }>;

const CONSUMER = 'analysis-initial-request';
const INVALID = 'analysis-initial-request-invalid';
const CORRUPT = 'analysis-initial-request-corrupt';
const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const digest = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const revision = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= 2147483647;

function one(rows: readonly unknown[]): Record<string, unknown> | null {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error(CORRUPT);
  if (!rows.length) return null;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new Error(CORRUPT);
  return row as Record<string, unknown>;
}

function requireWrite(count: number): void {
  if (count !== 1) throw new Error(CORRUPT);
}

// The event is only an ID-bearing wake-up. The committed outbox event and
// sealed transcript are authoritative. One initial request per exact revision;
// explicit reanalysis continues to use its own authorization and receipts.
export class PostgresInitialAnalysisStore {
  constructor(
    private readonly runner: AnalysisRunSqlRunner,
    private readonly admission: InitialAnalysisAdmission,
  ) {
    if (
      !runner ||
      typeof runner.$transaction !== 'function' ||
      !admission ||
      typeof admission.authorize !== 'function'
    )
      throw new Error(INVALID);
  }

  async consume(eventId: string): Promise<InitialAnalysisResult> {
    if (!uuid(eventId)) throw new Error(INVALID);
    return this.runner.$transaction(async (tx) => {
      const event = one(
        await tx.$queryRaw`
          SELECT aggregate_id AS "meetingId",
            payload->>'transcriptId' AS "transcriptId",
            aggregate_version AS "revision"
          FROM outbox_events
          WHERE id=${eventId}::uuid AND aggregate_type='Meeting'
            AND type='transcript.revision_ready.v1' AND event_version=1
        `,
      );
      if (!event) return { kind: 'REFUSED' };
      const { meetingId, transcriptId } = event;
      const rev = event.revision;
      if (!uuid(meetingId) || !uuid(transcriptId) || !revision(rev))
        throw new Error(CORRUPT);

      // Lock order matches transcript ingestion: meeting before transcript.
      if (
        !one(
          await tx.$queryRaw`SELECT id FROM meetings WHERE id=${meetingId}::uuid FOR UPDATE`,
        )
      )
        return { kind: 'REFUSED' };
      const sealed = one(
        await tx.$queryRaw`
          SELECT snapshot_hash AS "snapshotHash"
          FROM transcripts
          WHERE id=${transcriptId}::uuid AND meeting_id=${meetingId}::uuid
            AND revision=${rev} AND state='COMPLETE' AND NOT is_partial
          FOR SHARE
        `,
      );
      if (!sealed) return { kind: 'REFUSED' };
      if (!digest(sealed.snapshotHash)) throw new Error(CORRUPT);
      const source = Object.freeze({
        eventId,
        meetingId,
        transcriptId,
        transcriptRevision: rev,
        snapshotHash: sealed.snapshotHash,
      });

      const prior = one(
        await tx.$queryRaw`
          SELECT outcome AS "runId"
          FROM inbox_receipts
          WHERE consumer=${CONSUMER} AND event_id=${eventId}
            AND source_outbox_event_id=${eventId}::uuid
        `,
      );
      if (prior) {
        if (!uuid(prior.runId)) throw new Error(CORRUPT);
        const existing = one(
          await tx.$queryRaw`
            SELECT id FROM analysis_runs WHERE id=${prior.runId}::uuid
              AND meeting_id=${meetingId}::uuid
              AND transcript_id=${transcriptId}::uuid
              AND transcript_revision=${rev}
              AND transcript_snapshot_hash=${source.snapshotHash}
          `,
        );
        if (!existing) throw new Error(CORRUPT);
        return { kind: 'REPLAYED', runId: prior.runId };
      }

      const settings = await this.admission.authorize(
        {
          $queryRaw: (query, ...values) => tx.$queryRaw(query, ...values),
        },
        source,
      );
      if (!settings) return { kind: 'REFUSED' };
      const versions = [
        settings.templateVersion,
        settings.promptVersion,
        settings.schemaVersion,
        settings.modelId,
        settings.analysisLanguage,
      ];
      if (
        !versions.every(
          (value) => typeof value === 'string' && value.trim().length > 0,
        )
      )
        throw new Error(INVALID);

      const earlier = one(
        await tx.$queryRaw`
          SELECT DISTINCT ar.id AS "runId"
          FROM analysis_runs ar
          JOIN inbox_receipts ir ON ir.outcome=ar.id::text
            AND ir.consumer=${CONSUMER}
          JOIN outbox_events e ON e.id=ir.source_outbox_event_id
            AND e.type='transcript.revision_ready.v1'
            AND e.aggregate_id=ar.meeting_id
            AND e.payload->>'transcriptId'=ar.transcript_id::text
            AND e.aggregate_version=ar.transcript_revision
          WHERE ar.meeting_id=${meetingId}::uuid
            AND ar.transcript_id=${transcriptId}::uuid
            AND ar.transcript_revision=${rev}
            AND ar.transcript_snapshot_hash=${source.snapshotHash}
        `,
      );
      if (earlier) {
        if (!uuid(earlier.runId)) throw new Error(CORRUPT);
        await this.receipt(tx, eventId, earlier.runId);
        return { kind: 'REPLAYED', runId: earlier.runId };
      }

      const runId = randomUUID();
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            'meetwise-analysis-input-v1',
            meetingId,
            transcriptId,
            rev,
            source.snapshotHash,
            ...versions,
          ]),
        )
        .digest('hex');
      requireWrite(
        await tx.$executeRaw`
          INSERT INTO analysis_runs
            (id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,
             input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language)
          VALUES
            (${runId}::uuid,${meetingId}::uuid,${transcriptId}::uuid,${rev},${source.snapshotHash},
             ${fingerprint},${settings.templateVersion},${settings.promptVersion},${settings.schemaVersion},
             ${settings.modelId},${settings.analysisLanguage})
        `,
      );
      requireWrite(
        await tx.$executeRaw`
          INSERT INTO outbox_events
            (id,type,aggregate_type,aggregate_id,aggregate_version,event_version,payload)
          VALUES
            (${randomUUID()}::uuid,'analysis.requested.v1','AnalysisRun',${runId}::uuid,0,1,
             ${JSON.stringify({ runId })}::jsonb)
        `,
      );
      // The durable receipt records the exact input event and run identity
      // atomically with the run and dispatch intent. It is not a provider ACK.
      await this.receipt(tx, eventId, runId);
      return { kind: 'CREATED', runId };
    });
  }

  private async receipt(
    tx: AnalysisRunSqlClient,
    eventId: string,
    runId: string,
  ): Promise<void> {
    requireWrite(
      await tx.$executeRaw`
        INSERT INTO inbox_receipts
          (id,consumer,event_id,source_outbox_event_id,processed_at,outcome)
        VALUES
          (${CONSUMER + ':' + eventId},${CONSUMER},${eventId},${eventId}::uuid,clock_timestamp(),${runId})
      `,
    );
  }
}
