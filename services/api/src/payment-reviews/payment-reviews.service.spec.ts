import { AdminPermission, UserRole } from '@prisma/client';
import { ADMIN_PERMISSIONS_KEY } from '../auth/decorators/admin-permissions.decorator';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import {
  AdminPaymentReviewsController,
  PaymentReviewWorkerController,
} from './payment-reviews.controller';
import { PaymentReviewsService } from './payment-reviews.service';

const now = new Date('2026-11-29T11:00:00Z');
const fixtureToken = 'synthetic-worker-token-for-tests-only';

function fixture() {
  const prisma = {
    payment: { findMany: jest.fn().mockResolvedValue([{ id: 'payment-1' }]) },
    paymentReviewHeartbeat: {
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    paymentExpirationReview: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
  };
  const payments = { reconcileExpirationPayment: jest.fn() };
  return {
    prisma,
    payments,
    service: new PaymentReviewsService(prisma as never, payments as never),
  };
}

describe('payment review service', () => {
  const env = process.env;
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(now);
    process.env = {
      ...env,
      SORTEX_PAYMENT_EXPIRY_WORKER_ENABLED: 'true',
      SORTEX_PAYMENT_EXPIRY_WORKER_TOKEN: fixtureToken,
      SORTEX_PAYMENT_EXPIRY_MONITORING_START_AT: now.toISOString(),
      APP_ENV: 'staging',
      PAYMENT_ENV: 'sandbox',
      FEATURE_REAL_PAYMENTS: 'false',
    };
  });
  afterEach(() => {
    jest.useRealTimers();
    process.env = env;
  });

  it('discovers expired reservations and moves failed lookup to manual on the last attempt', async () => {
    const { service, prisma, payments } = fixture();
    prisma.paymentExpirationReview.findMany.mockResolvedValueOnce([
      {
        paymentId: 'payment-1',
        state: 'PENDING',
        reason: 'GATEWAY_PENDING',
        attempts: 2,
      },
    ]);
    payments.reconcileExpirationPayment.mockRejectedValue(
      new Error('provider says unavailable'),
    );
    await expect(service.run()).resolves.toEqual({ busy: false, checked: 1 });
    expect(prisma.paymentExpirationReview.createMany).toHaveBeenCalledWith({
      data: [
        { paymentId: 'payment-1', reason: 'GATEWAY_PENDING', nextCheckAt: now },
      ],
      skipDuplicates: true,
    });
    expect(payments.reconcileExpirationPayment).toHaveBeenCalledWith(
      'payment-1',
    );
    expect(prisma.paymentExpirationReview.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          state: 'MANUAL',
          reason: 'GATEWAY_LOOKUP_FAILED',
          attempts: { increment: 1 },
          nextCheckAt: new Date(now.getTime() + 15 * 60_000),
          resolvedAt: null,
        }),
      }),
    );
    // Item failure is separate from scheduler failure; no release operation is performed.
    expect(prisma.paymentReviewHeartbeat.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastCompletedAt: now }),
      }),
    );
  });

  it('avoids overlapping provider calls when another worker has the lease', async () => {
    const { service, prisma, payments } = fixture();
    prisma.paymentReviewHeartbeat.updateMany.mockResolvedValueOnce({
      count: 0,
    });
    await expect(service.run()).resolves.toEqual({ busy: true, checked: 0 });
    expect(payments.reconcileExpirationPayment).not.toHaveBeenCalled();
  });

  it('stores completion of a batch with no payable reservations', async () => {
    const { service, prisma } = fixture();
    prisma.payment.findMany.mockResolvedValueOnce([]);
    await expect(service.run()).resolves.toEqual({ busy: false, checked: 0 });
    expect(prisma.paymentReviewHeartbeat.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          lastCompletedAt: now,
          leaseToken: null,
        }),
      }),
    );
  });

  it('reports an overdue heartbeat to the operator without running a tick', async () => {
    const { service, prisma, payments } = fixture();
    jest.setSystemTime(new Date(now.getTime() + 180_000));
    await expect(service.overview('1')).resolves.toMatchObject({
      heartbeat: { state: 'STOPPED' },
    });
    expect(payments.reconcileExpirationPayment).not.toHaveBeenCalled();
    expect(prisma.paymentReviewHeartbeat.upsert).not.toHaveBeenCalled();
  });

  it('counts old manual cases only with a configured age threshold', async () => {
    const { service, prisma } = fixture();
    delete process.env.SORTEX_PAYMENT_EXPIRY_MANUAL_ALERT_MINUTES;
    await expect(service.overview('1')).resolves.toMatchObject({
      overdue: null,
    });
    process.env.SORTEX_PAYMENT_EXPIRY_MANUAL_ALERT_MINUTES = '30';
    prisma.paymentExpirationReview.count
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(4)
      .mockResolvedValueOnce(2);
    await expect(service.overview('1')).resolves.toMatchObject({
      manual: 4,
      overdue: 2,
    });
    expect(prisma.paymentExpirationReview.count).toHaveBeenLastCalledWith({
      where: {
        state: 'MANUAL',
        createdAt: { lte: new Date(now.getTime() - 30 * 60_000) },
      },
    });
  });

  it('does not invoke the service when token is missing or opt-in is absent', () => {
    const { service } = fixture();
    const controller = new PaymentReviewWorkerController(service);
    const run = jest.spyOn(service, 'run');
    expect(() => controller.run(undefined)).toThrow();
    process.env.SORTEX_PAYMENT_EXPIRY_WORKER_ENABLED = 'false';
    expect(() => controller.run(fixtureToken)).toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it('requires an administrative role and finance read permission for reporting', () => {
    expect(
      Reflect.getMetadata(ROLES_KEY, AdminPaymentReviewsController),
    ).toEqual([UserRole.ADMIN]);
    expect(
      Reflect.getMetadata(ADMIN_PERMISSIONS_KEY, AdminPaymentReviewsController),
    ).toEqual([AdminPermission.FINANCE_READ]);
  });
});
