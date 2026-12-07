export * from './database.module';
export * from './prisma.service';
export * from './sql-runner';

export {
  Prisma,
  SystemRole,
  DepartmentKind,
  DepartmentStatus,
  DepartmentRole,
} from '../../../../generated/prisma/client';
