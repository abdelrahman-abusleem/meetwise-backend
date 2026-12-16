import type { Queue, QueueEvents } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import request from 'supertest';
import { assertHttpContract } from '../../../test/fixtures/phase2-contract.cjs';
import {
  EXTERNAL_EXECUTION_RETRY_JOB,
  retryJobId,
} from '../../../libs/external-actions/src/infrastructure/external-execution.constants';

interface ExecutionRecoveryFixture {
  server: Server;
  pool: Pool;
  queue: Queue<unknown>;
  events: QueueEvents;
  executionId: string;
  meetingId: string;
  approverId: string;
  operatorId: string;
  origin: string;
  dispatch: () => Promise<number>;
  restartDispatch: () => Promise<number>;
  approverCookies: string[];
  reviewerCookies: string[];
  operatorCookies: string[];
}

export async function verifyExecutionHttpRecovery({
  server,
  pool,
  queue,
  events,
  executionId,
  meetingId,
  approverId,
  operatorId,
  origin,
  dispatch,
  restartDispatch,
  approverCookies,
  reviewerCookies,
  operatorCookies,
}: ExecutionRecoveryFixture): Promise<void> {
  const path = '/executions/' + executionId;
  const status = () => request(server).get(path).set('Cookie', approverCookies);
  const retryKey = randomUUID();
  const retry = (version: string, cookies = approverCookies, key = retryKey) =>
    request(server)
      .post(path + '/retry')
      .set('Origin', origin)
      .set('Cookie', cookies)
      .set('Idempotency-Key', key)
      .set('If-Match', version);
  const keepKey = randomUUID();
  const resolutionKey = randomUUID();
  const reason = 'synthetic-provider-confirmed-no-effect';
  const resolve = (
    resolution: string,
    cookies = operatorCookies,
    key = resolutionKey,
  ) =>
    request(server)
      .post(path + '/resolve-unknown')
      .set('Origin', origin)
      .set('Cookie', cookies)
      .set('Idempotency-Key', key)
      .send({ resolution, reason });

  const unauthorized = await request(server).get(path).expect(401);
  assertHttpContract(
    '/executions/{executionId}',
    'get',
    401,
    unauthorized.body,
  );
  await request(server)
    .get('/executions/' + randomUUID())
    .set('Cookie', approverCookies)
    .expect(404);
  await status().expect(200, {
    id: executionId,
    status: 'UNKNOWN',
    version: 2,
    destination: 'github',
    externalId: null,
    externalUrl: null,
    retryAllowed: false,
  });
  const unknownRetry = await retry('"2"').expect(409);
  assertHttpContract(
    '/executions/{executionId}/retry',
    'post',
    409,
    unknownRetry.body,
  );
  await resolve('PROVEN_NO_EFFECT', approverCookies).expect(403);
  await resolve('KEEP_UNKNOWN', operatorCookies, keepKey).expect(200, {
    operationId: executionId,
    status: 'UNKNOWN',
    requestId: keepKey,
  });
  await resolve('KEEP_UNKNOWN', operatorCookies, keepKey).expect(200);
  await resolve('PROVEN_NO_EFFECT', operatorCookies, keepKey).expect(409);
  expect(
    (
      await pool.query(
        'SELECT attempt_number, actor_id, reason FROM execution_keep_unknown_audits WHERE execution_id=$1',
        [executionId],
      )
    ).rows,
  ).toEqual([{ attempt_number: 1, actor_id: operatorId, reason }]);
  const reconciliation = () =>
    pool.query(
      'SELECT attempt_number, resolution, reason_code, operator_actor_id, operator_key_hash FROM execution_reconciliations WHERE execution_id=$1',
      [executionId],
    );
  expect((await reconciliation()).rows).toEqual([]);
  const resolved = await resolve('PROVEN_NO_EFFECT').expect(200, {
    operationId: executionId,
    status: 'RETRYABLE_FAILED',
    requestId: resolutionKey,
  });
  assertHttpContract(
    '/executions/{executionId}/resolve-unknown',
    'post',
    200,
    resolved.body,
  );
  await resolve('PROVEN_NO_EFFECT').expect(200);
  await resolve('KEEP_UNKNOWN').expect(409);
  expect((await reconciliation()).rows).toEqual([
    {
      attempt_number: 1,
      resolution: 'PROVEN_NO_EFFECT',
      reason_code: reason,
      operator_actor_id: operatorId,
      operator_key_hash: createHash('sha256')
        .update(resolutionKey)
        .digest('hex'),
    },
  ]);

  const retryable = await status()
    .expect(200)
    .expect('Cache-Control', 'no-store');
  expect(retryable.body).toMatchObject({
    version: 3,
    status: 'RETRYABLE_FAILED',
    retryAllowed: true,
  });
  assertHttpContract('/executions/{executionId}', 'get', 200, retryable.body);
  await retry('3').expect(400);
  await retry('"2"').expect(412);
  await retry('"3"', reviewerCookies).expect(403);
  await retry('"3"')
    .set('Origin', 'https://untrusted.example.invalid')
    .expect(403);
  const jobId = retryJobId(executionId, 1);
  expect(await queue.getJob(jobId)).toBeUndefined();

  await queue.pause();
  try {
    await Promise.all(
      [retry('"3"'), retry('"3"')].map((submission) =>
        submission.expect(202, {
          operationId: executionId,
          status: 'RETRY_ACCEPTED',
          requestId: retryKey,
        }),
      ),
    );
    expect(await queue.getJob(jobId)).toBeUndefined();
    const receipts = await pool.query(
      'SELECT actor_id, attempt_number, expected_version, request_key_hash FROM execution_retry_requests WHERE execution_id=$1',
      [executionId],
    );
    expect(receipts.rows).toEqual([
      {
        actor_id: approverId,
        attempt_number: 1,
        expected_version: 3,
        request_key_hash: createHash('sha256').update(retryKey).digest('hex'),
      },
    ]);
    expect(await dispatch()).toBe(1);
    expect(await queue.getJobCountByTypes('paused')).toBe(1);
    const pending = await queue.getJob(jobId);
    if (!pending) throw new Error('Authorized retry wake-up missing');
    expect(pending.name).toBe(EXTERNAL_EXECUTION_RETRY_JOB);
    expect(pending.data).toEqual({ executionId, expectedAttemptCount: 1 });
    await pending.remove();
    await pool.query(
      'DELETE FROM meeting_access WHERE meeting_id=$1 AND user_id=$2 AND role=$3',
      [meetingId, approverId, 'APPROVER'],
    );
    expect(await restartDispatch()).toBe(0);
    await pool.query(
      'INSERT INTO meeting_access(meeting_id,user_id,role,can_read_transcript) VALUES($1,$2,$3,true)',
      [meetingId, approverId, 'APPROVER'],
    );
    await pool.query(
      'UPDATE department_memberships SET can_approve_meetings=false WHERE user_id=$1',
      [approverId],
    );
    expect(await restartDispatch()).toBe(0);
    await pool.query(
      'UPDATE department_memberships SET can_approve_meetings=true WHERE user_id=$1',
      [approverId],
    );
    expect(await restartDispatch()).toBe(1);
  } finally {
    await queue.resume();
  }
  const job = await queue.getJob(jobId);
  if (!job) throw new Error('Authorized retry wake-up missing');
  await job.waitUntilFinished(events, 5000);
  await status().expect(200, {
    id: executionId,
    status: 'SUCCEEDED',
    version: 5,
    destination: 'github',
    externalId: '42',
    externalUrl: 'https://github.com/fixture/repo/issues/42',
    retryAllowed: false,
  });
  await retry('"3"').expect(202);
  await retry('"5"').expect(409);
  await retry('"5"', approverCookies, randomUUID()).expect(409);
  await resolve('PROVEN_NO_EFFECT').expect(200);
  expect(
    (
      await pool.query(
        'SELECT attempt_number, outcome FROM execution_attempts WHERE execution_id=$1 ORDER BY attempt_number',
        [executionId],
      )
    ).rows,
  ).toEqual([
    { attempt_number: 1, outcome: 'UNKNOWN' },
    { attempt_number: 2, outcome: 'SUCCEEDED' },
  ]);
}
