import { BullModule } from '@nestjs/bullmq';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue, QueueEvents } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import {
  NOTIFICATION_DELIVERY_JOB,
  NOTIFICATION_DELIVERY_QUEUE,
  NotificationDeliveryQueueModule,
} from '../../../libs/meetings/src/infrastructure/nest/notification-delivery-queue.module';
import type { NotificationRawSqlClient } from '../../../libs/meetings/src/infrastructure/notification/postgres-notification-delivery.repository';
import type { SmtpWireEnvelope } from '../../../libs/meetings/src/infrastructure/notification/nodemailer-smtp-delivery-provider';
import { queueJobId } from '../../../libs/meetings/src/infrastructure/queue/queue-job-id';
import {
  createIsolatedSessionDatabase,
  SESSION_SETUP_TIMEOUT_MS,
} from '../../../test/fixtures/auth-session-database';

describe('Notification queue delivery (owned PG and Redis)', () => {
  it(
    'persists delivery and replay receipts; refuses malformed jobs and never resends unknown SMTP effects',
    async () => {
      const database = await createIsolatedSessionDatabase();
      const pool = new Pool({
        connectionString: database.connectionString,
        max: 4,
        connectionTimeoutMillis: 2000,
        query_timeout: 10000,
      });
      const prefix = 'mw-notification-e2e-' + randomUUID();
      let queue: Queue<unknown> | undefined;
      let events: QueueEvents | undefined;
      let worker: TestingModule | undefined;
      const errors: unknown[] = [];
      const client = (db: Pool | PoolClient): NotificationRawSqlClient => ({
        async $queryRaw(strings, ...values) {
          const sql = strings.reduce(
            (text, part, i) => text + (i ? '$' + i : '') + part,
            '',
          );
          return (await db.query(sql, [...values])).rows as readonly unknown[];
        },
      });
      const runner = {
        ...client(pool),
        async $transaction<T>(
          work: (tx: NotificationRawSqlClient) => Promise<T>,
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
      };
      try {
        const rawPort = process.env.MEETWISE_E2E_REDIS_PORT;
        const port = Number(rawPort);
        if (!rawPort || !Number.isInteger(port) || port < 1024 || port > 65535)
          throw new Error('Explicit disposable Redis port required');
        const connection = {
          host: '127.0.0.1',
          port,
          connectTimeout: 1000,
          retryStrategy: () => null,
        };
        const ownedQueue = new Queue<unknown>(NOTIFICATION_DELIVERY_QUEUE, {
          connection,
          prefix,
        });
        queue = ownedQueue;
        const ownedEvents = new QueueEvents(NOTIFICATION_DELIVERY_QUEUE, {
          connection,
          prefix,
        });
        events = ownedEvents;
        await Promise.all([
          ownedQueue.waitUntilReady(),
          ownedEvents.waitUntilReady(),
        ]);
        const userId = randomUUID();
        const email = userId + '@example.invalid';
        const notificationId = randomUUID();
        const unknownId = randomUUID();
        const bodySafe = 'Synthetic notification metadata';
        await pool.query(
          "INSERT INTO users(id,email,name,role,password_hash,updated_at) VALUES($1,$2,'Synthetic recipient','MEMBER','unusable',clock_timestamp())",
          [userId, email],
        );
        for (const id of [notificationId, unknownId]) {
          await pool.query(
            "INSERT INTO notifications(id,recipient_user_id,kind,resource_id,body_safe,state,created_at) VALUES($1,$2,'meeting.created.v1',$3,$4,'UNREAD',clock_timestamp())",
            [id, userId, randomUUID(), bodySafe],
          );
        }
        const sent: SmtpWireEnvelope[] = [];
        let uncertain = false;
        const config = {
          runner,
          transporter: {
            sendMail(envelope: SmtpWireEnvelope) {
              sent.push(envelope);
              if (uncertain)
                return Promise.reject(new Error('synthetic transport outage'));
              return Promise.resolve({ accepted: [envelope.to], rejected: [] });
            },
          },
          fromAddress: 'sender@example.invalid',
          retryPolicy: null,
        };
        const start = async () => {
          const module = await Test.createTestingModule({
            imports: [
              BullModule.forRoot({ connection, prefix }),
              NotificationDeliveryQueueModule.registerAsync({
                useFactory: () => config,
              }),
            ],
          }).compile();
          await module.init();
          return module;
        };
        const turn = (id: string) => ({
          kind: 'notification.created.v1',
          eventId: randomUUID(),
          notificationId: id,
          channels: ['IN_APP', 'SMTP'],
          processedAt: new Date().toISOString(),
        });
        const submit = (payload: ReturnType<typeof turn>) =>
          ownedQueue.add(NOTIFICATION_DELIVERY_JOB, payload, {
            jobId: queueJobId(payload.eventId),
            attempts: 3,
            removeOnComplete: false,
            removeOnFail: false,
          });
        const attempts = async (id: string) =>
          (
            await pool.query(
              'SELECT channel,attempt,status FROM notification_deliveries WHERE notification_id=$1 ORDER BY channel,attempt',
              [id],
            )
          ).rows as unknown[];
        const receiptCount = async (eventId: string) =>
          (
            await pool.query<{ count: string }>(
              "SELECT count(*)::text AS count FROM inbox_receipts WHERE consumer='notification-delivery' AND event_id=$1",
              [eventId],
            )
          ).rows[0]?.count;
        const first = turn(notificationId);
        const job = await submit(first);
        expect(sent).toHaveLength(0);
        worker = await start();
        await job.waitUntilFinished(ownedEvents, 5000);
        expect(sent).toEqual([
          {
            from: config.fromAddress,
            to: email,
            subject: 'meeting.created.v1',
            text: bodySafe,
          },
        ]);
        expect(await receiptCount(first.eventId)).toBe('1');
        expect(await attempts(notificationId)).toEqual([
          { channel: 'IN_APP', attempt: 1, status: 'SENT' },
          { channel: 'SMTP', attempt: 1, status: 'SENT' },
        ]);
        await worker.close();
        worker = undefined;
        // A lost Redis record does not erase the durable delivery receipt.
        await job.remove();
        const replay = await submit(first);
        worker = await start();
        await replay.waitUntilFinished(ownedEvents, 5000);
        expect(sent).toHaveLength(1);
        expect(await receiptCount(first.eventId)).toBe('1');
        expect(await attempts(notificationId)).toHaveLength(2);

        uncertain = true;
        const unknown = await submit(turn(unknownId));
        await unknown.waitUntilFinished(ownedEvents, 5000);
        expect(await attempts(unknownId)).toEqual([
          { channel: 'IN_APP', attempt: 1, status: 'SENT' },
          { channel: 'SMTP', attempt: 1, status: 'UNKNOWN_EFFECT' },
        ]);
        const repeat = await submit(turn(unknownId));
        await repeat.waitUntilFinished(ownedEvents, 5000);
        expect(sent).toHaveLength(2);
        expect(await attempts(unknownId)).toHaveLength(2);

        const malformed = await ownedQueue.add(
          NOTIFICATION_DELIVERY_JOB,
          { ...turn(notificationId), body: 'synthetic private marker' },
          { attempts: 3 },
        );
        await expect(
          malformed.waitUntilFinished(ownedEvents, 5000),
        ).rejects.toThrow('notification-delivery-job-refused');
        expect(
          (await ownedQueue.getJob(malformed.id ?? ''))?.attemptsMade,
        ).toBe(1);
        expect(sent).toHaveLength(2);
      } catch (error) {
        errors.push(error);
      } finally {
        for (const close of [
          async () => worker?.close(),
          async () => events?.close(),
          async () => {
            if (!queue) return;
            if (
              queue.opts.prefix !== prefix ||
              !prefix.startsWith('mw-notification-e2e-')
            )
              throw new Error('Queue fixture ownership mismatch');
            await queue.obliterate({ force: true });
          },
          async () => queue?.close(),
          async () => pool.end(),
          () => database.dispose(),
        ]) {
          try {
            await Promise.resolve(close());
          } catch (error) {
            errors.push(error);
          }
        }
      }
      if (errors.length)
        throw new AggregateError(errors, 'Notification delivery E2E failed');
    },
    SESSION_SETUP_TIMEOUT_MS + 30000,
  );
});
