import { CampaignAdPausesModule } from '../campaign-ad-pauses/campaign-ad-pauses.module';
import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { AdminController } from './admin.controller';
import { AdminInvitationController } from './admin-invitation.controller';
import { AdminService } from './admin.service';
import { PlatformSettingsService } from './platform-settings.service';
@Module({
  imports: [PrismaModule, CampaignAdPausesModule],
  controllers: [AdminController, AdminInvitationController],
  providers: [AdminService, PlatformSettingsService],
  exports: [PlatformSettingsService],
})
export class AdminModule {}
