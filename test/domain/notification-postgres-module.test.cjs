const test = require('node:test');
const assert = require('node:assert/strict');
const { Test } = require('@nestjs/testing');
const { Module } = require('@nestjs/common');
const {
  NotificationDeliveryModule,
} = require('../../libs/meetings/src/infrastructure/nest/worker-composition.module.ts');
const {
  NotificationDeliveryService,
} = require('../../libs/meetings/src/application/notification-delivery.service.ts');
const {
  NotificationDeliveryWorkerRuntime,
} = require('../../libs/meetings/src/infrastructure/notification/notification-delivery-worker.ts');
const {
  NotificationDeliveryPolicy,
} = require('../../libs/meetings/src/domain/notification-delivery.policy.ts');

const turn = {
  kind: 'notification.created.v1',
  eventId: 'synthetic-event',
  notificationId: 'synthetic-note',
  channels: ['SMTP'],
  processedAt: '2026-11-23T00:00:00Z',
};
function fixture({ corrupt = false, fail = false } = {}) {
  const calls = [];
  const receiptId = new NotificationDeliveryPolicy().composeInboxReceiptId(
    'notification-delivery',
    turn.eventId,
    turn.notificationId,
  );
  const runner = {
    async $queryRaw(strings, ...values) {
      calls.push({ sql: strings.join('?'), values });
      if (fail) throw new Error('synthetic-sql-unavailable');
      assert.match(strings.join('?'), /FROM inbox_receipts/);
      return [
        {
          id: corrupt ? 'foreign-receipt' : receiptId,
          consumer: values[0],
          eventId: values[1],
          processedAt: new Date(turn.processedAt),
          outcome: '[]',
        },
      ];
    },
    async $transaction() {
      throw new Error('unexpected-transaction');
    },
  };
  return {
    calls,
    config: {
      runner,
      transporter: {
        async sendMail() {
          throw new Error('unexpected-smtp');
        },
      },
      queue: {
        async add() {
          throw new Error('unexpected-queue');
        },
      },
      fromAddress: 'synthetic@example.invalid',
      retryJobName: 'explicit-retry-task',
      retryPolicy: null,
    },
  };
}
const compile = (config) =>
  Test.createTestingModule({
    imports: [
      NotificationDeliveryModule.registerPostgresAsync({
        useFactory: async () => config,
      }),
    ],
  }).compile();

test('Postgres registration composes the existing service and worker without I/O', async () => {
  const f = fixture(),
    module = await compile(f.config);
  try {
    await module.init();
    assert(
      module.get(NotificationDeliveryService) instanceof
        NotificationDeliveryService,
    );
    assert(
      module.get(NotificationDeliveryWorkerRuntime) instanceof
        NotificationDeliveryWorkerRuntime,
    );
    assert.equal(f.calls.length, 0);
    const result = await module
      .get(NotificationDeliveryWorkerRuntime)
      .runTurn(turn);
    assert.equal(result.verdict, 'ACK');
    assert.equal(result.outcome.kind, 'REPLAYED');
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].values, [
      'notification-delivery',
      turn.eventId,
    ]);
  } finally {
    await module.close();
  }
});
for (const [label, change, error] of [
  ['absent config', () => undefined, /notification-postgres-config-required/],
  [
    'missing runner',
    (c) => ({ ...c, runner: undefined }),
    /notification-postgres-runner-required/,
  ],
  [
    'incomplete runner',
    (c) => ({ ...c, runner: { $queryRaw() {} } }),
    /notification-postgres-runner-required/,
  ],
  [
    'missing transport',
    (c) => ({ ...c, transporter: null }),
    /worker-composition-port-binding-required/,
  ],
  [
    'missing retry policy',
    (c) => ({ ...c, retryPolicy: undefined }),
    /worker-composition-delivery-config-required/,
  ],
]) {
  test(label + ' fails during compilation without I/O', async () => {
    const f = fixture();
    await assert.rejects(compile(change(f.config)), error);
    assert.equal(f.calls.length, 0);
  });
}
for (const [label, options, error] of [
  [
    'foreign receipt',
    { corrupt: true },
    /notification-delivery-receipt-identity-mismatch/,
  ],
  ['SQL failure', { fail: true }, /synthetic-sql-unavailable/],
]) {
  test(label + ' propagates through the exported worker', async () => {
    const f = fixture(options),
      module = await compile(f.config);
    try {
      await assert.rejects(
        module.get(NotificationDeliveryWorkerRuntime).runTurn(turn),
        error,
      );
      assert.equal(f.calls.length, 1);
    } finally {
      await module.close();
    }
  });
}
test('invalid turn is refused before persistence or transport', async () => {
  const f = fixture(),
    module = await compile(f.config);
  try {
    const result = await module
      .get(NotificationDeliveryWorkerRuntime)
      .runTurn(null);
    assert.equal(result.verdict, 'DEAD_LETTER');
    assert.equal(f.calls.length, 0);
  } finally {
    await module.close();
  }
});
test('async injected factory and independent registrations retain their own SQL runner', async () => {
  const first = fixture(),
    second = fixture(),
    TOKEN = Symbol('notification-config');
  class ConfigModule {}
  Module({
    providers: [{ provide: TOKEN, useValue: first.config }],
    exports: [TOKEN],
  })(ConfigModule);
  const a = await Test.createTestingModule({
    imports: [
      NotificationDeliveryModule.registerPostgresAsync({
        imports: [ConfigModule],
        inject: [TOKEN],
        useFactory: async (config) => config,
      }),
    ],
  }).compile();
  const b = await compile(second.config);
  try {
    await a.get(NotificationDeliveryWorkerRuntime).runTurn(turn);
    assert.equal(first.calls.length, 1);
    assert.equal(second.calls.length, 0);
    await b.get(NotificationDeliveryWorkerRuntime).runTurn(turn);
    assert.equal(second.calls.length, 1);
    assert.notEqual(
      a.get(NotificationDeliveryService),
      b.get(NotificationDeliveryService),
    );
  } finally {
    await a.close();
    await b.close();
  }
});
test('binding factory rejection remains a compilation failure', async () => {
  await assert.rejects(
    Test.createTestingModule({
      imports: [
        NotificationDeliveryModule.registerPostgresAsync({
          useFactory: async () => {
            throw new Error('synthetic-config-failure');
          },
        }),
      ],
    }).compile(),
    /synthetic-config-failure/,
  );
});
