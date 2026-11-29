import { INestApplication } from '@nestjs/common';
import { AdminTeamRole, SortexAdChannel } from '@prisma/client';
import { hash } from 'bcrypt';
import {
  createCipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { createApplication } from '../src/application';
import { CampaignAdPausesService } from '../src/campaign-ad-pauses/campaign-ad-pauses.service';
import { PrismaService } from '../src/prisma/prisma.service';

const database = process.env.SORTEX_AD_PAUSES_E2E_DATABASE_URL;
(database ? describe : describe.skip)(
  'Campaign ads moderation, local HTTP and Postgres',
  () => {
    let app: INestApplication;
    let prisma: PrismaService;
    let base: string;
    let ownerId: string;
    let ownerAccess: string;
    let adminAccess: string;
    let financeAccess: string;
    let strangerAccess: string;
    const workerToken = randomBytes(32).toString('hex');
    const key = randomBytes(32).toString('hex');
    const nativeFetch = globalThis.fetch.bind(globalThis);
    const provider = jest.fn<
      Promise<Response>,
      [string, RequestInit | undefined]
    >();
    const env = new Map<string, string | undefined>();
    const setEnvironment = (name: string, value: string) => {
      if (!env.has(name)) env.set(name, process.env[name]);
      process.env[name] = value;
    };
    const fakeToken = 'synthetic-meta-not-a-real-token';
    const accountId = '439991111111';
    const fakeCiphertext = () => {
      const iv = randomBytes(12);
      const cipher = createCipheriv(
        'aes-256-gcm',
        createHash('sha256').update(key).digest(),
        iv,
      );
      const body = Buffer.concat([cipher.update(fakeToken), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString(
        'base64url',
      );
    };
    const request = (
      path: string,
      access?: string,
      json?: Record<string, unknown>,
      additional?: Record<string, string>,
      method?: string,
    ) =>
      nativeFetch(base + path, {
        method: method ?? (json ? 'POST' : 'GET'),
        headers: {
          ...(access ? { Authorization: 'Bearer ' + access } : {}),
          ...(json ? { 'Content-Type': 'application/json' } : {}),
          ...additional,
        },
        ...(json ? { body: JSON.stringify(json) } : {}),
      });
    const moderate = (
      id: string,
      action: 'BLOCK_PUBLICATION' | 'UNBLOCK_PUBLICATION' = 'BLOCK_PUBLICATION',
    ) =>
      request('/admin/campaigns/' + id + '/action', adminAccess, {
        action,
        reason: 'Auditoria fictícia',
      });
    const run = (token = workerToken) =>
      request(
        '/ops/campaign-ad-pauses/run',
        undefined,
        undefined,
        {
          'x-sortex-worker-token': token,
        },
        'POST',
      );

    beforeAll(async () => {
      const url = new URL(database!);
      if (
        url.protocol !== 'postgresql:' ||
        url.hostname !== '127.0.0.1' ||
        !/^\/sortex_ad_pauses_[a-z0-9_]+$/.test(url.pathname)
      )
        throw new Error(
          'Use a disposable loopback database named sortex_ad_pauses_*.',
        );
      for (const [name, val] of Object.entries({
        DATABASE_URL: database!,
        APP_ENV: 'staging',
        APP_VERSION: 'synthetic-ad-test',
        JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
        JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
        UPLOADS_DISABLED: 'true',
        EMAIL_DELIVERY_MODE: 'disabled',
        PAYMENT_ENV: 'disabled',
        FEATURE_REAL_PAYMENTS: 'false',
        INTEGRATIONS_MODE: 'live',
        SORTEX_AD_PAUSE_META_ENABLED: 'yes',
        SORTEX_AD_PAUSE_WORKER_TOKEN: workerToken,
        META_GRAPH_VERSION: 'v27.0',
        INTEGRATION_ENCRYPTION_KEY: key,
      }))
        setEnvironment(name, val);
      jest.spyOn(globalThis, 'fetch').mockImplementation((input, options) => {
        const url = new URL(String(input));
        if (url.origin === 'https://graph.facebook.com')
          return provider(url.toString(), options);
        if (url.hostname !== '127.0.0.1')
          throw new Error('External traffic prohibited in this test.');
        return nativeFetch(input, options);
      });
      app = await createApplication();
      await app.listen(0, '127.0.0.1');
      prisma = app.get(PrismaService);
      // Provider calls are all intercepted; emulate approved wiring only after safe startup.
      setEnvironment('APP_ENV', 'production');
      base = await app.getUrl();
      if (await prisma.user.count()) throw new Error('Database is not empty.');
      const password = randomBytes(18).toString('hex');
      const digest = await hash(password, 4);
      async function account(
        key: string,
        role: 'ADMIN' | 'ORGANIZER',
        adminTeamRole?: AdminTeamRole,
      ) {
        const name = 'Pessoa ' + key;
        const email = key + '@example.test';
        const user = await prisma.user.create({
          data: {
            name,
            email,
            password: digest,
            role,
            verified: true,
            adminTeamRole,
            ...(role === 'ORGANIZER'
              ? {
                  organizerProfile: {
                    create: {
                      fullName: name,
                      cpf: '00000000000',
                      phone: '00000000000',
                      verificationStatus: 'VERIFIED',
                    },
                  },
                }
              : {}),
          },
        });
        const login = await request('/auth/login', undefined, {
          email,
          password,
        });
        expect(login.status).toBe(201);
        return {
          id: user.id,
          access: (await login.json()).accessToken as string,
        };
      }
      const owner = await account('owner', 'ORGANIZER');
      ownerId = owner.id;
      ownerAccess = owner.access;
      strangerAccess = (await account('stranger', 'ORGANIZER')).access;
      adminAccess = (await account('administrator', 'ADMIN', 'SUPERADMIN'))
        .access;
      financeAccess = (await account('finance', 'ADMIN', 'FINANCE')).access;
      await prisma.organizerIntegration.create({
        data: {
          organizerId: ownerId,
          type: 'META_ADS',
          status: 'CONNECTED',
          sandbox: false,
          permissions: ['ads_management'],
          publicConfig: { selectedAdAccountId: 'act_' + accountId },
          secretCiphertext: fakeCiphertext(),
        },
      });
    });
    afterAll(async () => {
      await app?.close();
      jest.restoreAllMocks();
      for (const [name, value] of env) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    async function seed(
      externalAdId: string,
      channels: SortexAdChannel[] = ['FACEBOOK'],
    ) {
      const campaign = await prisma.campaign.create({
        data: {
          organizerId: ownerId,
          title: 'Campanha de teste ' + externalAdId,
          slug: 'case-' + randomUUID(),
          status: 'PUBLISHED',
          publishedAt: new Date(),
          regulation: 'Regulamento fictício',
          mainPrizeName: 'Prêmio fictício',
          mainPrizeDescription: 'Descrição fictícia',
          coverImage: 'test-cover.jpg',
          drawDate: new Date('2027-10-01T00:00:00Z'),
          drawTime: '20:00',
          drawTimeZone: 'America/Sao_Paulo',
          salesStartAt: new Date('2026-01-01T00:00:00Z'),
          drawBasis: 'MANUAL_RESULT',
          totalNumbers: 100,
          numberPrice: 1,
          minimumPurchase: 1,
        },
      });
      const ad = await prisma.sortexAdCampaign.create({
        data: {
          campaignId: campaign.id,
          organizerId: ownerId,
          name: 'Anúncio ' + externalAdId,
          code: randomUUID(),
          status: 'LIVE_ACTIVE',
          objective: 'VISITS',
          channels,
          audience: {},
          location: {},
          creative: {},
          budgetType: 'DAILY',
          budget: 30,
          externalAdId,
          externalCampaignId: '55555533',
          externalAdSetId: '66666633',
        },
      });
      return { campaign, ad };
    }

    it('records one durable batch per block, keeps other channels manual, checks access, and does nothing in sandbox', async () => {
      provider.mockReset();
      const { campaign, ad } = await seed('100000001', [
        'FACEBOOK',
        'GOOGLE',
        'YOUTUBE',
        'TIKTOK',
      ]);
      expect((await moderate(campaign.id)).status).toBe(201);
      expect((await moderate(campaign.id)).status).toBe(201);
      expect(
        (
          await prisma.campaignAdPause.findMany({
            where: { adId: ad.id },
            orderBy: { channel: 'asc' },
          })
        ).map(({ channel, status }) => [channel, status]),
      ).toEqual([
        ['META', 'PENDING'],
        ['GOOGLE', 'MANUAL'],
        ['YOUTUBE', 'MANUAL'],
        ['TIKTOK', 'MANUAL'],
      ]);
      expect(provider).not.toHaveBeenCalled();
      const asOperator = await request(
        '/admin/campaign-ad-pauses',
        adminAccess,
      );
      expect(asOperator.status).toBe(200);
      expect(asOperator.headers.get('cache-control')).toBe('private, no-store');
      expect((await asOperator.json()).open).toBe(4);
      expect(
        (await request('/admin/campaign-ad-pauses', financeAccess)).status,
      ).toBe(403);
      expect(
        (await request('/sortex-ads/moderation-pauses', ownerAccess)).status,
      ).toBe(200);
      const stranger = await request(
        '/sortex-ads/moderation-pauses',
        strangerAccess,
      );
      expect(await stranger.json()).toMatchObject({ open: 0, items: [] });
      setEnvironment('INTEGRATIONS_MODE', 'sandbox');
      try {
        expect((await run()).status).toBe(503);
      } finally {
        setEnvironment('INTEGRATIONS_MODE', 'live');
      }
      setEnvironment('APP_ENV', 'staging');
      try {
        expect((await run()).status).toBe(503);
      } finally {
        setEnvironment('APP_ENV', 'production');
      }
      expect((await run('wrong-token')).status).toBe(403);
      expect(provider).not.toHaveBeenCalled();

      // Worker survives unblock, but unblock itself never calls Meta or resumes the ad.
      expect((await moderate(campaign.id, 'UNBLOCK_PUBLICATION')).status).toBe(
        201,
      );
      const asset = 'https://graph.facebook.com/v27.0/' + ad.externalAdId;
      provider
        .mockResolvedValueOnce(
          Response.json({
            id: ad.externalAdId,
            account_id: accountId,
            configured_status: 'ACTIVE',
          }),
        )
        .mockResolvedValueOnce(Response.json({ success: true }))
        .mockResolvedValueOnce(
          Response.json({
            id: ad.externalAdId,
            account_id: accountId,
            configured_status: 'PAUSED',
          }),
        );
      const [first, second] = await Promise.all([run(), run()]);
      expect((await first.json()).paused + (await second.json()).paused).toBe(
        1,
      );
      expect(
        provider.mock.calls.map(([url, options]) => [
          url,
          options?.method,
          options?.body?.toString(),
        ]),
      ).toEqual([
        [asset + '?fields=id,account_id,configured_status', 'GET', undefined],
        [asset, 'POST', 'adgroup_status=PAUSED'],
        [asset + '?fields=id,account_id,configured_status', 'GET', undefined],
      ]);
      expect(provider.mock.calls[1][1]?.headers).toMatchObject({
        Authorization: 'Bearer ' + fakeToken,
      });
      const ownerPage = await request(
        '/sortex-ads/moderation-pauses',
        ownerAccess,
      );
      const ownerBody = await ownerPage.text();
      expect(ownerBody).toContain('PAUSED');
      expect(ownerBody).not.toMatch(
        /externalAdId|nextAttempt|attempts|secretCiphertext|synthetic-meta/,
      );
      expect(
        await prisma.campaignAdPause.findFirstOrThrow({
          where: { adId: ad.id, channel: 'META' },
        }),
      ).toMatchObject({ status: 'PAUSED', attempts: 1 });
    });

    it('backs off transient failures, reaps the fifth attempt, and emits only one organizer notice', async () => {
      provider.mockReset();
      const { campaign, ad } = await seed('100000002');
      expect((await moderate(campaign.id)).status).toBe(201);
      provider.mockImplementation(async () =>
        Response.json({}, { status: 503 }),
      );
      for (let i = 1; i <= 5; i++) {
        expect((await run()).status).toBe(200);
        const row = await prisma.campaignAdPause.findFirstOrThrow({
          where: { adId: ad.id },
        });
        expect(row.attempts).toBe(i);
        expect(row.status).toBe(i === 5 ? 'FAILED' : 'PENDING');
        if (i < 5) {
          expect(row.nextAttempt.getTime()).toBeGreaterThan(
            Date.now() + 55_000 * 2 ** (i - 1),
          );
          const idle = await run();
          expect((await idle.json()).claimed).toBe(0);
          await prisma.campaignAdPause.update({
            where: { id: row.id },
            data: { nextAttempt: new Date(0) },
          });
        }
      }
      expect(provider).toHaveBeenCalledTimes(5);
      expect((await run()).status).toBe(200);
      expect(provider).toHaveBeenCalledTimes(5);
      expect(
        await prisma.notification.findMany({
          where: { type: 'SORTEX_AD_PAUSE_ATTENTION' },
          select: { userId: true },
        }),
      ).toEqual([{ userId: ownerId }]);
    });

    it('uses only the matching provider identity and does not count effective status as confirmed pause', async () => {
      provider.mockReset();
      const { campaign, ad } = await seed('100000003');
      expect((await moderate(campaign.id)).status).toBe(201);
      provider.mockResolvedValueOnce(
        Response.json({
          id: ad.externalAdId,
          account_id: '123',
          configured_status: 'PAUSED',
        }),
      );
      expect((await run()).status).toBe(200);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(
        await prisma.campaignAdPause.findFirstOrThrow({
          where: { adId: ad.id },
        }),
      ).toMatchObject({
        status: 'FAILED',
        attempts: 1,
        failure: 'ACCOUNT_MISMATCH',
      });
      const second = await seed('100000004');
      expect((await moderate(second.campaign.id)).status).toBe(201);
      provider.mockResolvedValueOnce(
        Response.json({
          id: second.ad.externalAdId,
          account_id: accountId,
          effective_status: 'CAMPAIGN_PAUSED',
        }),
      );
      expect((await run()).status).toBe(200);
      expect(
        await prisma.campaignAdPause.findFirstOrThrow({
          where: { adId: second.ad.id },
        }),
      ).toMatchObject({ status: 'PENDING', attempts: 1 });
    });

    it('fences an activation already in flight before any pause request and rechecks the block', async () => {
      provider.mockReset();
      const { campaign, ad } = await seed('100000005');
      const pauses = app.get(CampaignAdPausesService);
      let started!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      let finish!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const operation = pauses.withActivationFence(ad, async (check) => {
        await check();
        started();
        await inFlight;
        await check();
      });
      const stopped = expect(operation).rejects.toMatchObject({ status: 409 });
      await entered;
      expect((await moderate(campaign.id)).status).toBe(201);
      expect((await (await run()).json()).claimed).toBe(0);
      expect(provider).not.toHaveBeenCalled();
      finish();
      await stopped;
      await prisma.sortexAdCampaign.update({
        where: { id: ad.id },
        data: { activationUntil: new Date(0) },
      });
      provider.mockResolvedValueOnce(
        Response.json({
          id: ad.externalAdId,
          account_id: accountId,
          configured_status: 'PAUSED',
        }),
      );
      expect((await (await run()).json()).paused).toBe(1);
      expect(provider).toHaveBeenCalledTimes(1);
    });
  },
);
