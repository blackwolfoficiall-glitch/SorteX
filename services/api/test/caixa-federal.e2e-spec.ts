import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AdminTeamRole, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { AuthModule } from '../src/auth/auth.module';
import { DrawsModule } from '../src/draws/draws.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { trustedLottery } from '../src/draws/lottery-review-proof';

const isolatedUrl = process.env.SORTEX_FEDERAL_TEST_DATABASE_URL;
if (isolatedUrl) {
  const url = new URL(isolatedUrl);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/sortex_federal_[a-z0-9_]+$/.test(url.pathname)
  )
    throw new Error(
      'Federal tests require a loopback sortex_federal_* database.',
    );
  process.env.DATABASE_URL = isolatedUrl;
}
const isolated = isolatedUrl ? describe : describe.skip;
isolated('CAIXA Federal HTTP and isolated PostgreSQL', () => {
  let app: INestApplication;
  let db: PrismaService;
  let adminToken: string;
  let buyerToken: string;
  let editorToken: string;
  let reviewerToken: string;
  const savedManualIds: string[] = [];
  let importedId: string | undefined;
  const userIds: string[] = [];
  const importPath = '/admin/lottery-draws/import/caixa';
  const previousFlag = process.env.CAIXA_FEDERAL_IMPORT_ENABLED;

  beforeAll(async () => {
    process.env.CAIXA_FEDERAL_IMPORT_ENABLED = 'false';
    const module = await Test.createTestingModule({
      imports: [AuthModule, DrawsModule],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    db = app.get(PrismaService);
    const password = `Fixture!${randomUUID()}`;
    const hash = await bcrypt.hash(password, 10);
    for (const [actor, role] of [
      ['author', UserRole.ADMIN],
      ['editor', UserRole.ADMIN],
      ['reviewer', UserRole.ADMIN],
      ['buyer', UserRole.BUYER],
    ] as const) {
      const user = await db.user.create({
        data: {
          name: 'Conta sintética Federal',
          email: `${randomUUID()}@example.test`,
          password: hash,
          verified: true,
          status: 'ACTIVE',
          isActive: true,
          role,
          ...(role === UserRole.ADMIN && {
            adminTeamRole: AdminTeamRole.SUPERADMIN,
          }),
        },
      });
      userIds.push(user.id);
      const login = await request(app.getHttpServer())
        .post(role === UserRole.ADMIN ? '/auth/admin-login' : '/auth/login')
        .send({ email: user.email, password })
        .expect(201);
      const accessToken = String(login.body.accessToken);
      if (actor === 'author') adminToken = accessToken;
      else if (actor === 'editor') editorToken = accessToken;
      else if (actor === 'reviewer') reviewerToken = accessToken;
      else buyerToken = accessToken;
    }
  }, 15_000);

  afterAll(async () => {
    if (previousFlag === undefined)
      delete process.env.CAIXA_FEDERAL_IMPORT_ENABLED;
    else process.env.CAIXA_FEDERAL_IMPORT_ENABLED = previousFlag;
    if (db && importedId) {
      await db.auditLog.deleteMany({
        where: { entityType: 'LotteryDraw', entityId: importedId },
      });
      await db.lotteryDraw.delete({ where: { id: importedId } });
    }
    if (db && savedManualIds.length) {
      await db.auditLog.deleteMany({
        where: { entityType: 'LotteryDraw', entityId: { in: savedManualIds } },
      });
      await db.lotteryDraw.deleteMany({
        where: { id: { in: savedManualIds } },
      });
    }
    if (db && userIds.length) {
      await db.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await app?.close();
  });

  it('rejects unauthenticated calls and buyers before contacting CAIXA', async () => {
    await request(app.getHttpServer())
      .post(importPath)
      .send({ extractionNumber: '6091' })
      .expect(401);
    await request(app.getHttpServer())
      .post(importPath)
      .auth(buyerToken, { type: 'bearer' })
      .send({ extractionNumber: '6091' })
      .expect(403);
  });
  it('rejects malformed IDs and keeps the integration disabled unless explicitly enabled', async () => {
    await request(app.getHttpServer())
      .post(importPath)
      .auth(adminToken, { type: 'bearer' })
      .send({ extractionNumber: '6091/teste' })
      .expect(400);
    await request(app.getHttpServer())
      .post(importPath)
      .auth(adminToken, { type: 'bearer' })
      .send({ extractionNumber: '6091' })
      .expect(503);
  });
  it('limits transport retries to three and never records an unavailable or malformed response', async () => {
    process.env.CAIXA_FEDERAL_IMPORT_ENABLED = 'true';
    const fetchProvider = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({}, { status: 503 }));
    try {
      const missing = await request(app.getHttpServer())
        .post(importPath)
        .auth(adminToken, { type: 'bearer' })
        .send({ extractionNumber: '898989898' })
        .expect(502);
      expect(missing.body.message).toMatch(/três tentativas.*manualmente/);
      expect(fetchProvider).toHaveBeenCalledTimes(3);
      expect(
        await db.lotteryDraw.count({
          where: { extractionNumber: '898989898' },
        }),
      ).toBe(0);

      fetchProvider.mockClear().mockResolvedValueOnce(
        Response.json({
          numero: 898989899,
          tipoJogo: 'LOTERIA_FEDERAL',
          dataApuracao: '31/02/2026',
          listaDezenas: ['00001', '00002', '00003', '00004', '00005'],
        }),
      );
      await request(app.getHttpServer())
        .post(importPath)
        .auth(adminToken, { type: 'bearer' })
        .send({ extractionNumber: '898989899' })
        .expect(502);
      expect(fetchProvider).toHaveBeenCalledTimes(1);
      expect(
        await db.lotteryDraw.count({
          where: { extractionNumber: '898989899' },
        }),
      ).toBe(0);

      fetchProvider
        .mockClear()
        .mockRejectedValueOnce(new TypeError('synthetic transport failure'))
        .mockResolvedValueOnce(Response.json({}, { status: 429 }))
        .mockResolvedValueOnce(
          Response.json({
            numero: 898989897,
            tipoJogo: 'LOTERIA_FEDERAL',
            dataApuracao: '21/11/2026',
            listaDezenas: ['00001', '00002', '00003', '00004', '00005'],
          }),
        );
      const result = await request(app.getHttpServer())
        .post(importPath)
        .auth(adminToken, { type: 'bearer' })
        .send({ extractionNumber: '898989897' })
        .expect(201);
      savedManualIds.push(String(result.body.id));
      expect(fetchProvider).toHaveBeenCalledTimes(3);
      expect(result.body).toMatchObject({
        sourceType: 'OFFICIAL_API',
        status: 'PENDING_REVIEW',
      });
      await expect(
        trustedLottery(db, String(result.body.id)),
      ).rejects.toMatchObject({ status: 400 });
      await request(app.getHttpServer())
        .post('/admin/lottery-draws/' + result.body.id + '/verify')
        .auth(adminToken, { type: 'bearer' })
        .send({ reason: 'Prova oficial sintética' })
        .expect(201);
      await expect(
        trustedLottery(db, String(result.body.id)),
      ).resolves.toMatchObject({ status: 'VERIFIED' });
    } finally {
      fetchProvider.mockRestore();
      process.env.CAIXA_FEDERAL_IMPORT_ENABLED = 'false';
    }
  });

  it('enforces separate entry and review; approved proof survives locking but detects any changed prize', async () => {
    const created = await request(app.getHttpServer())
      .post('/admin/lottery-draws')
      .auth(adminToken, { type: 'bearer' })
      .send({
        extractionNumber: '787878787',
        drawDate: '2026-11-21T18:00:00.000Z',
        firstPrize: '00001',
        secondPrize: '00002',
        thirdPrize: '00003',
        fourthPrize: '00004',
        fifthPrize: '00005',
        sourceType: 'MANUAL',
      })
      .expect(201);
    const id = String(created.body.id);
    savedManualIds.push(id);
    const path = '/admin/lottery-draws/' + id;
    const moderate = (action: string, bearer: string) =>
      request(app.getHttpServer())
        .post(path + '/' + action)
        .auth(bearer, { type: 'bearer' })
        .send({ reason: 'Conferência sintética independente' });
    expect(created.body.status).toBe('PENDING_REVIEW');
    await moderate('verify', adminToken).expect(403);
    await moderate('lock', reviewerToken).expect(409);
    await expect(trustedLottery(db, id)).rejects.toMatchObject({ status: 400 });
    await request(app.getHttpServer())
      .patch(path)
      .auth(editorToken, { type: 'bearer' })
      .send({ thirdPrize: '00091' })
      .expect(200);
    await moderate('verify', editorToken).expect(403);
    // A historical status with superficially distinct IDs still has no proof.
    await db.lotteryDraw.update({
      where: { id },
      data: {
        status: 'VERIFIED',
        reviewedByUserId: userIds[2],
        reviewedAt: new Date(),
      },
    });
    await expect(trustedLottery(db, id)).rejects.toMatchObject({ status: 400 });
    const review = await moderate('verify', reviewerToken).expect(201);
    expect(review.body).toMatchObject({
      status: 'VERIFIED',
      enteredByUserId: userIds[0],
      reviewedByUserId: userIds[2],
      thirdPrize: '00091',
    });
    expect(
      await db.auditLog.findFirst({
        where: {
          entityType: 'LotteryDraw',
          entityId: id,
          action: 'MANUAL_DUAL_VERIFIED',
        },
      }),
    ).toMatchObject({
      actorUserId: userIds[2],
      newData: {
        enteredByUserId: userIds[0],
        reviewedByUserId: userIds[2],
        thirdPrize: '00091',
      },
    });
    await expect(trustedLottery(db, id)).resolves.toMatchObject({
      thirdPrize: '00091',
    });
    await request(app.getHttpServer())
      .patch(path)
      .auth(editorToken, { type: 'bearer' })
      .send({ thirdPrize: '00092' })
      .expect(409);
    const locked = await moderate('lock', adminToken).expect(201);
    expect(locked.body).toMatchObject({
      status: 'LOCKED',
      reviewedByUserId: userIds[2],
    });
    await expect(trustedLottery(db, id)).resolves.toMatchObject({
      thirdPrize: '00091',
    });
    await db.lotteryDraw.update({
      where: { id },
      data: { thirdPrize: '00092' },
    });
    await expect(trustedLottery(db, id)).rejects.toMatchObject({ status: 400 });
  });

  it('serializes a review racing with an edit so the approved proof always matches the result', async () => {
    const entry = await request(app.getHttpServer())
      .post('/admin/lottery-draws')
      .auth(adminToken, { type: 'bearer' })
      .send({
        extractionNumber: '676767676',
        drawDate: '2026-11-21T18:00:00.000Z',
        firstPrize: '00001',
        secondPrize: '00002',
        thirdPrize: '00003',
        fourthPrize: '00004',
        fifthPrize: '00005',
        sourceType: 'MANUAL',
      })
      .expect(201);
    const id = String(entry.body.id);
    savedManualIds.push(id);
    const path = '/admin/lottery-draws/' + id;
    const [edit, approve] = await Promise.all([
      request(app.getHttpServer())
        .patch(path)
        .auth(editorToken, { type: 'bearer' })
        .send({ thirdPrize: '00333' }),
      request(app.getHttpServer())
        .post(path + '/verify')
        .auth(reviewerToken, { type: 'bearer' })
        .send({ reason: 'Conferência concorrente sintética' }),
    ]);
    expect([200, 409]).toContain(edit.status);
    expect(approve.status).toBe(201);
    const number = edit.status === 200 ? '00333' : '00003';
    expect(approve.body).toMatchObject({ thirdPrize: number });
    await expect(trustedLottery(db, id)).resolves.toMatchObject({
      thirdPrize: number,
    });
  });

  const live = process.env.SORTEX_FEDERAL_LIVE_CHECK === 'true' ? it : it.skip;
  live(
    'imports one official historical draw as pending, audits it and does not replace it',
    async () => {
      process.env.CAIXA_FEDERAL_IMPORT_ENABLED = 'true';
      expect(
        await db.lotteryDraw.count({
          where: { lotteryName: 'Loteria Federal', extractionNumber: '6091' },
        }),
      ).toBe(0);
      const first = await request(app.getHttpServer())
        .post(importPath)
        .auth(adminToken, { type: 'bearer' })
        .send({ extractionNumber: '6091' })
        .expect(201);
      importedId = String(first.body.id);
      const row = await db.lotteryDraw.findUniqueOrThrow({
        where: { id: importedId },
        include: { campaignDraws: true },
      });
      expect(row).toMatchObject({
        firstPrize: '86997',
        secondPrize: '04852',
        thirdPrize: '00091',
        fourthPrize: '82438',
        fifthPrize: '39210',
        sourcePrizes: ['086997', '004852', '000091', '082438', '039210'],
        sourceType: 'OFFICIAL_API',
        status: 'PENDING_REVIEW',
        sourceDocumentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        campaignDraws: [],
      });
      expect(
        await db.auditLog.count({
          where: {
            entityId: importedId,
            entityType: 'LotteryDraw',
            action: 'IMPORTED_CAIXA',
          },
        }),
      ).toBe(1);
      await request(app.getHttpServer())
        .post(importPath)
        .auth(adminToken, { type: 'bearer' })
        .send({ extractionNumber: '6091' })
        .expect(409);
      await request(app.getHttpServer())
        .patch(`/admin/lottery-draws/${importedId}`)
        .auth(adminToken, { type: 'bearer' })
        .send({ thirdPrize: '99999' })
        .expect(409);
      expect(
        await db.lotteryDraw.findUnique({ where: { id: importedId } }),
      ).toMatchObject({ thirdPrize: '00091', status: 'PENDING_REVIEW' });
      await request(app.getHttpServer())
        .post(`/admin/lottery-draws/${importedId}/lock`)
        .auth(adminToken, { type: 'bearer' })
        .send({ reason: 'Teste sintético: verificação ainda pendente' })
        .expect(409);
      for (const [route, status] of [
        ['verify', 'VERIFIED'],
        ['lock', 'LOCKED'],
      ] as const) {
        const response = await request(app.getHttpServer())
          .post(`/admin/lottery-draws/${importedId}/${route}`)
          .auth(adminToken, { type: 'bearer' })
          .send({ reason: 'Teste sintético: extração CAIXA conferida' })
          .expect(201);
        expect(response.body).toMatchObject({
          status,
          sourcePrizes: row.sourcePrizes,
        });
      }
      await request(app.getHttpServer())
        .post(`/admin/lottery-draws/${importedId}/reject`)
        .auth(adminToken, { type: 'bearer' })
        .send({ reason: 'Teste sintético: extração já bloqueada' })
        .expect(409);
      expect(
        await db.auditLog.count({
          where: { entityId: importedId, entityType: 'LotteryDraw' },
        }),
      ).toBe(3);
    },
    25_000,
  );
});
