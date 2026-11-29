import { Module } from '@nestjs/common';
import { PaymentsModule } from '../payments/payments.module';
import { PrismaModule } from '../prisma/prisma.module';
import {
  AdminPaymentReviewsController,
  PaymentReviewWorkerController,
} from './payment-reviews.controller';
import { PaymentReviewsService } from './payment-reviews.service';

@Module({
  imports: [PrismaModule, PaymentsModule],
  controllers: [AdminPaymentReviewsController, PaymentReviewWorkerController],
  providers: [PaymentReviewsService],
})
export class PaymentReviewsModule {}
