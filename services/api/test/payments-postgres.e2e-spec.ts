import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Order } from 'mercadopago';
import { hash } from 'bcrypt';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

const isolatedUrl = process.env.SORTEX_PAYMENTS_TEST_DATABASE_URL;
if (isolatedUrl) {
  const url = new URL(isolatedUrl);
  if (
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    !/^\/sortex_payments_test_[a-z0-9_]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Use um PostgreSQL descartável sortex_payments_test_* em 127.0.0.1.',
    );
  }
}
const isolated = isolatedUrl ? describe : describe.skip;

isolated('Pagamento HTTP + PostgreSQL (provedor não contatado)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let buyers: { id: string; token: string }[];
  const secret = randomUUID();
  const initialEnv = process.env;

  async function login(email: string, password: string) {
    const result = await request(app.getHttpServer() as Server)
      .post('/auth/login')
      .send({ email, password })
      .expect(201)
      .expect('RateLimit-Limit', /^[1-9]\d*$/);
    return (result.body as { accessToken: string }).accessToken;
  }

  async function organizerFixture(email: string, password?: string) {
    return prisma.user.create({
      data: {
        name: 'Organizador sintético',
        email,
        password: password ? await hash(password, 4) : 'unusable-fixture-hash',
        role: 'ORGANIZER',
      },
    });
  }

  beforeAll(async () => {
    process.env = {
      ...initialEnv,
      DATABASE_URL: isolatedUrl!,
      APP_ENV: 'staging',
      PAYMENT_ENV: 'sandbox',
      MERCADO_PAGO_ACCESS_TOKEN: 'local-sdk-double-no-real-credential',
      MERCADO_PAGO_VERIFIED_TEST_TOKEN_SHA256: createHash('sha256')
        .update('local-sdk-double-no-real-credential')
        .digest('hex'),
      MERCADO_PAGO_WEBHOOK_SECRET_TEST: secret,
      MERCADO_PAGO_ESTIMATED_FEE_PERCENT: '1.25',
      FINANCE_PIX_AVAILABLE_DAYS: '1',
      MERCADO_PAGO_WEBHOOK_SECRET: '',
      MERCADO_PAGO_WEBHOOK_SECRET_PRODUCTION: '',
      INTEGRATIONS_MODE: 'sandbox',
      EMAIL_DELIVERY_MODE: 'disabled',
      UPLOADS_DISABLED: 'true',
    };
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    prisma = app.get(PrismaService);
    // Keep one loopback listener for overlapping Supertest requests.
    await app.listen(0, '127.0.0.1');
    // Reuse real buyer sessions rather than consuming the shared loopback
    // login budget in every case. Each case still owns its own campaign data;
    // the competition test needs three distinct buyers on that one campaign.
    const run = randomUUID();
    const password = `synthetic-buyers-${run}`;
    const passwordHash = await hash(password, 4);
    buyers = await Promise.all(
      [0, 1, 2].map(async (index) => {
        const buyer = await prisma.user.create({
          data: {
            name: 'Comprador sintético',
            email: `payment-fixture-${run}-${index}@example.test`,
            password: passwordHash,
            role: 'BUYER',
          },
        });
        return { id: buyer.id, token: await login(buyer.email, password) };
      }),
    );
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    try {
      await app?.close();
    } finally {
      try {
        // Nest does not disconnect this Prisma service on app.close().
        await prisma?.$disconnect();
      } finally {
        process.env = initialEnv;
      }
    }
  });

  it('usa o horário civil de Brasília para cotas novas, preserva compra e legado no fechamento', async () => {
    jest.useFakeTimers({
      now: new Date('2026-11-28T15:00:00Z'),
      doNotFake: [
        'nextTick',
        'queueMicrotask',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
        'hrtime',
        'performance',
      ],
    });
    process.env.JWT_ACCESS_TTL_SECONDS = '86400';
    try {
      const server = app.getHttpServer() as Server;
      const run = randomUUID();
      const password = `synthetic-${run}`;
      const organizer = await organizerFixture(
        `cutoff-${run}@example.test`,
        password,
      );
      const buyer = await prisma.user.create({
        data: {
          name: 'Comprador sintético',
          email: `cutoff-buyer-${run}@example.test`,
          password: await hash(password, 4),
          role: 'BUYER',
        },
      });
      await prisma.organizerProfile.create({
        data: {
          userId: organizer.id,
          fullName: 'Organizador sintético',
          cpf: '00000000000',
          phone: '00000000000',
          verificationStatus: 'VERIFIED',
        },
      });
      const [organizerToken, buyerToken] = await Promise.all([
        login(organizer.email, password),
        login(buyer.email, password),
      ]);
      const title = `Campanha civil sintética ${run}`;
      // Same shape as the app-generated draft, including separately saved date
      // and time. Only cover storage is seeded; no fake responses or provider.
      const saved = await request(server)
        .post('/campaigns')
        .auth(organizerToken, { type: 'bearer' })
        .send({ title })
        .expect(201);
      const { id, slug } = saved.body as { id: string; slug: string };
      const update = (fields: object) =>
        request(server)
          .patch(`/campaigns/${id}`)
          .auth(organizerToken, { type: 'bearer' })
          .send(fields);
      await update({
        drawDate: '2026-11-28',
        regulation: 'Fixture de homologação',
        mainPrizeName: 'Prêmio sintético',
        mainPrizeDescription: 'Não é prêmiação real',
        estimatedPrizeValue: 10,
        totalNumbers: 99,
        numberPrice: 1,
        salesStartAt: '2026-11-27T00:00:00.000Z',
        drawBasis: 'MANUAL_RESULT',
      }).expect(200);
      await update({ drawTime: '20:00' }).expect(200);
      await prisma.campaign.update({
        where: { id },
        data: { coverImage: 'qa/no-files-read.png' },
      });
      await request(server)
        .post(`/campaigns/${id}/publish`)
        .auth(organizerToken, { type: 'bearer' })
        .expect(201);
      const code = `DATE-${run.slice(0, 8).toUpperCase()}`;
      const promotion = await request(server)
        .post('/promotions')
        .auth(organizerToken, { type: 'bearer' })
        .send({
          campaignId: id,
          name: 'Cupom civil',
          type: 'COUPON',
          status: 'DRAFT',
          config: { code, discountType: 'FIXED', discountValue: 0.15 },
        })
        .expect(201);
      const { id: promotionId } = promotion.body as { id: string };
      await request(server)
        .post(`/promotions/${promotionId}/activate`)
        .auth(organizerToken, { type: 'bearer' })
        .expect(201);
      const inspect = () =>
        request(server).get(`/public/campaigns/${slug}`).expect(200);
      const availability = () =>
        request(server)
          .get(`/public/campaigns/${slug}/availability`)
          .expect(200);
      const quote = () =>
        request(server)
          .post('/purchases/promotion-quote')
          .auth(buyerToken, { type: 'bearer' })
          .send({ campaignId: id, quantity: 1, couponCode: code });
      const publicQuote = () =>
        request(server)
          .post('/promotion-quote')
          .send({ campaignId: id, quantity: 1, couponCode: code });
      const key = randomUUID();
      const reserve = (idempotencyKey = key) =>
        request(server)
          .post('/purchases/reserve-random')
          .auth(buyerToken, { type: 'bearer' })
          .send({ campaignId: id, quantity: 1, idempotencyKey });
      const cutoff = '2026-11-28T23:00:00.000Z';
      const daytime = await inspect();
      expect(daytime.body).toMatchObject({
        drawDate: '2026-11-28T00:00:00.000Z',
        drawTime: '20:00',
        scheduledDrawAt: cutoff,
        drawTimeZone: 'America/Sao_Paulo',
        salesWindow: { closesAt: cutoff, status: 'OPEN' },
      });
      expect((await availability()).body).toMatchObject({
        availableNumbers: 99,
        salesWindow: { closesAt: cutoff, status: 'OPEN' },
      });
      await quote().expect(201);
      await publicQuote().expect(201);
      await request(server)
        .post(`/campaigns/${id}/draw/execute`)
        .auth(organizerToken, { type: 'bearer' })
        .send({ lotteryDrawId: 'unused-test-result' })
        .expect(400, /A data do sorteio ainda não chegou/);

      jest.setSystemTime(new Date('2026-11-28T22:59:59.000Z'));
      const before = await reserve().expect(201);
      const { id: purchaseId } = before.body as { id: string };
      jest.setSystemTime(new Date(cutoff));
      await quote().expect(400, /O sorteio desta campanha já ocorreu/);
      await publicQuote().expect(400, /O sorteio desta campanha já ocorreu/);
      await reserve(randomUUID()).expect(
        400,
        /O sorteio desta campanha já ocorreu/,
      );
      expect((await reserve().expect(201)).body).toMatchObject({
        id: purchaseId,
      });
      expect((await availability()).body).toMatchObject({
        availableNumbers: 98,
        salesWindow: { closesAt: cutoff, status: 'DRAW_TIME_REACHED' },
      });
      expect(await prisma.payment.count({ where: { purchaseId } })).toBe(0);
    } finally {
      delete process.env.JWT_ACCESS_TTL_SECONDS;
      jest.useRealTimers();
    }
  });

  it.each(['PERCENTAGE', 'FIXED'] as const)(
    'preserva cupom %s uma vez na reserva, Pix sintético e relatório',
    async (type) => {
      const server = app.getHttpServer() as Server;
      const run = randomUUID();
      const password = `synthetic-coupon-${run}`;
      const organizer = await organizerFixture(
        `coupon-${run}@example.test`,
        password,
      );
      const organizerToken = await login(organizer.email, password);
      await prisma.organizerProfile.create({
        data: {
          userId: organizer.id,
          fullName: 'Organizador sintético',
          cpf: '00000000000',
          phone: '00000000000',
          verificationStatus: 'VERIFIED',
        },
      });
      const campaign = await prisma.campaign.create({
        data: {
          organizerId: organizer.id,
          title: 'Campanha sintética com cupom',
          slug: `coupon-${run}`,
          numberPrice: 10,
          minimumPurchase: 2,
          totalNumbers: 30,
          numberSelectionMode: 'RANDOM',
          status: 'PUBLISHED',
        },
      });
      const code = `QA-${run.slice(0, 8).toUpperCase()}`;
      const base = { campaignId: campaign.id, quantity: 3, couponCode: code };
      const totalLimit = type === 'FIXED' ? 2 : 1;
      const makePromotion = (data: object) =>
        request(server)
          .post('/promotions')
          .auth(organizerToken, { type: 'bearer' })
          .send({ campaignId: campaign.id, ...data });
      const strategy = await makePromotion({
        name: 'Cupom sintético',
        type: 'COUPON',
        status: 'DRAFT',
        totalLimit,
        perBuyerLimit: 1,
        config: {
          code,
          discountType: type,
          discountValue: type === 'FIXED' ? 4.5 : 15,
          minimumAmount: 30,
        },
      }).expect(201);
      const { id: promotionId } = strategy.body as { id: string };
      const manage = (action: string) =>
        request(server)
          .post(`/promotions/${promotionId}/${action}`)
          .auth(organizerToken, { type: 'bearer' });
      const quote = (input: object = base) =>
        request(server).post('/promotion-quote').send(input);
      const [buyer, competitor] = buyers;
      const buyerQuote = (token?: string) => {
        const req = request(server)
          .post('/purchases/promotion-quote')
          .send(base);
        return token ? req.auth(token, { type: 'bearer' }) : req;
      };
      await buyerQuote().expect(401);
      await buyerQuote(organizerToken).expect(403);
      await buyerQuote(buyer.token).expect(400);
      await quote().expect(400);
      await manage('activate').expect(201);
      await manage('pause').expect(201);
      await buyerQuote(buyer.token).expect(400);
      await quote().expect(400);
      await manage('activate').expect(201);

      let packageId: string | undefined;
      if (type === 'FIXED') {
        const bundle = await makePromotion({
          name: 'Pacote sintético',
          type: 'PACKAGE',
          status: 'ACTIVE',
          config: { quantity: 3, promotionalPrice: 27 },
        }).expect(201);
        packageId = (bundle.body as { id: string }).id;
      }
      const publicBundles = await request(server)
        .get(`/public/campaigns/${campaign.slug}/promotions`)
        .expect(200);
      const ids = (publicBundles.body as Array<{ id: string }>).map(
        ({ id }) => id,
      );
      expect(ids).toEqual(packageId ? [packageId] : []);
      await quote({ ...base, quantity: 2 }).expect(400);
      const price = {
        subtotal: 30,
        discount: packageId ? 7.5 : 4.5,
        total: packageId ? 22.5 : 25.5,
      };
      const preview = await quote({ ...base, promotionId: packageId }).expect(
        201,
      );
      expect(preview.body).toMatchObject({ ...price, promotionId });

      await buyerQuote(buyer.token).expect(201, {
        campaignId: campaign.id,
        quantity: 3,
        ...price,
      });
      expect(
        await prisma.promotionUsage.count({ where: { promotionId } }),
      ).toBe(0);
      const key = randomUUID();
      const reserve = (token: string, idempotencyKey: string) =>
        request(server)
          .post('/purchases/reserve-random')
          .auth(token, { type: 'bearer' })
          .send({ ...base, promotionId: packageId, idempotencyKey });
      const contender = type === 'FIXED' ? buyer : competitor;
      const requests = await Promise.all([
        reserve(buyer.token, key),
        reserve(contender.token, type === 'FIXED' ? key : randomUUID()),
      ]);
      expect(requests.map((response) => response.status).sort()).toEqual(
        type === 'FIXED' ? [201, 201] : [201, 400],
      );
      const winner = requests[0].status === 201 ? buyer : contender;
      const accepted = requests.find(({ status }) => status === 201)!;
      const { id: purchaseId } = accepted.body as { id: string };
      expect(accepted.body).toMatchObject({
        ...price,
        status: 'AWAITING_PAYMENT',
        promotionId,
      });
      if (type === 'FIXED')
        expect(requests[1].body).toMatchObject({ id: purchaseId });
      if (type === 'FIXED') {
        await quote().expect(201);
        await buyerQuote(winner.token)
          .expect(400)
          .expect(({ body }) =>
            expect(body).toMatchObject({
              message: 'Você já atingiu o limite de uso deste cupom.',
            }),
          );
        await buyerQuote(competitor.token).expect(201, {
          campaignId: campaign.id,
          quantity: 3,
          ...price,
        });
      } else {
        await quote().expect(400);
        await buyerQuote(winner.token).expect(400);
      }
      const reserved = await prisma.promotionUsage.findMany({
        where: { promotionId },
      });
      expect(reserved).toHaveLength(1);
      expect(reserved[0]).toMatchObject({
        status: 'RESERVED',
        purchaseId,
        buyerId: winner.id,
      });
      expect(reserved[0].discountAmount.toFixed(2)).toBe(
        price.discount.toFixed(2),
      );
      const coupon = await prisma.promotionCoupon.findUniqueOrThrow({
        where: { organizerId_code: { organizerId: organizer.id, code } },
      });
      expect(coupon.usageCount).toBe(1);
      expect(reserved[0].couponId).toBe(coupon.id);
      expect(
        await prisma.ticket.count({
          where: { campaignId: campaign.id, status: 'RESERVED' },
        }),
      ).toBe(3);

      // Edits after the reservation must not change the already agreed price.
      await request(server)
        .patch(`/promotions/${promotionId}`)
        .auth(organizerToken, { type: 'bearer' })
        .send({
          campaignId: campaign.id,
          name: 'Cupom sintético editado',
          type,
          totalLimit,
          perBuyerLimit: 1,
          config: {
            code,
            discountType: type,
            discountValue: 1,
            minimumAmount: 30,
          },
        })
        .expect(400);
      await request(server)
        .patch(`/promotions/${promotionId}`)
        .auth(organizerToken, { type: 'bearer' })
        .send({
          campaignId: campaign.id,
          name: 'Cupom sintético editado',
          type: 'COUPON',
          totalLimit,
          perBuyerLimit: 1,
          config: {
            code,
            discountType: type,
            discountValue: 1,
            minimumAmount: 30,
          },
        })
        .expect(200);
      await manage('pause').expect(201);
      const orderId = `ord-coupon-${run}`;
      const providerIssued = new Date();
      const providerExpiry = new Date(providerIssued.getTime() + 30 * 60_000);
      const create = jest
        .spyOn(Order.prototype, 'create')
        .mockImplementation(({ body }) =>
          Promise.resolve({
            id: orderId,
            external_reference: body.external_reference,
            total_amount: body.total_amount,
            status: 'action_required',
            status_detail: 'waiting_transfer',
            created_date: providerIssued.toISOString(),
            transactions: {
              payments: [{ date_of_expiration: providerExpiry.toISOString() }],
            },
          }),
        );
      const get = jest
        .spyOn(Order.prototype, 'get')
        .mockRejectedValue(new Error('Consulta externa bloqueada no teste.'));
      try {
        const pix = () =>
          request(server)
            .post('/payments/pix')
            .auth(winner.token, { type: 'bearer' })
            .send({ purchaseId, acceptedTerms: true });
        const checkout = await pix().expect(201);
        const { id: paymentId } = checkout.body as { id: string };
        expect(checkout.body).toMatchObject({
          id: paymentId,
          amount: price.total,
          status: 'PENDING',
          pixExpiresAt: providerExpiry.toISOString(),
        });
        expect(create).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.objectContaining({
              total_amount: price.total.toFixed(2),
            }),
          }),
        );
        await pix()
          .expect(201)
          .expect(({ body }) => {
            const { serverNow, ...stable } = checkout.body;
            expect(body).toMatchObject(stable);
            expect(new Date(body.serverNow).getTime()).toBeGreaterThanOrEqual(
              new Date(serverNow).getTime(),
            );
          });
        expect(create).toHaveBeenCalledTimes(1);
        const stored = await prisma.payment.findUniqueOrThrow({
          where: { id: paymentId },
        });
        get.mockResolvedValueOnce({
          id: orderId,
          external_reference: stored.externalReference,
          total_amount: price.total.toFixed(2),
          status: 'processed',
          status_detail: 'accredited',
        });
        const webhook = () => {
          const ts = String(Math.floor(Date.now() / 1000));
          const rid = randomUUID();
          const sig = createHmac('sha256', secret)
            .update(`id:${orderId};request-id:${rid};ts:${ts};`)
            .digest('hex');
          return request(server)
            .post('/webhooks/payments/mercado-pago')
            .query({ 'data.id': orderId })
            .set('x-request-id', rid)
            .set('x-signature', `ts=${ts},v1=${sig}`)
            .send({
              id: `coupon-event-${run}`,
              action: 'order.processed',
              data: { id: orderId },
            });
        };
        await webhook().expect(200, {
          received: true,
          duplicate: false,
          status: 'APPROVED',
        });
        await webhook().expect(200, { received: true, duplicate: true });
        const report = await request(server)
          .get(`/promotions/${promotionId}/report`)
          .auth(organizerToken, { type: 'bearer' })
          .expect(200);
        expect(report.body).toMatchObject({
          usages: 1,
          uniqueBuyers: 1,
          revenue: price.total,
          grantedDiscount: price.discount,
        });
        expect(
          await prisma.promotionUsage.findMany({
            where: { promotionId },
            select: { purchaseId: true, status: true },
          }),
        ).toEqual([{ purchaseId, status: 'APPROVED' }]);
        expect(
          await prisma.ticket.count({
            where: { campaignId: campaign.id, status: 'SOLD' },
          }),
        ).toBe(3);
        expect(
          await prisma.ledgerEntry.count({
            where: { paymentId, type: 'ORGANIZER_NET_REVENUE' },
          }),
        ).toBe(1);
      } finally {
        create.mockRestore();
        get.mockRestore();
      }
    },
    15_000,
  );

  it.each([
    {
      label: 'isenta somente a taxa SorteX na primeira campanha criada',
      olderDraft: false,
      platformFee: 0,
      netAmount: 30.12,
      rule: 'FIRST_CAMPAIGN_FREE',
    },
    {
      label:
        'mantém a taxa na primeira publicação após um rascunho mais antigo',
      olderDraft: true,
      platformFee: 0.88,
      netAmount: 29.24,
      rule: 'PLAN_RATE',
    },
  ])('$label', async ({ olderDraft, platformFee, netAmount, rule }) => {
    const server = app.getHttpServer() as Server;
    const run = randomUUID();
    const password = `synthetic-fee-${run}`;
    const organizer = await organizerFixture(
      `fee-organizer-${run}@example.test`,
      password,
    );
    const [{ token: buyerToken }] = buyers;
    await prisma.organizerProfile.create({
      data: {
        userId: organizer.id,
        fullName: 'Organizador sintético',
        cpf: '00000000000',
        phone: '00000000000',
        verificationStatus: 'VERIFIED',
        currentPlan: 'BASIC',
        firstCampaignFree: true,
        platformFee: 2.9,
      },
    });
    const now = Date.now();
    // Characterization only: an older unpublished draft currently counts.
    // This does not settle which campaign the business should waive.
    if (olderDraft) {
      await prisma.campaign.create({
        data: {
          title: 'Rascunho anterior sintético',
          slug: `fee-draft-${run}`,
          organizerId: organizer.id,
          status: 'DRAFT',
          publishedAt: null,
          createdAt: new Date(now - 120_000),
        },
      });
    }
    const campaign = await prisma.campaign.create({
      data: {
        title: 'Primeira publicação sintética',
        slug: `fee-published-${run}`,
        organizerId: organizer.id,
        totalNumbers: 10,
        numberPrice: 30.5,
        numberSelectionMode: 'MANUAL',
        status: 'PUBLISHED',
        createdAt: new Date(now - 60_000),
        publishedAt: new Date(now),
      },
    });
    const organizerToken = await login(organizer.email, password);
    const reserve = await request(server)
      .post('/purchases/reserve-manual')
      .auth(buyerToken, { type: 'bearer' })
      .send({
        campaignId: campaign.id,
        numbers: [1],
        idempotencyKey: randomUUID(),
      })
      .expect(201);
    const { id: purchaseId } = reserve.body as { id: string };
    const orderId = `fee-${run}`;
    const providerIssued = new Date();
    const providerExpiry = new Date(providerIssued.getTime() + 30 * 60_000);
    const create = jest
      .spyOn(Order.prototype, 'create')
      .mockImplementation(({ body }) =>
        Promise.resolve({
          id: orderId,
          external_reference: body.external_reference,
          total_amount: body.total_amount,
          status: 'action_required',
          status_detail: 'waiting_transfer',
          created_date: providerIssued.toISOString(),
          transactions: {
            payments: [{ date_of_expiration: providerExpiry.toISOString() }],
          },
        }),
      );
    const get = jest
      .spyOn(Order.prototype, 'get')
      .mockRejectedValue(new Error('Consulta externa bloqueada no teste.'));
    try {
      const pix = await request(server)
        .post('/payments/pix')
        .auth(buyerToken, { type: 'bearer' })
        .send({ purchaseId, acceptedTerms: true })
        .expect(201);
      expect(pix.body).toMatchObject({
        status: 'PENDING',
        amount: 30.5,
        platformFee,
        gatewayFee: 0.38,
        netAmount,
      });
      expect(create).toHaveBeenCalledTimes(1);
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: (pix.body as { id: string }).id },
      });
      expect(payment.metadata).toMatchObject({
        firstCampaignFreeApplied: !olderDraft,
        platformFeeRule: rule,
      });
      expect(payment.gatewayFeeRate.toFixed(2)).toBe('1.25');
      expect(
        await prisma.ledgerEntry.count({ where: { paymentId: payment.id } }),
      ).toBe(0);

      get.mockResolvedValueOnce({
        id: orderId,
        external_reference: payment.externalReference,
        total_amount: '30.50',
        status: 'processed',
        status_detail: 'accredited',
      });
      const notify = () => {
        const ts = String(Math.floor(Date.now() / 1000));
        const requestId = randomUUID();
        const digest = createHmac('sha256', secret)
          .update(`id:${orderId};request-id:${requestId};ts:${ts};`)
          .digest('hex');
        return request(server)
          .post('/webhooks/payments/mercado-pago')
          .query({ 'data.id': orderId })
          .set('x-signature', `ts=${ts},v1=${digest}`)
          .set('x-request-id', requestId)
          .send({
            id: `fee-approved-${run}`,
            action: 'order.processed',
            data: { id: orderId },
          });
      };
      await notify().expect(200, {
        received: true,
        duplicate: false,
        status: 'APPROVED',
      });
      await notify().expect(200, { received: true, duplicate: true });
      expect(get).toHaveBeenCalledTimes(1);

      const entries = await prisma.ledgerEntry.findMany({
        where: { paymentId: payment.id },
      });
      expect(
        entries
          .map(({ type, amount }) => [type, amount.toFixed(2)])
          .sort(([a], [b]) => a.localeCompare(b)),
      ).toEqual([
        ['GATEWAY_FEE', '0.38'],
        ['GROSS_SALE', '30.50'],
        ['ORGANIZER_NET_REVENUE', netAmount.toFixed(2)],
        ['PLATFORM_FEE', platformFee.toFixed(2)],
        ['PLATFORM_REVENUE', platformFee.toFixed(2)],
      ]);
      const credit = entries.find(
        (entry) => entry.type === 'ORGANIZER_NET_REVENUE',
      );
      expect(credit).toMatchObject({ direction: 'CREDIT', status: 'PENDING' });
      const approved = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
      });
      expect(credit?.availableAt?.getTime()).toBe(
        approved.approvedAt!.getTime() + 86_400_000,
      );
      const balance = await request(server)
        .get('/finance/balance')
        .auth(organizerToken, { type: 'bearer' })
        .expect(200);
      expect(balance.body).toMatchObject({
        gross: 30.5,
        net: netAmount,
        pending: netAmount,
        available: 0,
        platformFees: platformFee,
        gatewayFees: 0.38,
        totalRequested: 0,
      });
    } finally {
      create.mockRestore();
      get.mockRestore();
    }
  });

  it('só libera a reserva após cancelamento confirmado e preserva a outra reserva em callbacks tardios', async () => {
    const run = randomUUID();
    const server = app.getHttpServer() as Server;
    const owner = await organizerFixture(
      `cancel-organizer-${run}@example.test`,
    );
    const [{ token }, { token: secondToken }] = buyers;
    await prisma.organizerProfile.create({
      data: {
        userId: owner.id,
        fullName: 'Responsável sintético',
        cpf: '00000000000',
        phone: '00000000000',
        verificationStatus: 'VERIFIED',
      },
    });
    const campaign = await prisma.campaign.create({
      data: {
        title: 'Campanha sintética de cancelamento',
        slug: `cancel-${run}`,
        organizerId: owner.id,
        totalNumbers: 10,
        numberPrice: 5,
        numberSelectionMode: 'MANUAL',
        status: 'PUBLISHED',
      },
    });
    const reserve = (auth: string) =>
      request(server)
        .post('/purchases/reserve-manual')
        .auth(auth, { type: 'bearer' })
        .send({
          campaignId: campaign.id,
          numbers: [2],
          idempotencyKey: randomUUID(),
        });
    const reservation = await reserve(token).expect(201);
    const purchaseId = (reservation.body as { id: string }).id;
    const orderId = `ord-cancel-${run}`;
    const order = {
      id: orderId,
      total_amount: '5.00',
      status: 'action_required',
      status_detail: 'waiting_transfer',
    };
    const create = jest
      .spyOn(Order.prototype, 'create')
      .mockImplementation(async ({ body }) => {
        // A second action can arrive while the buyer's first checkout still
        // waits for the order ID. No cancellation has been confirmed yet.
        const inFlight = await request(server)
          .get(`/payments/purchase/${purchaseId}`)
          .auth(token, { type: 'bearer' })
          .expect(200);
        const inFlightId = (inFlight.body as { id: string }).id;
        await request(server)
          .post(`/payments/${inFlightId}/cancel`)
          .auth(token, { type: 'bearer' })
          .expect(410);
        return { ...order, external_reference: body.external_reference };
      });
    const gatewayCancel = jest
      .spyOn(Order.prototype, 'cancel')
      .mockRejectedValue(new Error('Cancelamento externo bloqueado no teste.'));
    const get = jest
      .spyOn(Order.prototype, 'get')
      .mockRejectedValue(new Error('Consulta externa bloqueada no teste.'));
    try {
      const checkout = await request(server)
        .post('/payments/pix')
        .auth(token, { type: 'bearer' })
        .send({ purchaseId, acceptedTerms: true })
        .expect(201);
      const paymentId = (checkout.body as { id: string }).id;
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: paymentId },
      });
      const gatewayOrder = {
        ...order,
        external_reference: payment.externalReference,
      };
      const cancel = () =>
        request(server)
          .post(`/payments/${paymentId}/cancel`)
          .auth(token, { type: 'bearer' });
      const notify = (event: string, valid = true) => {
        const ts = String(Math.floor(Date.now() / 1000));
        const requestId = randomUUID();
        const digest = createHmac(
          'sha256',
          valid ? secret : 'invalid-test-secret',
        )
          .update(`id:${orderId};request-id:${requestId};ts:${ts};`)
          .digest('hex');
        return request(server)
          .post('/webhooks/payments/mercado-pago')
          .query({ 'data.id': orderId })
          .set('x-request-id', requestId)
          .set('x-signature', `ts=${ts},v1=${digest}`)
          .send({
            id: `cancel-${run}-${event}`,
            action: 'order.updated',
            data: { id: orderId },
          });
      };

      await cancel().expect(410);
      await reserve(secondToken).expect(409);
      expect(
        await prisma.payment.findUnique({ where: { id: paymentId } }),
      ).toMatchObject({ status: 'PENDING', activePurchaseKey: purchaseId });

      get.mockResolvedValueOnce({
        ...gatewayOrder,
        status: 'canceled',
        status_detail: 'canceled_by_api',
      });
      await notify('closed').expect(200, {
        received: true,
        duplicate: false,
        status: 'CANCELLED',
      });
      await cancel().expect(410);
      const reused = await reserve(secondToken).expect(201);
      const newPurchase = (reused.body as { id: string }).id;

      await notify('stale', false).expect(401);
      expect(get).toHaveBeenCalledTimes(1);
      expect(
        await prisma.paymentEvent.count({
          where: { providerEventId: `cancel-${run}-stale` },
        }),
      ).toBe(0);
      get.mockResolvedValueOnce(gatewayOrder);
      await notify('stale').expect(200, {
        received: true,
        duplicate: false,
        status: 'CANCELLED',
      });
      await notify('stale').expect(200, { received: true, duplicate: true });

      get.mockResolvedValueOnce({
        ...gatewayOrder,
        total_amount: '5.01',
        status: 'processed',
        status_detail: 'accredited',
      });
      await notify('wrong-value')
        .expect(409)
        .expect(({ body }) =>
          expect(body).toMatchObject({
            message: 'Valor do webhook divergente.',
          }),
        );
      get.mockResolvedValueOnce({
        ...gatewayOrder,
        status: 'processed',
        status_detail: 'accredited',
      });
      await notify('late-approval').expect(409);
      expect(
        await prisma.payment.findUnique({ where: { id: paymentId } }),
      ).toMatchObject({
        status: 'CANCELLED',
        activePurchaseKey: null,
      });
      expect(
        await prisma.ticket.findMany({
          where: { campaignId: campaign.id },
          select: { number: true, status: true, purchaseId: true },
        }),
      ).toEqual([{ number: 2, status: 'RESERVED', purchaseId: newPurchase }]);
      expect(await prisma.ledgerEntry.count({ where: { paymentId } })).toBe(0);
      expect(gatewayCancel).not.toHaveBeenCalled();
      expect(get).toHaveBeenCalledTimes(4);
    } finally {
      create.mockRestore();
      gatewayCancel.mockRestore();
      get.mockRestore();
    }
  });

  it.each(['cancel', 'expiry', 'mixed'] as const)(
    'trata capacidade do cupom apenas em encerramento local seguro: %s',
    async (scenario) => {
      const server = app.getHttpServer() as Server;
      const run = randomUUID();
      const owner = await organizerFixture(
        `coupon-terminal-${run}@example.test`,
      );
      await prisma.organizerProfile.create({
        data: {
          userId: owner.id,
          fullName: 'Organizador sintético',
          cpf: '00000000000',
          phone: '00000000000',
          verificationStatus: 'VERIFIED',
        },
      });
      const campaign = await prisma.campaign.create({
        data: {
          organizerId: owner.id,
          slug: `coupon-terminal-${run}`,
          title: 'Campanha sintética de fechamento',
          status: 'PUBLISHED',
          numberPrice: 5,
          totalNumbers: 10,
          numberSelectionMode: 'MANUAL',
        },
      });
      const code = `TERMINAL-${run}`.toUpperCase();
      const promo = await prisma.campaignPromotion.create({
        data: {
          campaignId: campaign.id,
          name: 'Cupom sintético de fechamento',
          numberQuantity: 1,
          packagePrice: 0,
          type: 'COUPON',
          status: 'ACTIVE',
          totalLimit: 1,
          coupons: {
            create: {
              organizerId: owner.id,
              code,
              name: 'Cupom',
              discountType: 'FIXED',
              discountValue: 1,
              totalLimit: 1,
              perBuyerLimit: 1,
            },
          },
        },
        include: { coupons: true },
      });
      const [coupon] = promo.coupons;
      const [buyer, other] = buyers;
      const reserve = (token: string) =>
        request(server)
          .post('/purchases/reserve-manual')
          .auth(token, { type: 'bearer' })
          .send({
            campaignId: campaign.id,
            numbers: [1],
            couponCode: code,
            idempotencyKey: randomUUID(),
          });
      const original = await reserve(buyer.token).expect(201);
      const purchaseId = (original.body as { id: string }).id;
      const cancel = () =>
        request(server)
          .post(`/purchases/${purchaseId}/cancel`)
          .auth(buyer.token, { type: 'bearer' });
      const expire = () =>
        request(server).get(`/public/campaigns/${campaign.slug}/availability`);
      const due = new Date(Date.now() - 30_000);
      if (scenario === 'mixed') {
        const createAttempt = (label: string, status: 'REJECTED' | 'PENDING') =>
          prisma.payment.create({
            data: {
              campaignId: campaign.id,
              buyerId: buyer.id,
              organizerId: owner.id,
              purchaseId,
              externalReference: `coupon-${label}-${run}`,
              provider: 'MERCADO_PAGO',
              providerPaymentId: `ord-${label}-${run}`,
              method: 'PIX',
              status,
              amount: 4,
              netAmount: 4,
              expiresAt: due,
              activePurchaseKey: status === 'PENDING' ? purchaseId : null,
            },
          });
        const earlier = await createAttempt('earlier-rejected', 'REJECTED');
        await prisma.purchase.update({
          where: { id: purchaseId },
          data: { expiresAt: due },
        });
        await expire().expect(200);
        await cancel().expect(409);
        // The clock may not close even a single locally rejected charge.
        expect(
          await prisma.purchase.findUnique({ where: { id: purchaseId } }),
        ).toMatchObject({ status: 'AWAITING_PAYMENT' });
        const current = await createAttempt('current', 'PENDING');
        const providerId = current.providerPaymentId!;
        const get = jest.spyOn(Order.prototype, 'get').mockResolvedValueOnce({
          id: providerId,
          external_reference: current.externalReference,
          total_amount: '4.00',
          status: 'canceled',
          status_detail: 'expired',
        });
        const upstreamCancel = jest
          .spyOn(Order.prototype, 'cancel')
          .mockRejectedValue(new Error('Operação externa bloqueada no teste.'));
        try {
          await request(server)
            .post(`/payments/${current.id}/cancel`)
            .auth(buyer.token, { type: 'bearer' })
            .expect(410);
          expect(upstreamCancel).not.toHaveBeenCalled();
          const ts = String(Math.floor(Date.now() / 1000));
          const requestId = randomUUID();
          const signature = createHmac('sha256', secret)
            .update(`id:${providerId};request-id:${requestId};ts:${ts};`)
            .digest('hex');
          await request(server)
            .post('/webhooks/payments/mercado-pago')
            .query({ 'data.id': providerId })
            .set('x-request-id', requestId)
            .set('x-signature', `ts=${ts},v1=${signature}`)
            .send({
              id: `event-${run}`,
              action: 'order.canceled',
              data: { id: providerId },
            })
            .expect(409)
            .expect(({ body }) =>
              expect(body).toMatchObject({
                message:
                  'Há outras tentativas de pagamento. A reserva continua retida para conciliação.',
              }),
            );
          expect(get).toHaveBeenCalledTimes(1);
          expect(
            await prisma.payment.findMany({
              where: { purchaseId },
              select: { id: true, status: true },
            }),
          ).toEqual(
            expect.arrayContaining([
              { id: earlier.id, status: 'REJECTED' },
              { id: current.id, status: 'PENDING' },
            ]),
          );
          await reserve(other.token).expect(400);
          expect(
            await prisma.promotionUsage.findFirst({ where: { purchaseId } }),
          ).toMatchObject({ status: 'RESERVED' });
          expect(
            await prisma.promotionCoupon.findUnique({
              where: { id: coupon.id },
            }),
          ).toMatchObject({ usageCount: 1 });
          expect(
            await prisma.ticket.count({
              where: { purchaseId, status: 'RESERVED' },
            }),
          ).toBe(1);
          expect(
            await prisma.ledgerEntry.count({ where: { purchaseId } }),
          ).toBe(0);
        } finally {
          get.mockRestore();
          upstreamCancel.mockRestore();
        }
        return;
      }

      if (scenario === 'cancel') {
        const batch = await Promise.all([cancel(), cancel()]);
        expect(batch.map(({ status }) => status).sort()).toEqual([201, 400]);
      } else {
        await prisma.$transaction([
          prisma.purchase.update({
            where: { id: purchaseId },
            data: { expiresAt: due },
          }),
          prisma.ticket.updateMany({
            where: { purchaseId },
            data: { reservedUntil: due },
          }),
        ]);
        await Promise.all([expire().expect(200), expire().expect(200)]);
      }
      expect(await prisma.payment.count({ where: { purchaseId } })).toBe(0);
      expect(await prisma.ticket.count({ where: { purchaseId } })).toBe(0);
      expect(
        await prisma.promotionUsage.findFirst({ where: { purchaseId } }),
      ).toMatchObject({ status: 'CANCELLED' });
      const releasedCounter = await prisma.campaignPromotion.findUniqueOrThrow({
        where: { id: promo.id },
      });
      expect(releasedCounter.usageCount).toBe(0);
      expect(releasedCounter.grantedDiscount.toFixed(2)).toBe('0.00');
      expect(
        await prisma.promotionCoupon.findUnique({ where: { id: coupon.id } }),
      ).toMatchObject({ usageCount: 0 });
      const next = await reserve(other.token).expect(201);
      expect(next.body).toMatchObject({ total: 4, discount: 1 });
      expect(
        await prisma.promotionCoupon.findUnique({ where: { id: coupon.id } }),
      ).toMatchObject({ usageCount: 1 });
    },
    15_000,
  );

  it.each(['approval', 'expiry', 'cancellation'] as const)(
    'reconcilia cancelamento, expiração e aprovação concorrentes: %s vence',
    async (winner) => {
      const run = randomUUID();
      const server = app.getHttpServer() as Server;
      const owner = await organizerFixture(
        `race-organizer-${run}@example.test`,
      );
      const [buyer, competitor] = buyers;
      const { token } = buyer;
      const { token: competitorToken } = competitor;
      await prisma.organizerProfile.create({
        data: {
          userId: owner.id,
          fullName: 'Organizador sintético',
          cpf: '00000000000',
          phone: '00000000000',
          verificationStatus: 'VERIFIED',
        },
      });
      const campaign = await prisma.campaign.create({
        data: {
          title: 'Campanha sintética de concorrência',
          slug: `race-${run}`,
          organizerId: owner.id,
          numberPrice: 5,
          totalNumbers: 10,
          numberSelectionMode: 'MANUAL',
          status: 'PUBLISHED',
        },
      });
      const code = `RACE-${run}`.toUpperCase();
      const promotion = await prisma.campaignPromotion.create({
        data: {
          campaignId: campaign.id,
          name: 'Cupom sintético de corrida',
          numberQuantity: 1,
          packagePrice: 0,
          type: 'COUPON',
          status: 'ACTIVE',
          totalLimit: 1,
          coupons: {
            create: {
              organizerId: owner.id,
              code,
              name: 'Cupom de corrida',
              discountType: 'FIXED',
              discountValue: 1,
              totalLimit: 1,
              perBuyerLimit: 1,
            },
          },
        },
        include: { coupons: true },
      });
      const coupon = promotion.coupons[0];
      const reserve = (auth: string, withCoupon = false) =>
        request(server)
          .post('/purchases/reserve-manual')
          .auth(auth, { type: 'bearer' })
          .send({
            campaignId: campaign.id,
            numbers: [2],
            idempotencyKey: randomUUID(),
            couponCode: withCoupon ? code : undefined,
          });
      const reservation = await reserve(token, true).expect(201);
      const purchaseId = (reservation.body as { id: string }).id;
      const orderId = `ord-race-${run}`;
      const providerOrder = {
        id: orderId,
        total_amount: '4.00',
        status: 'action_required',
        status_detail: 'waiting_transfer',
      };
      const create = jest
        .spyOn(Order.prototype, 'create')
        .mockImplementation(({ body }) =>
          Promise.resolve({
            ...providerOrder,
            external_reference: body.external_reference,
          }),
        );
      const cancel = jest
        .spyOn(Order.prototype, 'cancel')
        .mockRejectedValue(
          new Error('Cancelamento externo bloqueado no teste.'),
        );
      const get = jest
        .spyOn(Order.prototype, 'get')
        .mockRejectedValue(new Error('Consulta externa bloqueada no teste.'));
      const gate = () => {
        let open!: () => void;
        const promise = new Promise<void>((resolve) => {
          open = resolve;
        });
        return { promise, resolve: open };
      };
      const firstApprovalStarted = gate();
      const secondApprovalStarted = gate();
      const releaseApprovals = gate();
      const inFlight: Promise<unknown>[] = [];
      const awaitAdapter = (
        started: Promise<void>,
        response: Promise<{ status: number }>,
      ) =>
        Promise.race([
          started,
          response.then(({ status }) => {
            throw new Error(`HTTP ${status} antes de entrar no adaptador.`);
          }),
        ]);

      try {
        const checkout = await request(server)
          .post('/payments/pix')
          .auth(token, { type: 'bearer' })
          .send({ purchaseId, acceptedTerms: true })
          .expect(201);
        const paymentId = (checkout.body as { id: string }).id;
        const payment = await prisma.payment.findUniqueOrThrow({
          where: { id: paymentId },
        });
        const pendingOrder = {
          ...providerOrder,
          external_reference: payment.externalReference,
        };
        const approvedOrder = {
          ...pendingOrder,
          status: 'processed',
          status_detail: 'accredited',
          transactions: {
            payments: [
              {
                amount: '4.00',
                status: 'processed',
                status_detail: 'accredited',
                date_approved: new Date(Date.now() - 40_000).toISOString(),
                date_of_expiration: new Date(Date.now() - 30_000).toISOString(),
              } as any,
            ],
          },
        };
        const notify = (event: string) => {
          const ts = String(Math.floor(Date.now() / 1000));
          const requestId = randomUUID();
          const digest = createHmac('sha256', secret)
            .update(`id:${orderId};request-id:${requestId};ts:${ts};`)
            .digest('hex');
          return request(server)
            .post('/webhooks/payments/mercado-pago')
            .query({ 'data.id': orderId })
            .set('x-request-id', requestId)
            .set('x-signature', `ts=${ts},v1=${digest}`)
            .send({
              id: `race-${run}-${event}`,
              action: 'order.updated',
              data: { id: orderId },
            })
            .timeout(5_000);
        };
        await request(server)
          .post(`/payments/${paymentId}/cancel`)
          .auth(token, { type: 'bearer' })
          .expect(410);

        // Force local expiry while the gateway still reports an open order.
        const past = new Date(Date.now() - 30_000);
        await prisma.$transaction([
          prisma.purchase.update({
            where: { id: purchaseId },
            data: { expiresAt: past },
          }),
          prisma.ticket.updateMany({
            where: { purchaseId },
            data: { reservedUntil: past },
          }),
          prisma.payment.update({
            where: { id: paymentId },
            data: { expiresAt: past },
          }),
        ]);
        await request(server)
          .get(`/public/campaigns/${campaign.slug}/availability`)
          .expect(200)
          .expect(({ body }) =>
            expect(body).toMatchObject({ reservedNumbers: 1, soldNumbers: 0 }),
          );
        await reserve(competitorToken).expect(409);
        await request(server)
          .post(`/purchases/${purchaseId}/cancel`)
          .auth(token, { type: 'bearer' })
          .expect(409);
        get.mockResolvedValueOnce({
          ...pendingOrder,
          transactions: {
            payments: [
              { status: 'canceled', status_detail: 'canceled_by_api' },
            ],
          },
        });
        await notify('ambiguous').expect(409);
        get.mockResolvedValueOnce({
          ...pendingOrder,
          total_amount: '4.01',
          status: 'canceled',
          status_detail: 'expired',
          transactions: {
            payments: [
              { amount: '4.00', status: 'canceled', status_detail: 'expired' },
            ],
          },
        });
        await notify('wrong-total')
          .expect(409)
          .expect(({ body }) =>
            expect(body).toMatchObject({
              message: 'Valor do webhook divergente.',
            }),
          );
        expect(
          await prisma.payment.findUnique({ where: { id: paymentId } }),
        ).toMatchObject({ status: 'PENDING' });
        expect(
          await prisma.promotionUsage.findFirst({ where: { purchaseId } }),
        ).toMatchObject({ status: 'RESERVED' });

        get.mockImplementationOnce(async () => {
          firstApprovalStarted.resolve();
          await releaseApprovals.promise;
          return approvedOrder;
        });
        const first = notify('approval').then((response) => response);
        inFlight.push(first);
        await awaitAdapter(firstApprovalStarted.promise, first);
        let successorId: string | undefined;
        if (winner === 'approval') {
          // Same provider event ID, separate signed HTTP deliveries. Both reach
          // the adapter before either reconciliation begins.
          get.mockImplementationOnce(async () => {
            secondApprovalStarted.resolve();
            await releaseApprovals.promise;
            return approvedOrder;
          });
          const duplicate = notify('approval').then((response) => response);
          inFlight.push(duplicate);
          await awaitAdapter(secondApprovalStarted.promise, duplicate);
          releaseApprovals.resolve();
          const batch = await Promise.all([first, duplicate]);
          expect(batch.map(({ status }) => status)).toEqual([200, 200]);
          expect(
            batch
              .map(({ body }) => (body as { duplicate: boolean }).duplicate)
              .sort(),
          ).toEqual([false, true]);
          await notify('approval').expect(200, {
            received: true,
            duplicate: true,
          });
          await reserve(competitorToken).expect(409);
        } else {
          // A terminal update arrives while the older approval lookup is
          // still in flight; a different buyer can then reserve the quota.
          if (winner === 'expiry') {
            get.mockResolvedValueOnce({
              ...pendingOrder,
              status: 'failed',
              status_detail: 'expired',
            });
            await notify('expiry').expect(200, {
              received: true,
              duplicate: false,
              status: 'EXPIRED',
            });
          } else {
            get.mockResolvedValueOnce({
              ...pendingOrder,
              status: 'canceled',
              status_detail: 'canceled_by_api',
            });
            await notify('cancellation').expect(200, {
              received: true,
              duplicate: false,
              status: 'CANCELLED',
            });
          }
          const successor = await reserve(competitorToken, true).expect(201);
          successorId = (successor.body as { id: string }).id;
          releaseApprovals.resolve();
          expect((await first).status).toBe(409);
          await notify('approval').expect(200, {
            received: true,
            duplicate: true,
          });
          if (winner === 'expiry') {
            await notify('expiry').expect(200, {
              received: true,
              duplicate: true,
            });
          }
        }
        expect(cancel).not.toHaveBeenCalled();
        expect(get).toHaveBeenCalledTimes(4);
        const snapshot = await prisma.payment.findUniqueOrThrow({
          where: { id: paymentId },
          include: { purchase: true, campaign: true, ledgerEntries: true },
        });
        const tickets = await prisma.ticket.findMany({
          where: { campaignId: campaign.id },
          select: {
            number: true,
            buyerId: true,
            status: true,
            purchaseId: true,
          },
        });
        const credits = snapshot.ledgerEntries.filter(
          (entry) => entry.type === 'ORGANIZER_NET_REVENUE',
        );
        const events = await prisma.paymentEvent.findMany({
          where: {
            providerEventId: {
              startsWith: `race-${run}-`,
              notIn: [`race-${run}-ambiguous`, `race-${run}-wrong-total`],
            },
          },
          select: {
            processed: true,
            providerEventId: true,
            errorMessage: true,
          },
        });
        const usages = await prisma.promotionUsage.findMany({
          where: { promotionId: promotion.id },
          select: { purchaseId: true, status: true },
        });
        expect(
          await prisma.promotionCoupon.findUnique({ where: { id: coupon.id } }),
        ).toMatchObject({ usageCount: 1 });
        const aggregate = await prisma.campaignPromotion.findUniqueOrThrow({
          where: { id: promotion.id },
        });
        expect(aggregate.usageCount).toBe(1);
        expect(aggregate.grantedDiscount.toFixed(2)).toBe('1.00');
        if (winner === 'approval') {
          expect(usages).toEqual([{ purchaseId, status: 'APPROVED' }]);
          expect(snapshot).toMatchObject({
            status: 'APPROVED',
            purchase: { status: 'PAID' },
            campaign: { reservedNumbers: 0, soldNumbers: 1 },
          });
          expect(snapshot.campaign.grossRevenue.toFixed(2)).toBe('4.00');
          expect(tickets).toEqual([
            {
              number: 2,
              status: 'SOLD',
              buyerId: buyer.id,
              purchaseId,
            },
          ]);
          expect(credits).toHaveLength(1);
          expect(credits[0].amount.toFixed(2)).toBe(
            snapshot.netAmount.toFixed(2),
          );
          expect(events).toEqual([
            {
              providerEventId: `race-${run}-approval`,
              processed: true,
              errorMessage: null,
            },
          ]);
        } else {
          const terminal = winner === 'expiry' ? 'EXPIRED' : 'CANCELLED';
          expect(usages).toHaveLength(2);
          expect(usages).toEqual(
            expect.arrayContaining([
              { purchaseId, status: 'CANCELLED' },
              { purchaseId: successorId, status: 'RESERVED' },
            ]),
          );

          expect(snapshot).toMatchObject({
            status: terminal,
            activePurchaseKey: null,
            purchase: { status: terminal },
            campaign: { reservedNumbers: 1, soldNumbers: 0 },
          });
          expect(snapshot.campaign.grossRevenue.toFixed(2)).toBe('0.00');
          expect(tickets).toEqual([
            {
              number: 2,
              status: 'RESERVED',
              buyerId: competitor.id,
              purchaseId: successorId,
            },
          ]);
          expect(snapshot.ledgerEntries).toHaveLength(0);
          const late = events.find(
            (event) => event.providerEventId === `race-${run}-approval`,
          );
          expect(late?.processed).toBe(true);
          expect(late?.errorMessage).toBe('APPROVED_WITHOUT_TICKET');
          if (winner === 'expiry') {
            expect(events).toContainEqual({
              providerEventId: `race-${run}-expiry`,
              processed: true,
              errorMessage: null,
            });
          }
          expect(events).toHaveLength(2);
        }
      } finally {
        releaseApprovals.resolve();
        await Promise.allSettled(inFlight);
        create.mockRestore();
        cancel.mockRestore();
        get.mockRestore();
      }
    },
    15_000,
  );

  it('liquida cotas uma vez e registra apenas um estorno integral no extrato', async () => {
    const run = randomUUID();
    const externalReference = `pay-${run}`;
    const providerPaymentId = `ord-${run}`;
    const organizerPassword = `synthetic-organizer-${run}`;
    const [organizer, buyer] = await Promise.all([
      organizerFixture(`organizer-${run}@example.test`, organizerPassword),
      prisma.user.create({
        data: {
          name: 'Comprador Sintético',
          email: `buyer-${run}@example.test`,
          password: 'unusable-fixture-hash',
          role: 'BUYER',
        },
      }),
    ]);
    const campaign = await prisma.campaign.create({
      data: {
        title: 'Campanha sintética',
        slug: run,
        organizerId: organizer.id,
        totalNumbers: 10,
        numberPrice: 5,
        reservedNumbers: 2,
      },
    });
    const expiresAt = new Date(Date.now() + 1_800_000);
    const purchase = await prisma.purchase.create({
      data: {
        campaignId: campaign.id,
        buyerId: buyer.id,
        selectionMode: 'MANUAL',
        quantity: 2,
        unitPrice: 5,
        subtotal: 10,
        total: 10,
        expiresAt,
        status: 'AWAITING_PAYMENT',
      },
    });
    await prisma.ticket.createMany({
      data: [1, 2].map((number) => ({
        number,
        purchaseId: purchase.id,
        buyerId: buyer.id,
        campaignId: campaign.id,
        reservedUntil: expiresAt,
      })),
    });
    const payment = await prisma.payment.create({
      data: {
        purchaseId: purchase.id,
        buyerId: buyer.id,
        campaignId: campaign.id,
        organizerId: organizer.id,
        provider: 'MERCADO_PAGO',
        providerPaymentId,
        externalReference,
        activePurchaseKey: purchase.id,
        method: 'PIX',
        status: 'PENDING',
        amount: 10,
        platformFee: 0.29,
        gatewayFee: 0.1,
        netAmount: 9.61,
        expiresAt,
      },
    });

    const organizerToken = await login(organizer.email, organizerPassword);
    const ads = await prisma.sortexAdCampaign.create({
      data: {
        organizerId: organizer.id,
        campaignId: campaign.id,
        name: 'Mídia local sintética de teste',
        code: `ads-${run}`,
        status: 'SANDBOX_ACTIVE',
        objective: 'VISITS',
        channels: ['INSTAGRAM'],
        audience: {},
        location: {},
        creative: {},
        budget: '20.00',
        budgetType: 'TOTAL',
      },
    });
    const report = () =>
      request(app.getHttpServer() as Server)
        .get('/sortex-ads/confirmed-sales')
        .query({ campaignId: campaign.id, period: '30D' })
        .set('Authorization', `Bearer ${organizerToken}`)
        .expect('Cache-Control', 'private, no-store')
        .expect(200);
    for (const visitor of ['one', 'two'])
      await request(app.getHttpServer() as Server)
        .post(`/track/ads/${ads.code}`)
        .send({
          type: 'CLICK',
          channel: 'INSTAGRAM',
          visitorId: `qa-${visitor}`,
        })
        .expect(201);
    await expect(
      prisma.sortexAdEvent.count({ where: { adId: ads.id, type: 'CLICK' } }),
    ).resolves.toBe(2);
    await expect(
      prisma.purchase.findUniqueOrThrow({ where: { id: purchase.id } }),
    ).resolves.toMatchObject({ status: 'AWAITING_PAYMENT', confirmedAt: null });
    await report().expect(({ body }) => {
      expect(body).toMatchObject({
        source: 'SORTEX_CONFIRMED_PURCHASES',
        totals: {
          confirmedOrders: 0,
          buyers: 0,
          titlesSold: 0,
          paidOrderValue: '0.00',
        },
        daily: [],
        paidMedia: { status: 'UNAVAILABLE', roas: null },
      });
    });

    let status = 'processed';
    let detail = 'accredited';
    const order = jest
      .spyOn(Order.prototype, 'get')
      .mockImplementation(async () => ({
        id: providerPaymentId,
        external_reference: externalReference,
        total_amount: '10.00',
        status,
        status_detail: detail,
      }));
    function webhook(eventId: string) {
      const id = `${eventId}-${run}`;
      const ts = String(Math.floor(Date.now() / 1000));
      const requestId = randomUUID();
      const signature = createHmac('sha256', secret)
        .update(`id:${providerPaymentId};request-id:${requestId};ts:${ts};`)
        .digest('hex');
      return request(app.getHttpServer())
        .post('/webhooks/payments/mercado-pago')
        .query({ 'data.id': providerPaymentId })
        .set('x-signature', `ts=${ts},v1=${signature}`)
        .set('x-request-id', requestId)
        .send({ id, action: 'order.updated', data: { id: providerPaymentId } });
    }

    await webhook('approved')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ status: 'APPROVED' });
      });
    const settled = await report();
    const outcome = {
      confirmedOrders: 1,
      buyers: 1,
      titlesSold: 2,
      paidOrderValue: '10.00',
      averageOrderValue: '10.00',
    };
    expect(settled.body).toMatchObject({
      source: 'SORTEX_CONFIRMED_PURCHASES',
      totals: outcome,
      daily: [outcome],
      attribution: {
        channels: [
          { origin: 'AFFILIATE', confirmedOrders: 0 },
          { origin: 'UNKNOWN', ...outcome },
        ],
      },
      paidMedia: { status: 'UNAVAILABLE', roas: null },
    });
    await webhook('approved')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ duplicate: true });
      });
    expect(order).toHaveBeenCalledTimes(1);
    await report().expect(({ body }) => {
      expect(body).toEqual(settled.body);
    });

    await expect(
      prisma.ledgerEntry.count({
        where: {
          paymentId: payment.id,
          reference: `payment:${payment.id}:refund`,
        },
      }),
    ).resolves.toBe(0);

    detail = 'partially_refunded';
    await webhook('partial').expect(409);
    const partial = await prisma.paymentEvent.findUniqueOrThrow({
      where: {
        provider_providerEventId: {
          provider: 'MERCADO_PAGO',
          providerEventId: `partial-${run}`,
        },
      },
    });
    expect(partial).toMatchObject({ processed: false });
    expect(partial.errorMessage).toMatch(/Estorno parcial/);

    status = 'refunded';
    detail = 'refunded';
    await webhook('full')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ status: 'REFUNDED' });
      });
    await webhook('full-redelivery-with-new-id').expect(200);
    status = 'processed';
    detail = 'accredited';
    await webhook('late-approval')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({ status: 'REFUNDED' });
      });

    const snapshot = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: {
        campaign: true,
        purchase: { include: { tickets: true } },
        ledgerEntries: true,
      },
    });
    expect(snapshot.status).toBe('REFUNDED');
    expect(snapshot.refundedAt).toBeInstanceOf(Date);
    expect(snapshot.purchase.status).toBe('PAID');
    expect(
      snapshot.purchase.tickets
        .map(({ number, status }) => ({ number, status }))
        .sort((a, b) => a.number - b.number),
    ).toEqual([
      { number: 1, status: 'SOLD' },
      { number: 2, status: 'SOLD' },
    ]);
    expect(snapshot.campaign).toMatchObject({
      soldNumbers: 2,
      reservedNumbers: 0,
    });
    expect(snapshot.campaign.grossRevenue.toString()).toBe('10');
    const refunds = snapshot.ledgerEntries.filter(
      (entry) => entry.type === 'REFUND',
    );
    expect(refunds).toHaveLength(1);
    expect(refunds[0].amount.toFixed(2)).toBe('9.61');
    const account = await prisma.financialAccount.findUniqueOrThrow({
      where: {
        ownerType_ownerId_currency: {
          ownerType: 'ORGANIZER',
          ownerId: organizer.id,
          currency: 'BRL',
        },
      },
    });
    expect(account.pendingBalance.toString()).toBe('0');
    expect(account.availableBalance.toString()).toBe('0');
  });
  it('bloqueia Pix nativo sem prova e reutiliza a tentativa verificada do mesmo pedido', async () => {
    const run = randomUUID();
    const organizer = await organizerFixture(
      `native-organizer-${run}@example.test`,
    );
    const [buyer, { token: secondToken }] = buyers;
    const { token } = buyer;
    const campaign = await prisma.campaign.create({
      data: {
        title: 'Campanha de teste',
        slug: `native-${run}`,
        organizerId: organizer.id,
        totalNumbers: 10,
        numberPrice: 5,
        reservedNumbers: 1,
      },
    });
    const expiresAt = new Date(Date.now() + 1_800_000);
    const purchase = await prisma.purchase.create({
      data: {
        campaignId: campaign.id,
        buyerId: buyer.id,
        selectionMode: 'MANUAL',
        quantity: 1,
        unitPrice: 5,
        subtotal: 5,
        total: 5,
        expiresAt,
        status: 'AWAITING_PAYMENT',
      },
    });
    await prisma.ticket.create({
      data: {
        number: 2,
        purchaseId: purchase.id,
        buyerId: buyer.id,
        campaignId: campaign.id,
        reservedUntil: expiresAt,
      },
    });
    const providerPaymentId = `native-${run}`;
    const eventId = `native-approved-${run}`;
    function notice(externalReference: string) {
      const ts = String(Math.floor(Date.now() / 1000));
      const requestId = randomUUID();
      const signature = createHmac('sha256', secret)
        .update(`id:${providerPaymentId};request-id:${requestId};ts:${ts};`)
        .digest('hex');
      return request(app.getHttpServer())
        .post('/webhooks/payments/mercado-pago')
        .query({ 'data.id': providerPaymentId })
        .set('x-request-id', requestId)
        .set('x-signature', `ts=${ts},v1=${signature}`)
        .send({
          id: eventId,
          action: 'order.processed',
          data: {
            id: providerPaymentId,
            external_reference: externalReference,
          },
        });
    }
    const lookup = jest.spyOn(Order.prototype, 'get');
    const providerExpiry = new Date(Date.now() + 30 * 60_000).toISOString();
    const sdk = jest
      .spyOn(Order.prototype, 'create')
      .mockImplementation(async ({ body }) => {
        if (!body.external_reference)
          throw new Error('Fixture sem referência.');
        const lookupCount = lookup.mock.calls.length;
        // The callback arrives while create() is still waiting for the SDK
        // response, before providerPaymentId is persisted.
        await notice(body.external_reference).expect(503);
        expect(lookup).toHaveBeenCalledTimes(lookupCount);
        const early = await prisma.paymentEvent.findUniqueOrThrow({
          where: {
            provider_providerEventId: {
              provider: 'MERCADO_PAGO',
              providerEventId: eventId,
            },
          },
        });
        expect(early).toMatchObject({
          processed: false,
          paymentId: null,
          errorMessage: 'ORDER_LINK_PENDING',
        });
        return {
          id: providerPaymentId,
          external_reference: body.external_reference,
          total_amount: body.total_amount,
          status: 'action_required',
          status_detail: 'waiting_transfer',
          transactions: {
            payments: [
              {
                date_of_expiration: providerExpiry,
                payment_method: {
                  type: 'bank_transfer',
                  ticket_url:
                    'https://www.mercadopago.com.br/sandbox/payments/1234/ticket',
                  qr_code: 'synthetic-must-not-be-exposed',
                },
              },
            ],
          },
        };
      });
    const nativeUrl = '/payments/native-sandbox-pix';
    const send = () =>
      request(app.getHttpServer())
        .post(nativeUrl)
        .auth(token, { type: 'bearer' })
        .send({ purchaseId: purchase.id, acceptedTerms: true });
    const env = { ...process.env };
    try {
      process.env.ENABLE_NATIVE_SANDBOX_PIX = '1';
      process.env.NEON_BRANCH_ID = 'br-weathered-forest-bccwn49d';
      process.env.API_URL =
        'https://br-weathered-forest-bccwn49d-sortexqa.compute.c-16.us-east-1.aws.neon.tech';
      process.env.FEATURE_REAL_PAYMENTS = 'false';
      process.env.FEATURE_PAYOUTS = 'false';
      delete process.env.MERCADO_PAGO_VERIFIED_TEST_TOKEN_SHA256;
      await request(app.getHttpServer())
        .get(nativeUrl + '/config')
        .expect(401);
      await request(app.getHttpServer())
        .get(nativeUrl + '/config')
        .auth(token, { type: 'bearer' })
        .expect(200, {
          enabled: false,
          environment: 'sandbox',
          method: 'PIX',
          provider: 'MERCADO_PAGO',
        });
      await send().expect(503);
      expect(sdk).not.toHaveBeenCalled();
      expect(
        await prisma.payment.count({ where: { purchaseId: purchase.id } }),
      ).toBe(0);

      process.env.MERCADO_PAGO_VERIFIED_TEST_TOKEN_SHA256 = createHash('sha256')
        .update(process.env.MERCADO_PAGO_ACCESS_TOKEN!)
        .digest('hex');
      const first = await send().expect(201);
      const record = first.body as { id: string };
      expect(first.body).toEqual({
        id: expect.any(String),
        purchaseId: purchase.id,
        amount: 5,
        status: 'PENDING',
        environment: 'sandbox',
        expiresAt: expect.any(String),
        pixExpiresAt: providerExpiry,
        serverNow: expect.any(String),
        awaitingProvider: false,
      });
      const { serverNow: _firstClock, ...stable } = first.body;
      await send()
        .expect(201)
        .expect(({ body }) => expect(body).toMatchObject(stable));
      expect(sdk).toHaveBeenCalledTimes(1);
      expect(
        await prisma.payment.count({ where: { purchaseId: purchase.id } }),
      ).toBe(1);
      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: record.id },
      });
      expect(stored).toMatchObject({
        method: 'PIX',
        pixCopyPaste: null,
        metadata: { nativeSandboxPix: true },
      });
      await request(app.getHttpServer())
        .get(nativeUrl + '/purchase/' + purchase.id)
        .auth(token, { type: 'bearer' })
        .expect(200)
        .expect(({ body }) => expect(body).toMatchObject(stable));
      await request(app.getHttpServer())
        .get(nativeUrl + '/purchase/' + purchase.id)
        .auth(secondToken, { type: 'bearer' })
        .expect(200)
        .expect(({ text }) => {
          // Express represents a null result as an empty successful response.
          expect(['', 'null']).toContain(text);
        });
      const lookupCount = lookup.mock.calls.length;
      lookup.mockResolvedValueOnce({
        id: providerPaymentId,
        external_reference: stored.externalReference,
        total_amount: '5.00',
        status: 'processed',
        status_detail: 'accredited',
      });
      await notice(stored.externalReference).expect(200, {
        received: true,
        duplicate: false,
        status: 'APPROVED',
      });
      await notice(stored.externalReference).expect(200, {
        received: true,
        duplicate: true,
      });
      expect(lookup).toHaveBeenCalledTimes(lookupCount + 1);
      expect(
        await prisma.paymentEvent.findMany({
          where: { provider: 'MERCADO_PAGO', providerEventId: eventId },
          select: { processed: true, paymentId: true, errorMessage: true },
        }),
      ).toEqual([
        { processed: true, paymentId: record.id, errorMessage: null },
      ]);
      const [mobile, web] = await Promise.all([
        request(app.getHttpServer())
          .get(nativeUrl + '/purchase/' + purchase.id)
          .auth(token, { type: 'bearer' })
          .expect(200),
        request(app.getHttpServer())
          .get('/payments/purchase/' + purchase.id)
          .auth(token, { type: 'bearer' })
          .expect(200),
      ]);
      for (const { body } of [mobile, web])
        expect(body).toMatchObject({
          id: record.id,
          purchaseId: purchase.id,
          status: 'APPROVED',
        });
      expect(web.body.purchase.tickets).toEqual([
        { number: 2, status: 'SOLD' },
      ]);
      expect(
        await prisma.ledgerEntry.count({
          where: {
            paymentId: record.id,
            reference: `payment:${record.id}:organizer-net`,
          },
        }),
      ).toBe(1);
    } finally {
      process.env = env;
      sdk.mockRestore();
    }
  });
  it.each([
    ['no prazo', -1000],
    ['fora do prazo', 1000],
  ] as const)(
    'classifica por data do provedor quando o aviso chega tarde: %s',
    async (_name, difference) => {
      const run = randomUUID();
      const server = app.getHttpServer() as Server;
      const [{ id: buyerId }] = buyers;
      const owner = await organizerFixture(`deadline-${run}@example.test`);
      const campaign = await prisma.campaign.create({
        data: {
          organizerId: owner.id,
          title: 'Campanha sintética de prazo',
          slug: `deadline-${run}`,
          status: 'PUBLISHED',
          numberPrice: 5,
          totalNumbers: 10,
          reservedNumbers: 1,
        },
      });
      const cutoff = new Date(Date.now() - 180_000);
      const expiresAt = new Date(cutoff.getTime() + 60_000);
      const createdAt = new Date(cutoff.getTime() - 30 * 60_000);
      const approvedAt = new Date(cutoff.getTime() + difference);
      const purchase = await prisma.purchase.create({
        data: {
          buyerId,
          campaignId: campaign.id,
          quantity: 1,
          selectionMode: 'MANUAL',
          unitPrice: 5,
          subtotal: 5,
          discount: 0,
          total: 5,
          expiresAt,
          createdAt,
          status: 'AWAITING_PAYMENT',
        },
      });
      await prisma.ticket.create({
        data: {
          campaignId: campaign.id,
          buyerId,
          purchaseId: purchase.id,
          number: 2,
          status: 'RESERVED',
          reservedUntil: expiresAt,
        },
      });
      const row = await prisma.payment.create({
        data: {
          buyerId,
          campaignId: campaign.id,
          organizerId: owner.id,
          purchaseId: purchase.id,
          provider: 'MERCADO_PAGO',
          providerPaymentId: `deadline-order-${run}`,
          externalReference: `deadline-ref-${run}`,
          activePurchaseKey: purchase.id,
          method: 'PIX',
          status: 'PENDING',
          amount: 5,
          netAmount: 5,
          createdAt,
          expiresAt,
          metadata: {
            requiresProviderPixExpiry: true,
            providerPixExpiresAt: cutoff.toISOString(),
          },
        },
      });
      const lookup = jest.spyOn(Order.prototype, 'get').mockResolvedValue({
        id: row.providerPaymentId!,
        external_reference: row.externalReference,
        total_amount: '5.00',
        created_date: createdAt.toISOString(),
        status: 'processed',
        status_detail: 'accredited',
        transactions: {
          payments: [
            {
              amount: '5.00',
              status: 'processed',
              status_detail: 'accredited',
              date_of_expiration: cutoff.toISOString(),
              date_approved: approvedAt.toISOString(),
            } as NonNullable<
              NonNullable<
                Awaited<ReturnType<Order['get']>>['transactions']
              >['payments']
            >[number],
          ],
        },
      });
      const notify = () => {
        const ts = String(Math.floor(Date.now() / 1000));
        const rid = randomUUID();
        const digest = createHmac('sha256', secret)
          .update(`id:${row.providerPaymentId};request-id:${rid};ts:${ts};`)
          .digest('hex');
        return request(server)
          .post('/webhooks/payments/mercado-pago')
          .query({ 'data.id': row.providerPaymentId! })
          .set('x-request-id', rid)
          .set('x-signature', `ts=${ts},v1=${digest}`)
          .send({
            id: `deadline-event-${run}`,
            action: 'order.updated',
            data: { id: row.providerPaymentId },
          });
      };
      try {
        if (difference < 0) {
          const batch = await Promise.all(
            Array.from({ length: 12 }, () => notify()),
          );
          expect(batch.every((reply) => reply.status === 200)).toBe(true);
          expect(
            batch.filter((reply) => reply.body.duplicate === false),
          ).toHaveLength(1);
        } else {
          await notify().expect(409);
          await notify().expect(200, { received: true, duplicate: true });
        }
        const updated = await prisma.payment.findUniqueOrThrow({
          where: { id: row.id },
          include: {
            purchase: true,
            expirationReview: true,
            campaign: true,
            ledgerEntries: true,
          },
        });
        const sold = await prisma.ticket.count({
          where: { purchaseId: purchase.id, status: 'SOLD' },
        });
        if (difference < 0) {
          expect(updated.approvedAt).toEqual(approvedAt);
          expect(updated.campaign.grossRevenue.toFixed(2)).toBe('5.00');
          expect(
            updated.ledgerEntries.filter(
              ({ type }) => type === 'ORGANIZER_NET_REVENUE',
            ),
          ).toHaveLength(1);
          expect(updated.expirationReview).toBeNull();
          expect(sold).toBe(1);
        } else {
          expect(updated.campaign.grossRevenue.toFixed(2)).toBe('0.00');
          expect(updated.ledgerEntries).toHaveLength(0);
          expect(updated.expirationReview).toMatchObject({
            state: 'MANUAL',
            reason: 'APPROVED_WITHOUT_TICKET',
          });
          expect(sold).toBe(0);
          expect(
            await prisma.ticket.count({
              where: { purchaseId: purchase.id, status: 'RESERVED' },
            }),
          ).toBe(1);
        }
      } finally {
        lookup.mockRestore();
      }
    },
  );

  it('libera somente a cota sem pagamento após expiração e admite um único comprador na nova disputa', async () => {
    const run = randomUUID();
    const owner = await organizerFixture(`reuse-organizer-${run}@example.test`);
    const [previous, competitorA, competitorB] = buyers;
    const accessTokens = buyers.map(({ token }) => token);
    await prisma.organizerProfile.create({
      data: {
        userId: owner.id,
        fullName: 'Responsável sintético',
        cpf: '00000000000',
        phone: '00000000000',
        verificationStatus: 'VERIFIED',
      },
    });
    const campaign = await prisma.campaign.create({
      data: {
        title: 'Campanha sintética de expiração',
        slug: `reuse-${run}`,
        organizerId: owner.id,
        totalNumbers: 10,
        numberPrice: 1,
        numberSelectionMode: 'MANUAL',
        status: 'PUBLISHED',
      },
    });
    const reserve = (token: string, number: number) =>
      request(app.getHttpServer())
        .post('/purchases/reserve-manual')
        .auth(token, { type: 'bearer' })
        .send({
          campaignId: campaign.id,
          numbers: [number],
          idempotencyKey: randomUUID(),
        });
    const { body: old } = await reserve(accessTokens[0], 2).expect(201);
    const { body: pending } = await reserve(accessTokens[0], 3).expect(201);
    const oldId = (old as { id: string }).id;
    const pendingId = (pending as { id: string }).id;
    const expiredAt = new Date(Date.now() - 30_000);
    const pendingPayment = await prisma.payment.create({
      data: {
        buyerId: previous.id,
        campaignId: campaign.id,
        organizerId: owner.id,
        purchaseId: pendingId,
        activePurchaseKey: pendingId,
        externalReference: `fixture-pending-${run}`,
        provider: 'MERCADO_PAGO',
        method: 'PIX',
        status: 'PENDING',
        amount: 1,
        netAmount: 1,
        expiresAt: expiredAt,
      },
    });
    // Backdate only records in this disposable database; no sleeps or provider calls.
    await prisma.$transaction([
      prisma.purchase.updateMany({
        where: { id: { in: [oldId, pendingId] } },
        data: { expiresAt: expiredAt },
      }),
      prisma.ticket.updateMany({
        where: { purchaseId: { in: [oldId, pendingId] } },
        data: { reservedUntil: expiredAt },
      }),
    ]);
    const publicPath = '/public/campaigns/' + campaign.slug;
    await request(app.getHttpServer())
      .get(publicPath + '/availability')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          availableNumbers: 9,
          reservedNumbers: 1,
          soldNumbers: 0,
        });
      });
    for (const [number, status] of [
      [2, 'AVAILABLE'],
      [3, 'RESERVED'],
    ] as const) {
      await request(app.getHttpServer())
        .get(publicPath + '/numbers')
        .query({ search: number })
        .expect(200)
        .expect(({ body }) => expect(body.items).toEqual([{ number, status }]));
    }

    const responses = await Promise.all([
      reserve(accessTokens[1], 2),
      reserve(accessTokens[2], 2),
    ]);
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 409]);
    const winner = responses.find(({ status }) => status === 201)!.body as {
      id: string;
      buyerId: string;
    };
    expect([competitorA.id, competitorB.id]).toContain(winner.buyerId);

    const [purchases, tickets, after] = await Promise.all([
      prisma.purchase.findMany({
        where: { campaignId: campaign.id },
        select: { id: true, status: true },
      }),
      prisma.ticket.findMany({
        where: { campaignId: campaign.id },
        orderBy: { number: 'asc' },
        select: { number: true, purchaseId: true, buyerId: true, status: true },
      }),
      prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } }),
    ]);
    expect(purchases).toHaveLength(3);
    expect(purchases).toEqual(
      expect.arrayContaining([
        { id: oldId, status: 'EXPIRED' },
        { id: pendingId, status: 'AWAITING_PAYMENT' },
        { id: winner.id, status: 'AWAITING_PAYMENT' },
      ]),
    );
    expect(tickets).toEqual([
      {
        number: 2,
        purchaseId: winner.id,
        buyerId: winner.buyerId,
        status: 'RESERVED',
      },
      {
        number: 3,
        purchaseId: pendingId,
        buyerId: previous.id,
        status: 'RESERVED',
      },
    ]);
    expect(after).toMatchObject({ reservedNumbers: 2, soldNumbers: 0 });
    expect(
      await prisma.payment.findMany({
        where: { campaignId: campaign.id },
        select: { id: true, status: true },
      }),
    ).toEqual([{ id: pendingPayment.id, status: 'PENDING' }]);
    expect(
      await prisma.ledgerEntry.count({ where: { campaignId: campaign.id } }),
    ).toBe(0);
  });
});
