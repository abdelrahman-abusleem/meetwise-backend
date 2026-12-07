import type { PrismaService } from './prisma.service';

export interface MeetwiseSqlClient {
  $queryRaw(
    query: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<readonly unknown[]>;
  $executeRaw(
    query: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<number>;
}

export interface MeetwiseSqlRunner extends MeetwiseSqlClient {
  $transaction<T>(work: (client: MeetwiseSqlClient) => Promise<T>): Promise<T>;
}

type RawCapable = {
  $queryRaw(
    query: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<unknown>;
  $executeRaw(
    query: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<number>;
};

function client(target: RawCapable): MeetwiseSqlClient {
  return Object.freeze({
    async $queryRaw(
      query: TemplateStringsArray,
      ...values: readonly unknown[]
    ) {
      return (await target.$queryRaw(query, ...values)) as readonly unknown[];
    },
    async $executeRaw(
      query: TemplateStringsArray,
      ...values: readonly unknown[]
    ) {
      return target.$executeRaw(query, ...values);
    },
  });
}

// Narrow adapter at the Prisma boundary. Application and domain ports stay
// independent of Prisma's generated types; only this module knows the client.
export function createPrismaSqlRunner(
  prisma: PrismaService,
): MeetwiseSqlRunner {
  const root = prisma as unknown as RawCapable;
  return Object.freeze({
    async $queryRaw(
      query: TemplateStringsArray,
      ...values: readonly unknown[]
    ) {
      return client(root).$queryRaw(query, ...values);
    },
    async $executeRaw(
      query: TemplateStringsArray,
      ...values: readonly unknown[]
    ) {
      return client(root).$executeRaw(query, ...values);
    },
    async $transaction<T>(
      work: (client: MeetwiseSqlClient) => Promise<T>,
    ): Promise<T> {
      return prisma.$transaction(async (tx) =>
        work(client(tx as unknown as RawCapable)),
      );
    },
  });
}
