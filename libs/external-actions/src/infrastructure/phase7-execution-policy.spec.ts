import { Phase7ExecutionContentPolicy } from './phase7-execution-policy';

const EXECUTION_ID = '11111111-1111-1111-1111-111111111111';
const SNAPSHOT_ID = '22222222-2222-2222-2222-222222222222';
const ITEM_ID = '33333333-3333-3333-3333-333333333333';
const MEETING_ID = '44444444-4444-4444-4444-444444444444';
const DEPARTMENT_ID = '55555555-5555-5555-5555-555555555555';
const CONNECTION_ID = '66666666-6666-6666-6666-666666666666';
const ROUTE_ID = '77777777-7777-7777-7777-777777777777';

function identity() {
  return {
    executionId: EXECUTION_ID,
    snapshotId: SNAPSHOT_ID,
    itemId: ITEM_ID,
    itemVersion: 3,
    meetingId: MEETING_ID,
    departmentId: DEPARTMENT_ID,
    connectionId: CONNECTION_ID,
    routeId: ROUTE_ID,
    destination: 'github' as const,
    targetKey: 'org/repo',
    bodyRef: 'aabb',
    fingerprint: 'aabbcc',
  };
}

type Row = Record<string, unknown>;

function fakeRead(
  responses: readonly (readonly Row[])[],
): { $queryRaw(...args: unknown[]): Promise<readonly unknown[]> } {
  let index = 0;
  return {
    $queryRaw(
      query: TemplateStringsArray,
      ...values: readonly unknown[]
    ): Promise<readonly unknown[]> {
      void query;
      void values;
      const next = responses[index];
      index += 1;
      if (!next) throw new Error('unexpected query ' + String(index));
      return Promise.resolve(next);
    },
  };
}

describe('phase 7 execution content policy', () => {
  const meetingRow: Row = {
    id: MEETING_ID,
    kind: 'TECH',
    lifecycle: 'IN_PROGRESS',
    departmentId: DEPARTMENT_ID,
  };
  const departmentRow: Row = { id: DEPARTMENT_ID };
  const routeRow: Row = { id: ROUTE_ID };

  it('authorizes a live TECH meeting with an enabled matching route', async () => {
    const registry = { select: jest.fn(() => ({}) as unknown) };
    const policy = new Phase7ExecutionContentPolicy(registry);
    const read = fakeRead([[meetingRow], [departmentRow], [routeRow]]);
    await expect(policy.authorize(read, identity())).resolves.toBe(true);
    expect(registry.select).toHaveBeenCalledWith(identity());
  });

  it('refuses when no provider binding exists for the route', async () => {
    const policy = new Phase7ExecutionContentPolicy({ select: () => null });
    const read = fakeRead([]);
    await expect(policy.authorize(read, identity())).resolves.toBe(false);
  });

  it('refuses a cancelled or GENERAL meeting', async () => {
    const policy = new Phase7ExecutionContentPolicy({ select: () => ({}) });
    const read = fakeRead([
      [{ ...meetingRow, lifecycle: 'CANCELLED' }],
      [],
      [],
    ]);
    await expect(policy.authorize(read, identity())).resolves.toBe(false);
    const generalRead = fakeRead([
      [{ ...meetingRow, kind: 'GENERAL' }],
      [],
      [],
    ]);
    await expect(
      policy.authorize(generalRead, identity()),
    ).resolves.toBe(false);
  });

  it('refuses when the approved department no longer matches the meeting', async () => {
    const policy = new Phase7ExecutionContentPolicy({ select: () => ({}) });
    const read = fakeRead([
      [{ ...meetingRow, departmentId: '88888888-8888-8888-8888-888888888888' }],
      [departmentRow],
      [routeRow],
    ]);
    await expect(policy.authorize(read, identity())).resolves.toBe(false);
  });

  it('refuses a disabled or unknown route', async () => {
    const policy = new Phase7ExecutionContentPolicy({ select: () => ({}) });
    const read = fakeRead([[meetingRow], [departmentRow], []]);
    await expect(policy.authorize(read, identity())).resolves.toBe(false);
  });

  it('refuses malformed identities', async () => {
    const policy = new Phase7ExecutionContentPolicy({ select: () => ({}) });
    const read = fakeRead([]);
    await expect(
      policy.authorize(read, {
        ...identity(),
        itemVersion: Number.NaN,
      }),
    ).resolves.toBe(false);
    await expect(
      policy.authorize(read, { ...identity(), meetingId: 'not-a-uuid' }),
    ).resolves.toBe(false);
  });
});
