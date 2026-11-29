import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import {
  PostgresAnalysisRunLeaseStore,
  type AnalysisRunSqlClient,
  type AnalysisRunSqlRunner,
} from '../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store';
import {
  PostgresAnalysisSuccessSettlementStore,
  type ProtectedSettlementIdentity,
  type ProtectedSettlementOutput,
} from '../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-success-settlement.store';
import { AnalysisFailureEnvelope } from '../../../libs/meetings/src/infrastructure/analysis/analysis-failure-envelope';
import { PostgresProtectedFailureCompletion } from '../../../libs/meetings/src/infrastructure/analysis/postgres-protected-failure-completion';
import { PostgresAnalysisFailureSettlementStore } from '../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-failure-settlement.store';
import {
  createIsolatedSessionDatabase,
  SESSION_SETUP_TIMEOUT_MS,
} from '../../../test/fixtures/auth-session-database';

describe('AnalysisRun ownership persistence (owned PostgreSQL)', () => {
  let pool: Pool;
  let database: Awaited<ReturnType<typeof createIsolatedSessionDatabase>>;
  const applicationName = 'mw-analysis-lease-' + randomUUID();

  function client(db: Pool | PoolClient): AnalysisRunSqlClient {
    const query = async (
      strings: TemplateStringsArray,
      values: readonly unknown[],
    ) => {
      const sql = strings.reduce(
        (text, part, i) => text + (i ? '$' + i : '') + part,
        '',
      );
      return db.query(sql, [...values]);
    };
    return {
      async $queryRaw(strings, ...values) {
        return (await query(strings, values)).rows as readonly unknown[];
      },
      async $executeRaw(strings, ...values) {
        return (await query(strings, values)).rowCount ?? 0;
      },
    };
  }

  const runner = (): AnalysisRunSqlRunner => ({
    ...client(pool),
    async $transaction<T>(
      work: (db: AnalysisRunSqlClient) => Promise<T>,
    ): Promise<T> {
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        const result = await work(client(connection));
        await connection.query('COMMIT');
        return result;
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      } finally {
        connection.release();
      }
    },
  });
  const store = (leaseSeconds = 60) =>
    new PostgresAnalysisRunLeaseStore({ runner: runner(), leaseSeconds });

  beforeAll(async () => {
    database = await createIsolatedSessionDatabase();
    pool = new Pool({
      connectionString: database.connectionString,
      application_name: applicationName,
      max: 8,
      connectionTimeoutMillis: 2000,
      query_timeout: 10000,
    });
  }, SESSION_SETUP_TIMEOUT_MS);
  afterAll(async () => {
    try {
      await pool?.end();
    } finally {
      database?.dispose();
    }
  });

  async function seed() {
    const userId = randomUUID(),
      meetingId = randomUUID(),
      sessionId = randomUUID(),
      transcriptId = randomUUID(),
      segmentId = randomUUID(),
      eventId = randomUUID(),
      runId = randomUUID();
    const connection = await pool.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('SET CONSTRAINTS ALL DEFERRED');
      await connection.query(
        "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic owner','OWNER','synthetic-unusable-hash',clock_timestamp())",
        [userId, userId + '@example.invalid'],
      );
      await connection.query(
        "INSERT INTO meetings(id,kind,visibility,title,created_by_id,meeting_admin_id) VALUES($1,'GENERAL','COMPANY','Synthetic lease test',$2,$2)",
        [meetingId, userId],
      );
      await connection.query(
        "INSERT INTO meeting_access(meeting_id,user_id,role) VALUES($1,$2,'MEETING_ADMIN')",
        [meetingId, userId],
      );
      await connection.query(
        'INSERT INTO bot_sessions(id,meeting_id,schedule_version) VALUES($1,$2,0)',
        [sessionId, meetingId],
      );
      await connection.query(
        "INSERT INTO transcript_inbox(id,meeting_id,bot_session_id,provider,provider_event_id,verified_at,verifier_version,encrypted_event) VALUES($1,$2,$3,'synthetic',$1::uuid::text,clock_timestamp(),'test','{}')",
        [eventId, meetingId, sessionId],
      );
      await connection.query(
        'INSERT INTO transcript_segments(id,meeting_id,bot_session_id,event_id,ordinal,start_ms,end_ms,content_hash,dedupe_hash) VALUES($1,$2,$3,$4,0,0,10,$5,$5)',
        [segmentId, meetingId, sessionId, eventId, '1'.repeat(64)],
      );
      await connection.query(
        "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'COMPLETE',false,$4)",
        [transcriptId, meetingId, sessionId, '1'.repeat(64)],
      );
      await connection.query(
        'INSERT INTO transcript_revision_segments(transcript_id,meeting_id,segment_id,ordinal) VALUES($1,$2,$3,0)',
        [transcriptId, meetingId, segmentId],
      );
      await connection.query(
        "INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language) VALUES($1,$2,$3,1,$4,$5,'test-template','test-prompt','test-schema','synthetic-no-provider','en')",
        [runId, meetingId, transcriptId, '1'.repeat(64), '2'.repeat(64)],
      );
      await connection.query('COMMIT');
      return {
        runId,
        meetingId,
        transcriptId,
        segmentId,
        attemptId: randomUUID(),
        expectedVersion: 0,
      };
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    } finally {
      connection.release();
    }
  }

  it('has one concurrent claim winner and one atomic claim audit', async () => {
    const input = await seed(),
      repository = store();
    const results = await Promise.all([
      repository.claimQueuedRun(input),
      repository.claimQueuedRun({ ...input, attemptId: randomUUID() }),
    ]);
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
    const rows = await pool.query<{ state: string; version: number }>(
      'SELECT state,version FROM analysis_runs WHERE id=$1',
      [input.runId],
    );
    expect(rows.rows[0]).toEqual({ state: 'RUNNING', version: 1 });
    expect(
      (
        await pool.query('SELECT id FROM analysis_run_audit WHERE run_id=$1', [
          input.runId,
        ])
      ).rowCount,
    ).toBe(1);
  });

  it('fences wrong attempts, stale versions, duplicate repairs and the repair cap', async () => {
    const input = await seed(),
      repository = store();
    await repository.claimQueuedRun(input);
    expect(
      (
        await repository.persistRepairCall({
          ...input,
          attemptId: randomUUID(),
          expectedVersion: 1,
          expectedRepairCount: 0,
          repairCountAfter: 1,
        })
      ).persisted,
    ).toBe(false);
    expect(
      (
        await repository.persistRepairCall({
          ...input,
          expectedRepairCount: 0,
          repairCountAfter: 1,
        })
      ).persisted,
    ).toBe(false);
    for (let count = 0; count < 3; count++) {
      const request = {
        ...input,
        expectedVersion: count + 1,
        expectedRepairCount: count,
        repairCountAfter: count + 1,
      };
      expect((await repository.persistRepairCall(request)).persisted).toBe(
        true,
      );
      expect((await repository.persistRepairCall(request)).persisted).toBe(
        false,
      );
    }
    await expect(
      repository.persistRepairCall({
        ...input,
        expectedVersion: 4,
        expectedRepairCount: 3,
        repairCountAfter: 4,
      }),
    ).rejects.toThrow('analysis-run-postgres-command-invalid');
    expect(
      (
        await pool.query(
          'SELECT repair_count,version FROM analysis_runs WHERE id=$1',
          [input.runId],
        )
      ).rows[0],
    ).toEqual({ repair_count: 3, version: 4 });
    expect(
      (
        await pool.query('SELECT id FROM analysis_run_audit WHERE run_id=$1', [
          input.runId,
        ])
      ).rowCount,
    ).toBe(4);
  });

  it('rejects a repair whose lease expires while waiting behind an unchanged row lock', async () => {
    const input = await seed(),
      repository = store(1);
    await repository.claimQueuedRun(input);
    const blocker = await pool.connect();
    let pending: ReturnType<typeof repository.persistRepairCall> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        'SELECT id FROM analysis_runs WHERE id=$1 FOR UPDATE',
        [input.runId],
      );
      pending = repository.persistRepairCall({
        ...input,
        expectedVersion: 1,
        expectedRepairCount: 0,
        repairCountAfter: 1,
      });
      const deadline = Date.now() + 4000;
      while (true) {
        const waiting = await pool.query<{ waiting: boolean }>(
          "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock') AS waiting",
          [applicationName],
        );
        if (waiting.rows[0]?.waiting) break;
        if (Date.now() > deadline)
          throw new Error('Owned repair did not reach lock wait');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await pool.query(
        'SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM (leased_until-clock_timestamp())))+0.05) FROM analysis_runs WHERE id=$1',
        [input.runId],
      );
      await blocker.query('COMMIT');
      expect((await pending).persisted).toBe(false);
      expect(
        (
          await pool.query(
            'SELECT repair_count,version FROM analysis_runs WHERE id=$1',
            [input.runId],
          )
        ).rows[0],
      ).toEqual({ repair_count: 0, version: 1 });
      expect(
        (
          await pool.query(
            'SELECT id FROM analysis_run_audit WHERE run_id=$1',
            [input.runId],
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await pending?.catch(() => undefined);
    }
  });

  it('rolls back a claim when its audit insert fails', async () => {
    const input = await seed(),
      base = runner();
    const failing: AnalysisRunSqlRunner = {
      ...base,
      $transaction: (work) =>
        base.$transaction((db) =>
          work({
            ...db,
            $executeRaw() {
              return Promise.reject(new Error('synthetic-audit-unavailable'));
            },
          }),
        ),
    };
    const repository = new PostgresAnalysisRunLeaseStore({
      runner: failing,
      leaseSeconds: 60,
    });
    await expect(repository.claimQueuedRun(input)).rejects.toThrow(
      'synthetic-audit-unavailable',
    );
    expect(
      (
        await pool.query(
          'SELECT state,version,attempt_id,leased_until FROM analysis_runs WHERE id=$1',
          [input.runId],
        )
      ).rows[0],
    ).toEqual({
      state: 'QUEUED',
      version: 0,
      attempt_id: null,
      leased_until: null,
    });
    expect(
      (
        await pool.query('SELECT id FROM analysis_run_audit WHERE run_id=$1', [
          input.runId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  function output(
    identity: ProtectedSettlementIdentity,
    segmentId: string,
  ): ProtectedSettlementOutput {
    return {
      ...identity,
      outcome: 'VALIDATED',
      schemaValidated: true,
      repairPhaseConcluded: true,
      items: [
        {
          kind: 'DECISION',
          titleRef: randomUUID(),
          bodyRef: randomUUID(),
          schemaValidated: true,
          evidence: [{ segmentId, quoteRef: randomUUID(), verified: true }],
        },
      ],
    };
  }

  it('commits one successful settlement and ID-only outbox under concurrent attempts', async () => {
    const input = await seed();
    expect((await store().claimQueuedRun(input)).claimed).toBe(true);
    let resolutions = 0;
    const repository = new PostgresAnalysisSuccessSettlementStore(runner(), {
      resolve(_read, identity) {
        resolutions++;
        return Promise.resolve(output(identity, input.segmentId));
      },
    });
    const request = {
      runId: input.runId,
      attemptId: input.attemptId,
      expectedVersion: 1,
      outcome: 'VALIDATED' as const,
    };
    const results = await Promise.all([
      repository.settleRun(request),
      repository.settleRun(request),
    ]);
    expect(results.filter((result) => result.settled)).toHaveLength(1);
    expect(resolutions).toBe(1);
    expect(
      (
        await pool.query(
          'SELECT state,version,attempt_id,leased_until FROM analysis_runs WHERE id=$1',
          [input.runId],
        )
      ).rows[0],
    ).toEqual({
      state: 'VALIDATED',
      version: 2,
      attempt_id: null,
      leased_until: null,
    });
    expect(
      (
        await pool.query(
          'SELECT i.status,e.segment_id,e.verification_status FROM analysis_items i JOIN item_evidence e ON e.item_id=i.id WHERE i.run_id=$1',
          [input.runId],
        )
      ).rows,
    ).toEqual([
      {
        status: 'PENDING',
        segment_id: input.segmentId,
        verification_status: 'VERIFIED',
      },
    ]);
    expect(
      (
        await pool.query(
          'SELECT command FROM analysis_run_audit WHERE run_id=$1 ORDER BY version_after',
          [input.runId],
        )
      ).rows,
    ).toEqual([{ command: 'CLAIM_RUN' }, { command: 'SETTLE_VALIDATED' }]);
    expect(
      (
        await pool.query(
          'SELECT type,aggregate_version,payload FROM outbox_events WHERE aggregate_id=$1',
          [input.runId],
        )
      ).rows,
    ).toEqual([
      {
        type: 'analysis.finished.v1',
        aggregate_version: 2,
        payload: {
          analysisRunId: input.runId,
          meetingId: input.meetingId,
        },
      },
    ]);
  });

  it('rolls back successful settlement when evidence references a foreign revision', async () => {
    const input = await seed();
    const foreign = await seed();
    expect((await store().claimQueuedRun(input)).claimed).toBe(true);
    const repository = new PostgresAnalysisSuccessSettlementStore(runner(), {
      resolve(_read, identity) {
        return Promise.resolve(output(identity, foreign.segmentId));
      },
    });
    await expect(
      repository.settleRun({
        ...input,
        expectedVersion: 1,
        outcome: 'VALIDATED',
      }),
    ).rejects.toThrow();
    expect(
      (
        await pool.query(
          'SELECT state,version,attempt_id FROM analysis_runs WHERE id=$1',
          [input.runId],
        )
      ).rows[0],
    ).toEqual({
      state: 'RUNNING',
      version: 1,
      attempt_id: input.attemptId,
    });
    for (const sql of [
      'SELECT id FROM analysis_items WHERE run_id=$1',
      'SELECT id FROM outbox_events WHERE aggregate_id=$1',
    ]) {
      expect((await pool.query(sql, [input.runId])).rowCount).toBe(0);
    }
    expect(
      (
        await pool.query('SELECT id FROM analysis_run_audit WHERE run_id=$1', [
          input.runId,
        ])
      ).rowCount,
    ).toBe(1);
  });

  it('commits one protected failure without an analysis success event under concurrent attempts', async () => {
    const input = await seed();
    expect((await store().claimQueuedRun(input)).claimed).toBe(true);
    const reasonRef = randomUUID();
    let verified = 0;
    const repository = new PostgresAnalysisFailureSettlementStore(runner(), {
      verify(_read, identity) {
        verified++;
        return Promise.resolve(identity.reasonRef === reasonRef);
      },
    });
    const request = {
      ...input,
      expectedVersion: 1,
      outcome: 'FAILED' as const,
      failureReason: reasonRef,
    };
    const results = await Promise.all([
      repository.settleRun(request),
      repository.settleRun(request),
    ]);
    expect(results.filter((result) => result.settled)).toHaveLength(1);
    expect(verified).toBe(1);
    expect(
      (
        await pool.query(
          'SELECT state,version,failure_reason_encrypted_ref FROM analysis_runs WHERE id=$1',
          [input.runId],
        )
      ).rows[0],
    ).toEqual({
      state: 'FAILED',
      version: 2,
      failure_reason_encrypted_ref: reasonRef,
    });
    expect(
      (
        await pool.query('SELECT id FROM outbox_events WHERE aggregate_id=$1', [
          input.runId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  function failureEnvelope(): AnalysisFailureEnvelope {
    const key = Buffer.alloc(32, 9);
    return new AnalysisFailureEnvelope(
      {
        activeVersion: () => 'synthetic-v1',
        keyFor: (version) => (version === 'synthetic-v1' ? key : undefined),
      },
      1024,
    );
  }

  it('atomically commits an encrypted failure, run state and audit once on real PostgreSQL', async () => {
    const input = await seed();
    expect((await store().claimQueuedRun(input)).claimed).toBe(true);
    const completion = new PostgresProtectedFailureCompletion(
      runner(),
      failureEnvelope(),
    );
    const request = { ...input, expectedVersion: 1 };
    const reason = 'synthetic confidential reason';
    const results = await Promise.all([
      completion.complete(request, reason),
      completion.complete(request, reason),
    ]);
    expect(results.filter((result) => result.settled)).toHaveLength(1);
    const persisted = await pool.query<{
      id: string;
      encrypted_reason: unknown;
      state: string;
      failure_reason_encrypted_ref: string;
    }>(
      'SELECT c.id,c.encrypted_reason,r.state,r.failure_reason_encrypted_ref FROM analysis_failure_contents c JOIN analysis_runs r ON r.id=c.run_id WHERE r.id=$1',
      [input.runId],
    );
    expect(persisted.rowCount).toBe(1);
    const record = persisted.rows[0];
    expect(record.state).toBe('FAILED');
    expect(record.failure_reason_encrypted_ref).toBe(record.id);
    expect(JSON.stringify(record)).not.toContain(reason);
    expect(
      failureEnvelope().open(record.encrypted_reason, {
        runId: input.runId,
        attemptId: input.attemptId,
        expectedVersion: 1,
        reasonRef: record.id,
      }),
    ).toBe(reason);
    expect(
      (
        await pool.query(
          'SELECT command FROM analysis_run_audit WHERE run_id=$1 ORDER BY version_after',
          [input.runId],
        )
      ).rows,
    ).toEqual([{ command: 'CLAIM_RUN' }, { command: 'SETTLE_FAILED' }]);
  });

  it('rolls back encrypted content and FAILED state when audit storage fails', async () => {
    const input = await seed();
    expect((await store().claimQueuedRun(input)).claimed).toBe(true);
    const base = runner();
    const failing: AnalysisRunSqlRunner = {
      ...base,
      $transaction: (work) =>
        base.$transaction((db) =>
          work({
            ...db,
            $executeRaw() {
              return Promise.reject(new Error('synthetic-audit-unavailable'));
            },
          }),
        ),
    };
    const request = { ...input, expectedVersion: 1 };
    const completion = new PostgresProtectedFailureCompletion(
      failing,
      failureEnvelope(),
    );
    await expect(
      completion.complete(request, 'synthetic failure'),
    ).rejects.toThrow('synthetic-audit-unavailable');
    expect(
      (
        await pool.query(
          'SELECT id FROM analysis_failure_contents WHERE run_id=$1',
          [input.runId],
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query(
          'SELECT state,version,failure_reason_encrypted_ref FROM analysis_runs WHERE id=$1',
          [input.runId],
        )
      ).rows[0],
    ).toEqual({
      state: 'RUNNING',
      version: 1,
      failure_reason_encrypted_ref: null,
    });
    const retry = new PostgresProtectedFailureCompletion(
      base,
      failureEnvelope(),
    );
    expect((await retry.complete(request, 'synthetic failure')).settled).toBe(
      true,
    );
  });
});
