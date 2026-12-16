import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Redirect,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';
import { AuthOriginGuard } from '../auth/guards/auth-origin.guard';
import { CalendarHttpService } from './calendar-http.service';

@Controller()
@UseGuards(AccessTokenGuard, AuthOriginGuard)
export class CalendarController {
  constructor(private readonly calendar: CalendarHttpService) {}

  @Get('calendar/connections')
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() actor: AuthenticatedUser) {
    return this.calendar.list(actor);
  }

  @Get('calendar/oauth/google/start')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Redirect(undefined, 302)
  async start(@CurrentUser() actor: AuthenticatedUser) {
    return { url: await this.calendar.start(actor) };
  }

  @Get('calendar/oauth/google/callback')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Redirect('/calendar/connections', 302)
  async callback(
    @CurrentUser() actor: AuthenticatedUser,
    @Query('state') state: unknown,
    @Query('code') code: unknown,
  ) {
    await this.calendar.callback(actor, state, code);
  }

  @Delete('calendar/connections/:id')
  @Header('Cache-Control', 'no-store')
  @HttpCode(204)
  disconnect(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.calendar.disconnect(actor, id, ifMatch);
  }

  @Post('calendar/connections/:id/sync')
  @Header('Cache-Control', 'no-store')
  @HttpCode(202)
  queue(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.calendar.queue(actor, id);
  }

  @Post('meetings/:id/calendar-binding')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  bind(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.calendar.bind(actor, id, body, ifMatch);
  }

  @Delete('meetings/:id/calendar-binding')
  @Header('Cache-Control', 'no-store')
  @HttpCode(204)
  unbind(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('if-match') ifMatch?: string,
  ) {
    return this.calendar.unbind(actor, id, ifMatch);
  }
}
