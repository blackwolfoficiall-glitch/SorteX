import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { hasAdPauseWorkerToken, readAdPauseConfig } from './ad-pause-policy';
import { CampaignAdPausesService } from './campaign-ad-pauses.service';

@Controller('sortex-ads/moderation-pauses')
@Roles(UserRole.ORGANIZER)
export class OrganizerAdPausesController {
  constructor(private readonly pauses: CampaignAdPausesService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.pauses.list(user.id);
  }
}

@Controller('ops/campaign-ad-pauses')
export class CampaignAdPauseWorkerController {
  constructor(private readonly pauses: CampaignAdPausesService) {}

  @Post('run')
  @Public()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  run(@Headers('x-sortex-worker-token') token: string | undefined) {
    const config = readAdPauseConfig();
    if (!config.enabled || !config.workerToken)
      throw new ServiceUnavailableException(
        'Pausa automática indisponível neste ambiente.',
      );
    if (!hasAdPauseWorkerToken(token, config.workerToken))
      throw new ForbiddenException();
    return this.pauses.run();
  }
}
