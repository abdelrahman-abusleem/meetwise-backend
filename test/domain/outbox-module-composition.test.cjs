const test = require('node:test'),
  assert = require('node:assert/strict');
const { Test } = require('@nestjs/testing'),
  { Module } = require('@nestjs/common');
const {
  OutboxDispatchModule,
} = require('../../libs/meetings/src/infrastructure/nest/outbox-dispatch.module.ts');
const {
  OutboxDispatchService,
} = require('../../libs/meetings/src/application/outbox-dispatch.service.ts');
const {
  queueJobId,
} = require('../../libs/meetings/src/infrastructure/queue/queue-job-id.ts');
const ID = '11111111-1111-4111-8111-111111111111',
  MEETING = '22222222-2222-4222-8222-222222222222';
const turn = {
  batchLimit: 1,
  leaseSeconds: 20,
  dispatchedAt: '2026-11-04T00:01:00Z',
};
function fixture({ failFirst = false, markRefused = false } = {}) {
  let depth = 0,
    marked = false,
    fail = failFirst,
    token;
  const calls = [];
  const client = {
    $queryRaw: async (strings, ...values) => {
      const sql = strings.join('?');
      calls.push({ kind: 'query', sql, values, depth });
      assert.equal(depth, 1);
      if (sql.includes('WITH due AS')) {
        token = values[1];
        return marked
          ? []
          : [
              {
                id: ID,
                aggregateType: 'Meeting',
                aggregateId: MEETING,
                eventType: 'meeting.created.v1',
                eventVersion: 1,
                aggregateVersion: 0,
                payloadJsonSafe: JSON.stringify({ meetingId: MEETING }),
                attempts: 1,
                createdAt: new Date('2026-11-04T00:00:00Z'),
                claimToken: token,
                correlationId: null,
                causationId: null,
              },
            ];
      }
      assert.match(sql, /SELECT id FROM outbox_events/);
      return [{ id: ID }];
    },
    $executeRaw: async (strings, ...values) => {
      calls.push({ kind: 'mark', sql: strings.join('?'), values, depth });
      assert.equal(depth, 1);
      assert.equal(values[2], token);
      assert.ok(calls.some((c) => c.kind === 'publish'));
      if (markRefused) return 0;
      marked = true;
      return 1;
    },
  };
  const runner = {
    ...client,
    $transaction: async (work) => {
      assert.equal(depth, 0);
      depth++;
      try {
        return await work(client);
      } finally {
        depth--;
      }
    },
  };
  const queue = {
    add: async (name, data, options) => {
      assert.equal(depth, 0, 'queue publish must be outside SQL transaction');
      calls.push({ kind: 'publish', name, data, options });
      if (fail) {
        fail = false;
        throw new Error('synthetic-private-transport-cause');
      }
      return { id: options.jobId };
    },
  };
  return { config: { runner, queue, jobName: 'explicit-test-task' }, calls };
}
async function compile(config) {
  return Test.createTestingModule({
    imports: [
      OutboxDispatchModule.registerAsync({ useFactory: async () => config }),
    ],
  }).compile();
}
test('compile and init resolve the actual service without SQL, queue, env or automatic dispatch', async () => {
  const f = fixture(),
    module = await compile(f.config);
  try {
    await module.init();
    assert.ok(
      module.get(OutboxDispatchService) instanceof OutboxDispatchService,
    );
    assert.equal(f.calls.length, 0);
  } finally {
    await module.close();
  }
});
for (const [name, change] of [
  ['undefined', () => undefined],
  ['null', () => null],
  ['empty', () => ({})],
  ['missing SQL runner', (c) => ({ ...c, runner: null })],
  ['incomplete SQL runner', (c) => ({ ...c, runner: { $transaction() {} } })],
  ['missing queue', (c) => ({ ...c, queue: null })],
  ['missing queue add', (c) => ({ ...c, queue: {} })],
  ['missing job name', (c) => ({ ...c, jobName: undefined })],
  ['blank job name', (c) => ({ ...c, jobName: ' ' })],
])
  test(`binding ${name} fails closed without IO`, async () => {
    const f = fixture();
    await assert.rejects(
      compile(change(f.config)),
      /outbox-(?:composition|postgres|publisher)-.*required/,
    );
    assert.equal(f.calls.length, 0);
  });
test('actual DI graph claims, publishes ID-only envelope outside transaction and marks afterward', async () => {
  const f = fixture(),
    module = await compile(f.config);
  try {
    const service = module.get(OutboxDispatchService),
      result = await service.dispatchDueTurn(turn);
    assert.equal(result.kind, 'DISPATCH_TURN');
    assert.equal(result.dispatched, 1);
    const publish = f.calls.find((c) => c.kind === 'publish');
    assert.equal(publish.name, f.config.jobName);
    assert.deepEqual(publish.data.payload, { meetingId: MEETING });
    assert.equal(publish.data.eventId, ID);
    assert.equal(Object.hasOwn(publish.data, 'claimToken'), false);
    assert.deepEqual(publish.options, { jobId: queueJobId(ID) });
    assert.ok(
      f.calls.findIndex((c) => c.kind === 'publish') <
        f.calls.findIndex((c) => c.kind === 'mark'),
    );
    assert.equal((await service.dispatchDueTurn(turn)).kind, 'IDLE');
    assert.equal(f.calls.filter((c) => c.kind === 'publish').length, 1);
  } finally {
    await module.close();
  }
});
test('queue refusal leaves row unmarked; explicit next turn may redrive recording model', async () => {
  const f = fixture({ failFirst: true }),
    module = await compile(f.config);
  try {
    const service = module.get(OutboxDispatchService),
      first = await service.dispatchDueTurn(turn);
    assert.equal(first.publishFailed, 1);
    assert.equal(first.dispatched, 0);
    assert.equal(f.calls.filter((c) => c.kind === 'mark').length, 0);
    assert.ok(
      !JSON.stringify(first).includes('synthetic-private-transport-cause'),
    );
    const next = await service.dispatchDueTurn(turn);
    assert.equal(next.dispatched, 1);
    assert.equal(f.calls.filter((c) => c.kind === 'publish').length, 2);
  } finally {
    await module.close();
  }
});
test('mark CAS refusal cannot become a dispatched success', async () => {
  const f = fixture({ markRefused: true }),
    module = await compile(f.config);
  try {
    const result = await module
      .get(OutboxDispatchService)
      .dispatchDueTurn(turn);
    assert.equal(result.dispatched, 0);
    assert.equal(result.markRefused, 1);
  } finally {
    await module.close();
  }
});
test('invalid operator turn refuses before IO without inventing quantity defaults', async () => {
  const f = fixture(),
    module = await compile(f.config);
  try {
    assert.equal(
      (
        await module
          .get(OutboxDispatchService)
          .dispatchDueTurn({ ...turn, leaseSeconds: 0 })
      ).kind,
      'REFUSED',
    );
    assert.equal(f.calls.length, 0);
  } finally {
    await module.close();
  }
});
test('imported async binding tokens are resolved by Nest', async () => {
  const f = fixture(),
    TOKEN = Symbol('test-outbox-binding');
  class InputModule {}
  Module({
    providers: [{ provide: TOKEN, useValue: f.config }],
    exports: [TOKEN],
  })(InputModule);
  const module = await Test.createTestingModule({
    imports: [
      OutboxDispatchModule.registerAsync({
        imports: [InputModule],
        inject: [TOKEN],
        useFactory: async (config) => config,
      }),
    ],
  }).compile();
  try {
    assert.equal(f.calls.length, 0);
    assert.equal(
      (await module.get(OutboxDispatchService).dispatchDueTurn(turn))
        .dispatched,
      1,
    );
  } finally {
    await module.close();
  }
});
test('independent registrations keep their runner and queue isolated', async () => {
  const first = fixture(),
    second = fixture();
  const a = await compile(first.config),
    b = await compile({ ...second.config, jobName: 'other-explicit-task' });
  try {
    await a.get(OutboxDispatchService).dispatchDueTurn(turn);
    assert.equal(second.calls.length, 0);
    await b.get(OutboxDispatchService).dispatchDueTurn(turn);
    assert.equal(first.calls.filter((c) => c.kind === 'publish').length, 1);
    assert.equal(
      second.calls.find((c) => c.kind === 'publish').name,
      'other-explicit-task',
    );
  } finally {
    await a.close();
    await b.close();
  }
});
test('two importing features in the same Nest container receive separate configured services', async () => {
  const first = fixture(),
    second = fixture(),
    A = Symbol('outbox-a'),
    B = Symbol('outbox-b');
  class FeatureA {}
  class FeatureB {}
  Module({
    imports: [
      OutboxDispatchModule.registerAsync({ useFactory: () => first.config }),
    ],
    providers: [
      {
        provide: A,
        inject: [OutboxDispatchService],
        useFactory: (service) => service,
      },
    ],
    exports: [A],
  })(FeatureA);
  Module({
    imports: [
      OutboxDispatchModule.registerAsync({ useFactory: () => second.config }),
    ],
    providers: [
      {
        provide: B,
        inject: [OutboxDispatchService],
        useFactory: (service) => service,
      },
    ],
    exports: [B],
  })(FeatureB);
  const module = await Test.createTestingModule({
    imports: [FeatureA, FeatureB],
  }).compile();
  try {
    assert.notEqual(module.get(A), module.get(B));
    await module.get(A).dispatchDueTurn(turn);
    assert.equal(second.calls.length, 0);
    await module.get(B).dispatchDueTurn(turn);
    assert.equal(second.calls.filter((c) => c.kind === 'publish').length, 1);
  } finally {
    await module.close();
  }
});

const { OutboxDispatchPump } = require('../../libs/meetings/src/infrastructure/nest/outbox-dispatch-pump.ts');
const pumpConfig = { batchLimit: 1, leaseSeconds: 20, intervalMs: 60000 };

test('explicit dispatch binding starts the actual outbox module lifecycle', async () => {
  const f = fixture();
  const module = await compile({ ...f.config, dispatch: pumpConfig });
  try {
    assert.equal(f.calls.length, 0);
    const pump = module.get(OutboxDispatchPump);
    assert.ok(pump instanceof OutboxDispatchPump);
    await module.init();
    await pump.runOnce();
    assert.equal(f.calls.filter((c) => c.kind === 'publish').length, 1);
    assert.equal(f.calls.filter((c) => c.kind === 'mark').length, 1);
    await module.close();
    await assert.rejects(pump.runOnce(), /outbox-pump-stopped/);
  } finally {
    await module.close();
  }
});

test('invalid explicitly supplied scheduling refuses before any IO', async () => {
  for (const dispatch of [null, {}, {...pumpConfig, batchLimit: 0}, {...pumpConfig, leaseSeconds: 0}, {...pumpConfig, intervalMs: 0}]) {
    const f = fixture();
    await assert.rejects(compile({...f.config, dispatch}), /outbox-pump-config-invalid/);
    assert.equal(f.calls.length, 0);
  }
});

test('pump coalesces turns, drains in-flight work and refuses post-shutdown work', async () => {
  let calls = 0, release, stopped = false;
  const idle = { kind: 'IDLE', claimToken: ID, claimedCount: 0 };
  const pump = new OutboxDispatchPump({
    async dispatchDueTurn(fact) {
      calls++;
      assert.equal(fact.batchLimit, 1);
      assert.equal(fact.leaseSeconds, 20);
      assert.equal(new Date(fact.dispatchedAt).toISOString(), fact.dispatchedAt);
      await new Promise(resolve => { release = resolve; });
      return idle;
    },
  }, pumpConfig, () => {});
  pump.onModuleInit();
  pump.onModuleInit();
  const turn = pump.runOnce();
  assert.equal(turn, pump.runOnce());
  await Promise.resolve();
  assert.equal(calls, 1);
  const closing = pump.onModuleDestroy().then(() => { stopped = true; });
  await assert.rejects(pump.runOnce(), /outbox-pump-stopped/);
  pump.onModuleInit();
  assert.equal(stopped, false);
  release();
  assert.deepEqual(await turn, idle);
  await closing;
  assert.equal(stopped, true);
  assert.equal(calls, 1);
});

test('pump reports refused or partially failed turns without exposing causes', async () => {
  for (const outcome of [
    { kind: 'REFUSED' },
    { kind: 'DISPATCH_TURN', publishFailed: 1, markRefused: 0 },
    { kind: 'DISPATCH_TURN', publishFailed: 0, markRefused: 1 },
    null,
  ]) {
    let reports = 0;
    const pump = new OutboxDispatchPump({
      async dispatchDueTurn() {
        if (!outcome) throw Error('synthetic-private-cause');
        return outcome;
      },
    }, pumpConfig, (...args) => {
      assert.deepEqual(args, []);
      reports++;
    });
    pump.onModuleInit();
    await pump.runOnce().catch(() => {});
    await Promise.resolve();
    await pump.onModuleDestroy();
    assert.equal(reports, 1);
  }
});
