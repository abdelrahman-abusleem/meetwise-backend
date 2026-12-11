import {
  BadRequestException,
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ProtectedAnalysisInventory } from '../../../../../libs/meetings/src/infrastructure/analysis/protected-analysis-inventory';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';
const context = (actor: AuthenticatedUser) => ({
  actorId: actor.id,
  familyId: actor.familyId,
  tokenVersion: actor.tokenVersion,
});
@Controller()
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class ProtectedAnalysisInventoryController {
  constructor(private readonly inventory: ProtectedAnalysisInventory) {}
  @Get('analysis-runs/:runId')
  @Header('Cache-Control', 'no-store')
  run(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('runId', new ParseUUIDPipe()) runId: string,
  ) {
    return this.safe(() => this.inventory.run(context(actor), runId));
  }
  @Get('meetings/:meetingId/analysis-items')
  @Header('Cache-Control', 'no-store')
  items(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (
      Object.keys(query).some(
        (key) => !['limit', 'cursor', 'runId'].includes(key),
      )
    )
      throw new BadRequestException();
    return this.safe(() =>
      this.inventory.items(context(actor), meetingId, query),
    );
  }
  @Get('analysis-items/:itemId')
  @Header('Cache-Control', 'no-store')
  detail(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('itemId', new ParseUUIDPipe()) itemId: string,
  ) {
    return this.safe(() => this.inventory.detail(context(actor), itemId));
  }
  private async safe<T>(work: () => Promise<T | null>) {
    try {
      const result = await work();
      if (result === null) throw new NotFoundException();
      return result;
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      if (
        error instanceof SyntaxError ||
        error instanceof RangeError ||
        (error instanceof Error &&
          error.message === 'analysis-inventory-request-invalid')
      )
        throw new BadRequestException();
      throw new ServiceUnavailableException('Analysis service unavailable');
    }
  }
}
