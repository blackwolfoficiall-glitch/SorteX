import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Patch,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { AdminPermission, UserRole } from '@prisma/client';
import { AdminPermissions } from '../auth/decorators/admin-permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { BlockedPaymentReportsService } from './blocked-payment-reports.service';

@Controller('admin/blocked-payment-reviews')
@Roles(UserRole.ADMIN)
@AdminPermissions(AdminPermission.FINANCE_READ)
export class AdminBlockedPaymentReportsController {
  constructor(private readonly reports: BlockedPaymentReportsService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Query() query: Record<string, unknown>) {
    return this.reports.list(query);
  }

  @Get('export.csv')
  @AdminPermissions(AdminPermission.FINANCE_READ, AdminPermission.FINANCE_WRITE)
  @Header('Cache-Control', 'private, no-store')
  async export(@Query() query: Record<string, unknown>) {
    return new StreamableFile(
      Buffer.from(await this.reports.export(query), 'utf-8'),
      {
        type: 'text/csv; charset=utf-8',
        disposition:
          'attachment; filename="pagamentos-em-analise-por-bloqueio.csv"',
      },
    );
  }

  @Get(':paymentId/history')
  @Header('Cache-Control', 'private, no-store')
  history(@Param('paymentId') paymentId: string) {
    return this.reports.history(paymentId);
  }

  @Patch(':paymentId')
  @AdminPermissions(AdminPermission.FINANCE_READ, AdminPermission.FINANCE_WRITE)
  @Header('Cache-Control', 'private, no-store')
  update(
    @Param('paymentId') paymentId: string,
    @Body() body: Record<string, unknown>,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.reports.update(paymentId, body ?? {}, actor);
  }
}

@Controller('payments/organizer/campaigns')
@Roles(UserRole.ORGANIZER)
export class OrganizerBlockedPaymentReportsController {
  constructor(private readonly reports: BlockedPaymentReportsService) {}

  @Get(':id/blocked-payment-reviews')
  @Header('Cache-Control', 'private, no-store')
  overview(
    @Param('id') id: string,
    @Query('page') page: unknown,
    @CurrentUser() owner: AuthenticatedUser,
  ) {
    return this.reports.organizer(id, owner.id, page);
  }
}
