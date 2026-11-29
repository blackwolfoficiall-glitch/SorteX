import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { hash } from 'bcrypt';
import request from 'supertest';
import { createApplication } from '../src/application';
import { heartbeatId } from '../src/payment-reviews/payment-review-policy';
import { PaymentsService } from '../src/payments/payments.service';
import { PrismaService } from '../src/prisma/prisma.service';

const database = process.env.SORTEX_PAYMENT_REVIEWS_TEST_DATABASE_URL;
if (database) {
  const parsed = new URL(database);
  if (
    parsed.protocol !== 'postgresql:' ||
    parsed.hostname !== '127.0.0.1' ||
    !/^\/sortex_payment_review_test_[a-z0-9_]+$/.test(parsed.pathname) ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      'Use um PostgreSQL descartável sortex_payment_review_test_* em 127.0.0.1.',
    );
  }
}

const isolated = database ? describe : describe.skip;
isolated('Payment reviews: loopback HTTP + disposable PostgreSQL', () => {
  jest.setTimeout(30_000);
  let app: INestApplication;
  let prisma: PrismaService;
  let admin: string;
  let buyer: string;
  let purchaseId: string;
  let paymentId: string;
  let lookupSpy: jest.SpyInstance;
  const previousEnv = process.env;
  const workerSecret = randomBytes(32).toString('hex');
  const runPath = '/ops/payment-expiry-reconciliation/run';
  const adminPath = '/admin/payment-issues/manual-quota-review';
  const server = () => request(app.getHttpServer() as Server);

  beforeAll(async () => {
    process.env = {
      ...previousEnv,
      DATABASE_URL: database!,
      APP_ENV: 'staging',
      PAYMENT_ENV: 'sandbox',
      FEATURE_REAL_PAYMENTS: 'false',
      INTEGRATIONS_MODE: 'sandbox',
      EMAIL_DELIVERY_MODE: 'disabled',
      UPLOADS_DISABLED: 'true',
      MERCADO_PAGO_ACCESS_TOKEN: '',
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
      JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
      SORTEX_PAYMENT_EXPIRY_WORKER_ENABLED: 'true',
      SORTEX_PAYMENT_EXPIRY_WORKER_TOKEN: workerSecret,
      SORTEX_PAYMENT_EXPIRY_MONITORING_START_AT: new Date(
        Date.now() - 240_000,
      ).toISOString(),
      SORTEX_PAYMENT_EXPIRY_HEARTBEAT_SECONDS: '180',
      SORTEX_PAYMENT_EXPIRY_AUTO_ATTEMPTS: '1',
      SORTEX_PAYMENT_EXPIRY_MANUAL_RECHECK_MINUTES: '15',
      SORTEX_PAYMENT_EXPIRY_MANUAL_ALERT_MINUTES: '1',
    };
    app = await createApplication();
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    if (await prisma.user.count()) throw new Error('Database must be empty.');
    // Only the external read is simulated; worker, route guards, queue, and
    // batimento all use the actual app and disposable database.
    lookupSpy = jest
      .spyOn(app.get(PaymentsService), 'reconcileExpirationPayment')
      .mockRejectedValue(new Error('falha simulada de consulta'));

    const password = randomBytes(16).toString('hex');
    const digest = await hash(password, 4);
    const [buyerRecord, owner, operator] = await Promise.all([
      prisma.user.create({
        data: {
          email: 'buyer@example.test',
          name: 'Comprador sintético',
          password: digest,
          role: 'BUYER',
          verified: true,
        },
      }),
      prisma.user.create({
        data: {
          email: 'owner@example.test',
          name: 'Organizador sintético',
          password: digest,
          role: 'ORGANIZER',
          verified: true,
        },
      }),
      prisma.user.create({
        data: {
          email: 'reviewer@example.test',
          name: 'Operador sintético',
          password: digest,
          role: 'ADMIN',
          adminTeamRole: 'FINANCE',
          adminPermissions: ['FINANCE_READ'],
          verified: true,
        },
      }),
    ]);
    async function login(email: string) {
      const result = await server()
        .post('/auth/login')
        .send({ email, password })
        .expect(201);
      return (result.body as { accessToken: string }).accessToken;
    }
    [buyer, admin] = await Promise.all([
      login(buyerRecord.email),
      login(operator.email),
    ]);

    const campaign = await prisma.campaign.create({
      data: {
        title: 'Campanha sintética',
        slug: randomUUID(),
        organizerId: owner.id,
        reservedNumbers: 1,
      },
    });
    const expiresAt = new Date(Date.now() - 60_000);
    const purchase = await prisma.purchase.create({
      data: {
        buyerId: buyerRecord.id,
        campaignId: campaign.id,
        status: 'AWAITING_PAYMENT',
        expiresAt,
        selectionMode: 'MANUAL',
        quantity: 1,
        unitPrice: 10,
        subtotal: 10,
        total: 10,
      },
    });
    purchaseId = purchase.id;
    await prisma.ticket.create({
      data: {
        buyerId: buyerRecord.id,
        campaignId: campaign.id,
        purchaseId,
        number: 1,
        status: 'RESERVED',
        reservedUntil: expiresAt,
      },
    });
    const payment = await prisma.payment.create({
      data: {
        buyerId: buyerRecord.id,
        campaignId: campaign.id,
        purchaseId,
        organizerId: owner.id,
        externalReference: randomUUID(),
        provider: 'MERCADO_PAGO',
        providerPaymentId: 'ORD_TEST',
        currency: 'BRL',
        method: 'PIX',
        status: 'PENDING',
        amount: 10,
        netAmount: 10,
        pixCopyPaste: 'synthetic-qr-that-must-not-be-revealed',
      },
    });
    paymentId = payment.id;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    try {
      await app?.close();
      await prisma?.$disconnect();
    } finally {
      process.env = previousEnv;
    }
  });

  it('reports a missing heartbeat without ticking and keeps the worker and operator channels separate', async () => {
    await server().post(runPath).expect(403);
    await server().get(adminPath).expect(401);
    await server().get(adminPath).auth(buyer, { type: 'bearer' }).expect(403);
    const status = await server()
      .get(adminPath)
      .auth(admin, { type: 'bearer' })
      .expect(200)
      .expect('Cache-Control', 'private, no-store');
    expect(status.body.heartbeat.state).toBe('STOPPED');
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(await prisma.paymentReviewHeartbeat.count()).toBe(0);
  });

  it('records a failing gateway lookup for manual review without making reserved tickets sellable', async () => {
    await server()
      .post(runPath)
      .set('x-sortex-worker-token', workerSecret)
      .expect(200);
    expect(lookupSpy).toHaveBeenCalledTimes(1);
    const stored = await prisma.paymentExpirationReview.findUniqueOrThrow({
      where: { paymentId },
    });
    expect(stored).toMatchObject({
      state: 'MANUAL',
      reason: 'GATEWAY_LOOKUP_FAILED',
      attempts: 1,
      resolvedAt: null,
    });
    expect(stored.nextCheckAt.getTime()).toBeGreaterThan(Date.now());
    expect(
      await prisma.ticket.count({ where: { purchaseId, status: 'RESERVED' } }),
    ).toBe(1);
    expect(
      await prisma.purchase.findUnique({ where: { id: purchaseId } }),
    ).toMatchObject({ status: 'AWAITING_PAYMENT' });

    await prisma.paymentExpirationReview.update({
      where: { paymentId },
      data: { createdAt: new Date(Date.now() - 120_000) },
    });
    const status = await server()
      .get(adminPath)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(status.body).toMatchObject({
      heartbeat: { state: 'HEALTHY' },
      manual: 1,
      overdue: 1,
      items: [{ purchaseId, reservedTickets: 1, overdue: true }],
    });
    expect(JSON.stringify(status.body)).not.toContain(
      'synthetic-qr-that-must-not-be-revealed',
    );
    expect(JSON.stringify(status.body)).not.toContain('buyer@example.test');
  });

  it('alerts when the persisted heartbeat becomes stale and clears on a completed empty tick', async () => {
    await prisma.paymentReviewHeartbeat.update({
      where: { id: heartbeatId },
      data: {
        lastStartedAt: new Date(Date.now() - 200_000),
        lastCompletedAt: new Date(Date.now() - 199_000),
      },
    });
    const read = () =>
      server().get(adminPath).auth(admin, { type: 'bearer' }).expect(200);
    expect((await read()).body.heartbeat.state).toBe('STOPPED');
    lookupSpy.mockClear();
    await server()
      .post(runPath)
      .set('x-sortex-worker-token', workerSecret)
      .expect(200)
      .expect({ busy: false, checked: 0 });
    expect(lookupSpy).not.toHaveBeenCalled();
    expect((await read()).body.heartbeat.state).toBe('HEALTHY');
  });
});
