import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import {
  GatewayProvider,
  PaymentStatus,
  PurchaseStatus,
  TicketStatus,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import type { ExpirationReconciliationResult } from './payment-review-queue';
import {
  heartbeatId,
  heartbeatStatus,
  maxChecksPerTick,
  paymentReviewConfig,
  reviewReason,
  tickBudgetMs,
  tickLeaseMs,
} from './payment-review-policy';

const unresolvedStatuses: PaymentStatus[] = [
  PaymentStatus.CREATED,
  PaymentStatus.PENDING,
  PaymentStatus.PROCESSING,
  PaymentStatus.REJECTED,
  PaymentStatus.CANCELLED,
  PaymentStatus.EXPIRED,
];
const openPurchases: PurchaseStatus[] = [
  PurchaseStatus.RESERVED,
  PurchaseStatus.AWAITING_PAYMENT,
];

@Injectable()
export class PaymentReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
  ) {}

  async run() {
    const config = paymentReviewConfig();
    const start = new Date();
    if (!config.enabled || !config.startedAt || config.startedAt > start)
      throw new ServiceUnavailableException(
        'Reconsulta não habilitada neste ambiente.',
      );

    await this.prisma.paymentReviewHeartbeat.upsert({
      where: { id: heartbeatId },
      create: { id: heartbeatId },
      update: {},
    });
    const token = randomUUID();
    const claimed = await this.prisma.paymentReviewHeartbeat.updateMany({
      where: {
        id: heartbeatId,
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: start } }],
      },
      data: {
        leaseToken: token,
        leaseUntil: new Date(start.getTime() + tickLeaseMs),
        lastStartedAt: start,
      },
    });
    if (!claimed.count) return { busy: true, checked: 0 };

    try {
      await this.discover(start);
      const rows = await this.prisma.paymentExpirationReview.findMany({
        where: {
          state: { in: ['PENDING', 'MANUAL'] },
          nextCheckAt: { lte: start },
        },
        select: { paymentId: true, state: true, reason: true, attempts: true },
        take: maxChecksPerTick,
        orderBy: [{ nextCheckAt: 'asc' }, { paymentId: 'asc' }],
      });

      let checked = 0;
      for (const row of rows) {
        if (Date.now() - start.getTime() >= tickBudgetMs) break;
        let result: ExpirationReconciliationResult;
        try {
          result = await this.payments.reconcileExpirationPayment(
            row.paymentId,
          );
        } catch {
          // Consumer/provider exception text may contain private information.
          result = { outcome: 'RETRY', reason: 'GATEWAY_LOOKUP_FAILED' };
        }
        const now = new Date();
        const attempts = row.attempts + 1;
        const resolved = result.outcome === 'RESOLVED';
        const manual =
          !resolved &&
          (row.state === 'MANUAL' ||
            result.outcome === 'MANUAL' ||
            attempts >= config.maxAutomaticAttempts);
        const fallback =
          result.outcome === 'MANUAL'
            ? 'GATEWAY_REVIEW_REQUIRED'
            : 'GATEWAY_PENDING';
        // Keep known approval reasons visible through failed downstream checks.
        const stableReason =
          row.reason === 'APPROVED_WITHOUT_TICKET' ||
          row.reason === 'APPROVAL_WINDOW_UNCERTAIN';
        const reason = resolved
          ? row.reason
          : stableReason && result.outcome === 'RETRY'
            ? row.reason
            : reviewReason(result.reason, fallback);
        const retryMs = manual
          ? config.manualRecheckMs
          : Math.min(15, 2 ** Math.min(attempts - 1, 4)) * 60_000;
        const data = {
          state: resolved ? 'RESOLVED' : manual ? 'MANUAL' : 'PENDING',
          reason,
          attempts: { increment: 1 },
          lastCheckedAt: now,
          nextCheckAt: new Date(now.getTime() + retryMs),
          resolvedAt: resolved ? now : null,
        };
        // Webhooks can enqueue a more specific review while GET is in flight.
        // Don't overwrite that newer reason or put a newly MANUAL item back in
        // PENDING. Only our MANUAL path is allowed to update the same finding.
        await this.prisma.paymentExpirationReview.updateMany({
          where: {
            paymentId: row.paymentId,
            ...(result.outcome === 'MANUAL'
              ? {
                  reason: { in: [reason, row.reason] },
                  state: { not: 'RESOLVED' },
                }
              : { reason: row.reason, state: row.state }),
          },
          data,
        });
        checked += 1;
      }
      await this.finishRun(token, true);
      return { busy: false, checked };
    } catch {
      await this.finishRun(token, false);
      throw new ServiceUnavailableException(
        'A rodada de reconsulta não terminou.',
      );
    }
  }

  private async discover(now: Date) {
    const expired = await this.prisma.payment.findMany({
      where: {
        provider: GatewayProvider.MERCADO_PAGO,
        status: { in: unresolvedStatuses },
        expirationReview: { is: null },
        purchase: {
          status: { in: openPurchases },
          expiresAt: { lte: now },
          tickets: { some: { status: TicketStatus.RESERVED } },
        },
      },
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 20,
    });
    if (!expired.length) return;
    await this.prisma.paymentExpirationReview.createMany({
      data: expired.map(({ id }) => ({
        paymentId: id,
        reason: 'GATEWAY_PENDING',
        nextCheckAt: now,
      })),
      skipDuplicates: true,
    });
  }

  private async finishRun(token: string, completed: boolean) {
    const now = new Date();
    await this.prisma.paymentReviewHeartbeat.updateMany({
      where: { id: heartbeatId, leaseToken: token },
      data: {
        leaseToken: null,
        leaseUntil: null,
        ...(completed ? { lastCompletedAt: now } : { lastFailedAt: now }),
      },
    });
  }

  async overview(requestedPage: unknown) {
    const pageValue =
      typeof requestedPage === 'string' && /^\d{1,5}$/.test(requestedPage)
        ? Number(requestedPage)
        : 1;
    const page = Math.max(1, pageValue);
    const pageSize = 25;
    const config = paymentReviewConfig();
    const now = new Date();
    const manualCutoff = config.manualAlertMs
      ? new Date(now.getTime() - config.manualAlertMs)
      : null;
    const [record, pending, manual, overdue, items] = await Promise.all([
      this.prisma.paymentReviewHeartbeat.findUnique({
        where: { id: heartbeatId },
        select: {
          lastStartedAt: true,
          lastCompletedAt: true,
          lastFailedAt: true,
        },
      }),
      this.prisma.paymentExpirationReview.count({
        where: { state: 'PENDING' },
      }),
      this.prisma.paymentExpirationReview.count({ where: { state: 'MANUAL' } }),
      manualCutoff
        ? this.prisma.paymentExpirationReview.count({
            where: { state: 'MANUAL', createdAt: { lte: manualCutoff } },
          })
        : null,
      this.prisma.paymentExpirationReview.findMany({
        where: { state: 'MANUAL' },
        orderBy: [{ createdAt: 'asc' }, { paymentId: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          paymentId: true,
          reason: true,
          attempts: true,
          createdAt: true,
          lastCheckedAt: true,
          nextCheckAt: true,
          payment: {
            select: {
              purchaseId: true,
              purchase: {
                select: {
                  expiresAt: true,
                  _count: {
                    select: {
                      tickets: { where: { status: TicketStatus.RESERVED } },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    ]);
    return {
      heartbeat: {
        ...record,
        state: heartbeatStatus(config, record, now),
      },
      pending,
      manual,
      overdue,
      page,
      pageSize,
      items: items.map(({ payment, ...item }) => ({
        ...item,
        purchaseId: payment.purchaseId,
        expiresAt: payment.purchase.expiresAt,
        reservedTickets: payment.purchase._count.tickets,
        overdue: Boolean(manualCutoff && item.createdAt <= manualCutoff),
      })),
    };
  }
}
