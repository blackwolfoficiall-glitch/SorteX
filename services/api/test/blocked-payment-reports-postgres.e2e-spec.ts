import type { INestApplication } from '@nestjs/common';
import { hash } from 'bcrypt';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { join } from 'node:path';
import request from 'supertest';
import { createApplication } from '../src/application';
import { PrismaService } from '../src/prisma/prisma.service';

const db = process.env.SORTEX_BLOCKED_PAYMENT_REPORT_TEST_DATABASE_URL;
if (db) {
  const url = new URL(db);
  if (
    url.protocol !== 'postgresql:' ||
    url.hostname !== '127.0.0.1' ||
    !/^\/sortex_blocked_payment_report_test_[a-z0-9_]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error(
      'Use a disposable IPv4 database named sortex_blocked_payment_report_test_*.',
    );
}
const isolated = db ? describe : describe.skip;
const base = '/admin/blocked-payment-reviews';

isolated(
  'Blocked payment report on disposable PostgreSQL and loopback HTTP',
  () => {
    jest.setTimeout(35_000);
    const prior = process.env;
    let app: INestApplication;
    let prisma: PrismaService;
    let admin: string, reader: string, owner: string, other: string;
    let campaignId: string;
    const ids: Record<string, string> = {};
    const reference = new Date('2026-01-02T02:30:00Z');
    let entities: { buyerId: string; ownerId: string };
    const server = () => request(app.getHttpServer() as Server);

    async function fixture(key: string, confirmed = false, flagged = false) {
      const purchase = await prisma.purchase.create({
        data: {
          campaignId,
          buyerId: entities.buyerId,
          status: confirmed ? 'PAID' : 'AWAITING_PAYMENT',
          selectionMode: 'MANUAL',
          quantity: 1,
          unitPrice: 10.75,
          subtotal: 10.75,
          total: 10.75,
          expiresAt: new Date('2026-01-02T02:40:00Z'),
          confirmedAt: confirmed ? new Date('2026-01-02T02:00:00Z') : null,
        },
      });
      const payment = await prisma.payment.create({
        data: {
          purchaseId: purchase.id,
          campaignId,
          buyerId: entities.buyerId,
          organizerId: entities.ownerId,
          provider: 'MERCADO_PAGO',
          externalReference: randomUUID(),
          status: confirmed ? 'APPROVED' : 'PENDING',
          method: 'PIX',
          amount: 10.75,
          netAmount: 10.75,
          ...(flagged && { metadata: { campaignBlockManualReview: true } }),
          approvedAt: confirmed ? purchase.confirmedAt : null,
          pixCopyPaste: 'fixture-confidential-code',
        },
      });
      await prisma.ticket.create({
        data: {
          purchaseId: purchase.id,
          campaignId,
          buyerId: entities.buyerId,
          number: Number(Object.keys(ids).length) + 1,
          status: confirmed ? 'SOLD' : 'RESERVED',
        },
      });
      ids[key] = payment.id;
    }

    async function record(
      key: string,
      late: boolean,
      confirmed = false,
      date = reference,
    ) {
      await prisma.auditLog.create({
        data: {
          entityType: 'PAYMENT',
          entityId: ids[key],
          action: late
            ? 'CAMPAIGN_BLOCK_PROVIDER_APPROVAL_REVIEW'
            : 'CAMPAIGN_BLOCK_PAYMENT_REVIEW',
          createdAt: date,
          metadata: {
            phase: confirmed ? 'CONFIRMED_REVIEW' : 'PROVIDER_CLOSURE_REQUIRED',
          },
        },
      });
    }

    beforeAll(async () => {
      process.env = {
        ...prior,
        DATABASE_URL: db!,
        APP_ENV: 'staging',
        PAYMENT_ENV: 'sandbox',
        FEATURE_REAL_PAYMENTS: 'false',
        INTEGRATIONS_MODE: 'sandbox',
        EMAIL_DELIVERY_MODE: 'disabled',
        UPLOADS_DISABLED: 'true',
        JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
        JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
        SORTEX_BLOCKED_PAYMENT_REVIEW_ALERT_DAYS: '7',
      };
      app = await createApplication();
      await app.listen(0, '127.0.0.1');
      prisma = app.get(PrismaService);
      if (await prisma.user.count())
        throw new Error('DB must be empty before fixture.');
      const password = randomBytes(16).toString('hex');
      const digest = await hash(password, 4);
      const account = (
        email: string,
        role: 'ORGANIZER' | 'BUYER' | 'ADMIN',
        write = false,
      ) =>
        prisma.user.create({
          data: {
            name: 'Pessoa sintética',
            email,
            password: digest,
            role,
            verified: true,
            ...(role === 'ADMIN'
              ? {
                  adminTeamRole: 'FINANCE' as const,
                  adminPermissions: (write
                    ? ['FINANCE_READ', 'FINANCE_WRITE']
                    : ['FINANCE_READ']) as ('FINANCE_READ' | 'FINANCE_WRITE')[],
                }
              : {}),
          },
        });
      const [operator, read, member, outsider, buyer] = await Promise.all([
        account('admin@example.test', 'ADMIN', true),
        account('reader@example.test', 'ADMIN'),
        account('owner@example.test', 'ORGANIZER'),
        account('other@example.test', 'ORGANIZER'),
        account('buyer@example.test', 'BUYER'),
      ]);
      entities = { buyerId: buyer.id, ownerId: member.id };
      async function login(email: string) {
        const reply = await server()
          .post('/auth/login')
          .send({ email, password })
          .expect(201);
        return reply.body.accessToken as string;
      }
      [admin, reader, owner, other] = await Promise.all(
        [operator, read, member, outsider].map((u) => login(u.email)),
      );
      const campaign = await prisma.campaign.create({
        data: {
          title: '=Planilha, "fórmula"',
          organizerId: member.id,
          slug: randomUUID(),
          publicationBlocked: true,
        },
      });
      campaignId = campaign.id;

      // Temporarily bypass the new triggers to simulate rows predating the migration.
      try {
        await prisma.$executeRaw`ALTER TABLE "Payment" DISABLE TRIGGER "blocked_payment_metadata_projection"`;
        await prisma.$executeRaw`ALTER TABLE "AuditLog" DISABLE TRIGGER "blocked_payment_audit_projection"`;
        await fixture('metadata', false, true);
        await fixture('confirmed', true);
        await fixture('pending');
        await fixture('late');
        await fixture('unrelated');
        await record('confirmed', false, true);
        await record('pending', false);
        await record('late', true, false, new Date('2026-02-01T15:00:00Z'));
        const migration = readFileSync(
          join(
            __dirname,
            '../prisma/migrations/20261129100200_blocked_payment_review/migration.sql',
          ),
          'utf8',
        );
        const sql =
          /INSERT INTO "BlockedPaymentReview" \("paymentId", "phase", "blockedAt", "auditAt", "auditId"\)\nSELECT .*?;/s.exec(
            migration,
          )?.[0];
        if (!sql)
          throw new Error('Could not read original SQL backfill statement.');
        await prisma.$executeRawUnsafe(sql);
      } finally {
        await prisma.$executeRaw`ALTER TABLE "Payment" ENABLE TRIGGER "blocked_payment_metadata_projection"`;
        await prisma.$executeRaw`ALTER TABLE "AuditLog" ENABLE TRIGGER "blocked_payment_audit_projection"`;
      }
    });
    afterAll(async () => {
      try {
        await app?.close();
        await prisma?.$disconnect();
      } finally {
        process.env = prior;
      }
    });

    it('backfills the authoritative audit/metadata union, leaves unknown block dates unknown, and matches SQL parity', async () => {
      const sql = readFileSync(
        join(__dirname, '../scripts/check-blocked-payment-review-parity.sql'),
        'utf8',
      );
      const [parity] = await prisma.$queryRawUnsafe<
        {
          expected_report: bigint;
          flagged_metadata: bigint;
          reconciled: boolean;
          date_mismatch: bigint;
        }[]
      >(sql);
      expect(parity).toMatchObject({
        flagged_metadata: 1n,
        expected_report: 4n,
        reconciled: true,
        date_mismatch: 0n,
      });
      const data = await server()
        .get(base)
        .auth(reader, { type: 'bearer' })
        .expect(200);
      expect(data.body.count).toBe(4);
      expect(data.body.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            paymentId: ids.late,
            blockedAt: null,
            phase: 'PROVIDER_CLOSURE_REQUIRED',
          }),
          expect.objectContaining({ paymentId: ids.metadata, blockedAt: null }),
          expect.objectContaining({
            paymentId: ids.confirmed,
            blockedAt: reference.toISOString(),
            phase: 'CONFIRMED_REVIEW',
          }),
        ]),
      );
      expect(data.body.totals).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            phase: 'CONFIRMED_REVIEW',
            currency: 'BRL',
            amount: '10.75',
            count: 1,
          }),
          expect.objectContaining({
            phase: 'PROVIDER_CLOSURE_REQUIRED',
            currency: 'BRL',
            amount: '32.25',
            count: 3,
          }),
        ]),
      );
    });

    it('uses Brasília civil date filters, campaign, phase, age and exact totals', async () => {
      const data = await server()
        .get(base)
        .auth(reader, { type: 'bearer' })
        .query({
          campaignId,
          from: '2026-01-01',
          to: '2026-01-01',
          phase: 'PROVIDER_CLOSURE_REQUIRED',
        })
        .expect(200);
      expect(data.body).toMatchObject({
        count: 1,
        overdue: 1,
        items: [{ paymentId: ids.pending, overdue: true }],
        totals: [
          {
            phase: 'PROVIDER_CLOSURE_REQUIRED',
            currency: 'BRL',
            amount: '10.75',
            count: 1,
          },
        ],
      });
      await server()
        .get(base)
        .auth(reader, { type: 'bearer' })
        .query({ from: '2026-02-30' })
        .expect(400);
    });

    it('enforces read/write permissions, neutralizes formulas in CSV, and excludes buyer and gateway data', async () => {
      await server().get(base).expect(401);
      await server().get(base).auth(owner, { type: 'bearer' }).expect(403);
      await server()
        .get(base + '/export.csv')
        .auth(reader, { type: 'bearer' })
        .expect(403);
      await server()
        .patch(base + '/' + ids.pending)
        .auth(reader, { type: 'bearer' })
        .send({ status: 'REVIEWED', revision: 0 })
        .expect(403);
      const csv = await server()
        .get(base + '/export.csv')
        .auth(admin, { type: 'bearer' })
        .expect(200)
        .expect('Content-Type', /text\/csv/)
        .expect('Content-Disposition', /attachment/);
      expect(csv.text).toContain('"\'=Planilha, ""fórmula"""');
      expect(csv.text).not.toContain('buyer@example.test');
      expect(csv.text).not.toContain('fixture-confidential-code');
    });

    it('records revisions and audit history without mutating a confirmed payment or its sold tickets', async () => {
      const before = await prisma.payment.findUniqueOrThrow({
        where: { id: ids.confirmed },
        include: { purchase: { include: { tickets: true } } },
      });
      const edit = (payload: object) =>
        server()
          .patch(base + '/' + before.id)
          .auth(admin, { type: 'bearer' })
          .send(payload);
      await edit({
        status: 'IN_REVIEW',
        revision: 0,
        note: 'Conferência documental.',
      }).expect(200);
      await edit({
        status: 'REVIEWED',
        revision: 0,
        note: 'Versão antiga',
      }).expect(409);
      const history = await server()
        .get(base + '/' + before.id + '/history')
        .auth(reader, { type: 'bearer' })
        .expect(200);
      expect(history.body).toMatchObject({
        status: 'IN_REVIEW',
        revision: 1,
        history: [{ note: 'Conferência documental.', status: 'IN_REVIEW' }],
      });
      expect(
        await prisma.payment.findUnique({
          where: { id: before.id },
          include: { purchase: { include: { tickets: true } } },
        }),
      ).toEqual(before);
    });

    it('projects new facts idempotently and exposes only the owner campaign minimum', async () => {
      await fixture('new', false, true);
      await record('new', true, false, new Date('2026-03-01T15:00:00Z'));
      await record('new', false, false, reference);
      await record('new', true, false, new Date('2026-04-01T15:00:00Z'));
      expect(
        await prisma.blockedPaymentReview.findMany({
          where: { paymentId: ids.new },
          select: { phase: true, blockedAt: true },
        }),
      ).toEqual([{ phase: 'PROVIDER_CLOSURE_REQUIRED', blockedAt: reference }]);
      const route =
        '/payments/organizer/campaigns/' +
        campaignId +
        '/blocked-payment-reviews';
      await server().get(route).auth(other, { type: 'bearer' }).expect(404);
      const summary = await server()
        .get(route)
        .auth(owner, { type: 'bearer' })
        .expect(200);
      expect(summary.body.count).toBe(5);
      expect(JSON.stringify(summary.body)).not.toMatch(
        /Conferência documental|fixture-confidential-code|buyer@example.test/,
      );
    });
  },
);
