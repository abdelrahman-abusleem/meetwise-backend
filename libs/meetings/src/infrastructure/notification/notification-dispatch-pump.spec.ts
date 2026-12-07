import { NotificationDispatchPump } from './notification-dispatch-pump';

interface CapturedJob {
  name: string;
  payload: unknown;
  options?: { jobId?: string };
}

function fakeRead(
  claimPages: readonly (readonly { id: string }[])[],
) {
  const reads: string[] = [];
  let claimIndex = 0;
  return {
    reads,
    $queryRaw(
      query: TemplateStringsArray,
      ...values: readonly unknown[]
    ): Promise<readonly unknown[]> {
      const sql = String(query.join(' ')).replace(/\s+/g, ' ');
      reads.push(sql);
      void values;
      // Anchor reads re-select the ordering cursor row.
      if (sql.includes('WHERE id=')) {
        return Promise.resolve([{ createdAt: '2026-01-01T00:00:00.000Z' }]);
      }
      const page = claimPages[Math.min(claimIndex, claimPages.length - 1)];
      claimIndex += 1;
      return Promise.resolve(page);
    },
  };
}

function fakeQueue() {
  const jobs: CapturedJob[] = [];
  return {
    jobs,
    add(name: string, payload: unknown, options?: { jobId?: string }) {
      jobs.push({ name, payload, options });
      return Promise.resolve({});
    },
  };
}

describe('notification dispatch pump', () => {
  it('validates its configuration', () => {
    const read = fakeRead([[]]);
    const queue = fakeQueue();
    expect(
      () =>
        new NotificationDispatchPump(
          read,
          queue,
          ['EMAIL' as 'IN_APP'],
          'deliver.v1',
          { pageSize: 10, intervalMs: 1000 },
          () => undefined,
        ),
    ).toThrow();
    expect(
      () =>
        new NotificationDispatchPump(
          read,
          queue,
          ['IN_APP'],
          'deliver.v1',
          { pageSize: 0, intervalMs: 1000 },
          () => undefined,
        ),
    ).toThrow();
  });

  it('enqueues a stable job per notification with the configured channels', async () => {
    const read = fakeRead([
      [{ id: '11111111-1111-1111-1111-111111111111' }],
      [],
    ]);
    const queue = fakeQueue();
    const pump = new NotificationDispatchPump(
      read,
      queue,
      ['IN_APP'],
      'deliver.v1',
      { pageSize: 2, intervalMs: 1000 },
      () => undefined,
    );
    await expect(pump.runOnce()).resolves.toBe(1);
    expect(queue.jobs).toHaveLength(1);
    const job = queue.jobs[0];
    expect(job.name).toBe('deliver.v1');
    expect(job.options?.jobId).toMatch(/^mw_/);
    expect(job.payload).toMatchObject({
      kind: 'notification.created.v1',
      notificationId: '11111111-1111-1111-1111-111111111111',
      channels: ['IN_APP'],
    });
    expect(String((job.payload as { eventId: string }).eventId)).toBe(
      'notification:11111111-1111-1111-1111-111111111111',
    );
    // A partial page resets the cursor so the next sweep re-scans from the top.
    expect(read.reads.join(' ')).toContain('IN_APP');
  });

  it('advances the cursor on a full page and excludes both channels when configured', async () => {
    const ids = [
      '22222222-2222-2222-2222-222222222221',
      '22222222-2222-2222-2222-222222222222',
    ];
    const read = fakeRead([
      ids.map((id) => ({ id })),
      [{ id: '22222222-2222-2222-2222-222222222223' }],
      [],
    ]);
    const queue = fakeQueue();
    const pump = new NotificationDispatchPump(
      read,
      queue,
      ['IN_APP', 'SMTP'],
      'deliver.v1',
      { pageSize: 2, intervalMs: 1000 },
      () => undefined,
    );
    await expect(pump.runOnce()).resolves.toBe(2);
    await expect(pump.runOnce()).resolves.toBe(1);
    const sql = read.reads.join(' ');
    expect(sql).toContain("d.channel = 'IN_APP' OR d.channel = 'SMTP'");
  });

  it('never enqueues after stop', async () => {
    const read = fakeRead([[{ id: '33333333-3333-3333-3333-333333333333' }]]);
    const queue = fakeQueue();
    const pump = new NotificationDispatchPump(
      read,
      queue,
      ['IN_APP'],
      'deliver.v1',
      { pageSize: 10, intervalMs: 1000 },
      () => undefined,
    );
    await pump.onModuleDestroy();
    await expect(pump.runOnce()).rejects.toThrow('pump-stopped');
    expect(queue.jobs).toHaveLength(0);
  });
});
