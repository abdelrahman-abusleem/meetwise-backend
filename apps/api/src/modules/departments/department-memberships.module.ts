import { Module } from '@nestjs/common';
import { DatabaseModule } from '@meetwise/infrastructure/database';
import { AuthModule } from '../auth/auth.module';
import { DepartmentMembershipsController } from './department-memberships.controller';
import { DepartmentMembershipsService } from './department-memberships.service';
import { DepartmentsDirectoryController } from './departments-directory.controller';
import { DepartmentsDirectoryService } from './departments-directory.service';
@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [
    DepartmentMembershipsController,
    DepartmentsDirectoryController,
  ],
  providers: [DepartmentMembershipsService, DepartmentsDirectoryService],
})
export class DepartmentMembershipsModule {}
