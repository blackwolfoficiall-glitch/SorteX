import {
  Controller,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  Post,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AdminPermission, UserRole } from '@prisma/client';
import { AdminPermissions } from '../auth/decorators/admin-permissions.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { hasWorkerToken, paymentReviewConfig } from './payment-review-policy';
import { PaymentReviewsService } from './payment-reviews.service';

@Controller('admin/payment-issues')
@Roles(UserRole.ADMIN)
@AdminPermissions(AdminPermission.FINANCE_READ)
export class AdminPaymentReviewsController {
  constructor(private readonly reviews: PaymentReviewsService) {}

  @Get('manual-quota-review')
  @Header('Cache-Control', 'private, no-store')
  overview(@Query('page') page?: string) {
    return this.reviews.overview(page);
  }
}

@Controller('ops/payment-expiry-reconciliation')
export class PaymentReviewWorkerController {
  constructor(private readonly reviews: PaymentReviewsService) {}

  @Post('run')
  @HttpCode(200)
  @Public()
  @Header('Cache-Control', 'no-store')
  run(@Headers('x-sortex-worker-token') token: string | undefined) {
    const config = paymentReviewConfig();
    if (!config.enabled)
      throw new ServiceUnavailableException(
        'Reconsulta não habilitada neste ambiente.',
      );
    if (!hasWorkerToken(token, config.token)) throw new ForbiddenException();
    return this.reviews.run();
  }
}
