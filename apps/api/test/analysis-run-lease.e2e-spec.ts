import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import {
  PostgresAnalysisRunLeaseStore,
  type AnalysisRunSqlClient,
  type AnalysisRunSqlRunner,
} from '../../../libs/meetings/src/infrastructure/analysis/postgres-analysis-run-lease.store';
import {
  prepareSessionDatabase,
  SESSION_SETUP_TIMEOUT_MS,
} from '../../../test/fixtures/auth-session-database';

describe('AnalysisRun ownership persistence (owned PostgreSQL)', () => {
  let pool: Pool;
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
    await prepareSessionDatabase();
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      application_name: applicationName,
      max: 8,
      connectionTimeoutMillis: 2000,
      query_timeout: 10000,
    });
  }, SESSION_SETUP_TIMEOUT_MS);
  afterAll(async () => {
    await pool?.end();
  });

  async function seed() {
    const userId = randomUUID(),
      meetingId = randomUUID(),
      sessionId = randomUUID(),
      transcriptId = randomUUID(),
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
        "INSERT INTO transcripts(id,meeting_id,bot_session_id,revision,state,is_partial,snapshot_hash) VALUES($1,$2,$3,1,'COMPLETE',false,$4)",
        [transcriptId, meetingId, sessionId, '1'.repeat(64)],
      );
      await connection.query(
        "INSERT INTO analysis_runs(id,meeting_id,transcript_id,transcript_revision,transcript_snapshot_hash,input_fingerprint,template_version,prompt_version,schema_version,model_id,analysis_language) VALUES($1,$2,$3,1,$4,$5,'test-template','test-prompt','test-schema','synthetic-no-provider','en')",
        [runId, meetingId, transcriptId, '1'.repeat(64), '2'.repeat(64)],
      );
      await connection.query('COMMIT');
      return { runId, attemptId: randomUUID(), expectedVersion: 0 };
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
});
