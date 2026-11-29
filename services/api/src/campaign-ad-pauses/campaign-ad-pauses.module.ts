import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import {
  CampaignAdPauseWorkerController,
  OrganizerAdPausesController,
} from './campaign-ad-pauses.controller';
import { CampaignAdPausesService } from './campaign-ad-pauses.service';
import { MetaExactAdPause } from './meta-exact-ad-pause';

@Module({
  imports: [PrismaModule],
  controllers: [CampaignAdPauseWorkerController, OrganizerAdPausesController],
  providers: [CampaignAdPausesService, MetaExactAdPause],
  exports: [CampaignAdPausesService],
})
export class CampaignAdPausesModule {}
