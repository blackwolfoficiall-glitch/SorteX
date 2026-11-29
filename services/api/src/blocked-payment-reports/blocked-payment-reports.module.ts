import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import {
  AdminBlockedPaymentReportsController,
  OrganizerBlockedPaymentReportsController,
} from './blocked-payment-reports.controller';
import { BlockedPaymentReportsService } from './blocked-payment-reports.service';

@Module({
  imports: [PrismaModule],
  controllers: [
    AdminBlockedPaymentReportsController,
    OrganizerBlockedPaymentReportsController,
  ],
  providers: [BlockedPaymentReportsService],
})
export class BlockedPaymentReportsModule {}
