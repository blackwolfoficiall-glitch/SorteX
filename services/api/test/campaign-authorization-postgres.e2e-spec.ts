import { PaymentGatewayService } from '../src/payments/gateways/payment-gateway.service';
import { PaymentsService } from '../src/payments/payments.service';
import type { INestApplication } from '@nestjs/common';
import { AdminTeamRole, UserRole } from '@prisma/client';
import { hash } from 'bcrypt';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { ApiError, SortexClient } from '../../../apps/mobile/src/api/client';
import {
  draftFields,
  saveOrganizerDraft,
  type OrganizerDraftRecord,
} from '../../../apps/mobile/src/domain/organizer-draft';
import { createApplication } from '../src/application';
import { PrismaService } from '../src/prisma/prisma.service';

const database = process.env.SORTEX_CAMPAIGN_AUTHORIZATION_E2E_DATABASE_URL;
const web = process.env.SORTEX_CAMPAIGN_AUTHORIZATION_E2E_WEB_URL;
const isolated = database ? describe : describe.skip;

isolated(
  'Campaign publication and collaborative editing with disposable PostgreSQL',
  () => {
    jest.setTimeout(65_000);
    let app: INestApplication | undefined;
    let prisma: PrismaService;
    let base: string;
    let owner: SortexClient;
    let ownerId: string;
    let adminToken: string;
    const password = randomBytes(18).toString('hex');
    const previous = new Map<string, string | undefined>();
    const policy = [
      {
        key: 'with-reference',
        label: 'Modalidade sintética A',
        authorizationRequired: true,
      },
      {
        key: 'without-reference',
        label: 'Modalidade sintética B',
        authorizationRequired: false,
      },
    ];
    const account = {
      name: 'Organizador fictício',
      email: 'organizer@example.test',
    };

    beforeAll(async () => {
      const url = new URL(database!);
      if (
        url.protocol !== 'postgresql:' ||
        url.hostname !== '127.0.0.1' ||
        !/^\/sortex_campaign_auth_[a-z0-9_]+$/.test(url.pathname)
      )
        throw new Error(
          'Use a disposable loopback database named sortex_campaign_auth_*.',
        );
      if (web && !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(web))
        throw new Error('Use a disposable Next runtime on IPv4 loopback.');
      for (const [key, value] of Object.entries({
        DATABASE_URL: database!,
        APP_ENV: 'staging',
        APP_VERSION: randomUUID(),
        UPLOADS_DISABLED: 'true',
        EMAIL_DELIVERY_MODE: 'disabled',
        PAYMENT_ENV: 'sandbox',
        FEATURE_REAL_PAYMENTS: 'false',
        FEATURE_EXTERNAL_CRM: 'false',
        JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
        JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
        SORTEX_CAMPAIGN_MODALITIES: JSON.stringify(policy),
      })) {
        previous.set(key, process.env[key]);
        process.env[key] = value;
      }
      const port = Number(
        process.env.SORTEX_CAMPAIGN_AUTHORIZATION_E2E_API_PORT ?? 0,
      );
      if (!Number.isInteger(port) || port < 0 || port > 65535 || (web && !port))
        throw new Error(
          'Set API listen port if running with a disposable Next BFF.',
        );
      app = await createApplication();
      await app.listen(port, '127.0.0.1');
      prisma = app.get(PrismaService);
      base = await app.getUrl();
      if (await prisma.user.count()) throw new Error('Database is not empty.');
      const digest = await hash(password, 4);
      const row = await prisma.user.create({
        data: {
          ...account,
          password: digest,
          role: UserRole.ORGANIZER,
          verified: true,
          organizerProfile: {
            create: {
              fullName: account.name,
              cpf: '00000000000',
              phone: '00000000000',
              verificationStatus: 'VERIFIED',
            },
          },
        },
      });
      ownerId = row.id;
      await prisma.user.create({
        data: {
          name: 'Administrador fictício',
          email: 'admin@example.test',
          password: digest,
          role: UserRole.ADMIN,
          adminTeamRole: AdminTeamRole.SUPERADMIN,
          verified: true,
        },
      });
      owner = new SortexClient(base, {
        read: async () => null,
        write: async () => {},
        clear: async () => {},
      });
      await owner.login(account.email, password);
      const session = await fetch(base + '/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@example.test', password }),
      });
      if (session.status !== 201 && session.status !== 200)
        throw new Error('Synthetic admin could not log in.');
      adminToken = (await session.json()).accessToken;
    });

    afterAll(async () => {
      await app?.close();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    function makeDraft(
      promotionModality: string | null = 'with-reference',
      status: 'DRAFT' | 'PENDING_REVIEW' = 'DRAFT',
    ) {
      return prisma.campaign.create({
        data: {
          organizerId: ownerId,
          title: 'Campanha fictícia',
          slug: `authorization-${randomUUID()}`,
          promotionModality,
          status,
          regulation:
            'Regulamento de teste. Referência textual anterior 5678/2020.',
          mainPrizeName: 'Prêmio fictício',
          mainPrizeDescription: 'Descrição do prêmio fictício',
          estimatedPrizeValue: 100,
          coverImage: 'synthetic/private-cover.png',
          drawDate: new Date('2027-11-28T00:00:00.000Z'),
          drawTime: '20:00',
          drawTimeZone: 'America/Sao_Paulo',
          salesStartAt: new Date('2027-11-01T10:00:00.000Z'),
          drawBasis: 'MANUAL_RESULT',
          totalNumbers: 100,
          numberPrice: 1,
          minimumPurchase: 1,
        },
      });
    }

    it('requires only configured modalities, preserves existing text, and publishes the explicit number', async () => {
      expect(await owner.request('/campaigns/modalities')).toEqual({
        modalities: policy,
      });
      const first = await makeDraft();
      expect(first.authorizationNumber).toBeNull();
      await expect(
        owner.request(`/campaigns/${first.id}/publish`, 'POST'),
      ).rejects.toMatchObject({
        status: 400,
        message: 'Informe o número de autorização para publicar',
      });
      expect(
        (await prisma.campaign.findUniqueOrThrow({ where: { id: first.id } }))
          .status,
      ).toBe('DRAFT');
      const baseline = await owner.request<OrganizerDraftRecord>(
        `/campaigns/${first.id}`,
      );
      const saved = await saveOrganizerDraft(
        owner,
        { ...draftFields(baseline), authorizationNumber: '  AUT/2027-001  ' },
        baseline,
      );
      expect(saved).toMatchObject({
        editRevision: 1,
        authorizationNumber: 'AUT/2027-001',
        regulation: first.regulation,
      });
      const published = await owner.request(
        `/campaigns/${first.id}/publish`,
        'POST',
      );
      expect(published).toMatchObject({
        status: 'PUBLISHED',
        authorizationRequired: true,
        editRevision: 2,
      });
      const publicResult = await fetch(
        base + '/public/campaigns/' + first.slug,
      );
      expect(publicResult.status).toBe(200);
      const body = await publicResult.json();
      expect(body).toMatchObject({
        authorizationNumber: 'AUT/2027-001',
        regulation: first.regulation,
      });
      expect(body).not.toHaveProperty('editRevision');
      expect(body).not.toHaveProperty('authorizationRequired');
      expect(body).not.toHaveProperty('promotionModality');
      if (web) {
        const requireWeb = createRequire(
          resolve(process.cwd(), '../../apps/web/package.json'),
        );
        const { chromium } = requireWeb(
          'playwright',
        ) as typeof import('../../../apps/web/node_modules/playwright');
        const browser = await chromium.launch({
          args: ['--disable-background-networking'],
        });
        try {
          const page = await browser.newPage();
          await page.route('**/*', (route) =>
            new URL(route.request().url()).origin === web
              ? route.continue()
              : route.abort(),
          );
          const response = await page.goto(web + '/campanha/' + first.slug);
          expect(response?.status()).toBe(200);
          const number = page.getByText('AUT/2027-001', { exact: true });
          const attribution = page.getByText(
            'Número informado pelo organizador',
            { exact: true },
          );
          await number.waitFor({ state: 'visible' });
          await attribution.waitFor({ state: 'visible' });
          await page
            .getByText(first.regulation!, { exact: true })
            .waitFor({ state: 'visible' });
        } finally {
          await browser.close();
        }
      }
      const duplicate = await owner.request<OrganizerDraftRecord>(
        `/campaigns/${first.id}/duplicate`,
        'POST',
      );
      expect(duplicate).toMatchObject({
        authorizationNumber: null,
        promotionModality: 'with-reference',
      });
      await expect(
        owner.request(`/campaigns/${first.id}`, 'PATCH', {
          authorizationNumber: null,
        }),
      ).rejects.toMatchObject({ status: 400 });

      const second = await makeDraft('without-reference');
      await expect(
        owner.request(`/campaigns/${second.id}/publish`, 'POST'),
      ).resolves.toMatchObject({
        status: 'PUBLISHED',
        authorizationNumber: null,
        authorizationRequired: false,
      });
      const unclassified = await makeDraft(null);
      await expect(
        owner.request(`/campaigns/${unclassified.id}/publish`, 'POST'),
      ).rejects.toMatchObject({
        status: 400,
        message: 'Selecione a modalidade para publicar.',
      });
    });

    it('enforces the same policy on approval and rejects a client-supplied flag and unknown modality', async () => {
      const draft = await makeDraft('with-reference', 'PENDING_REVIEW');
      const approve = () =>
        fetch(`${base}/admin/campaigns/${draft.id}/action`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'APPROVE',
            reason: 'Aprovação sintética',
          }),
        });
      const denied = await approve();
      expect(denied.status).toBe(400);
      expect(await denied.json()).toMatchObject({
        message: 'Informe o número de autorização para publicar',
      });
      await prisma.campaign.update({
        where: { id: draft.id },
        data: { authorizationNumber: 'AUT/2027-ADM' },
      });
      expect([200, 201]).toContain((await approve()).status);
      expect(
        await prisma.campaign.findUniqueOrThrow({ where: { id: draft.id } }),
      ).toMatchObject({
        status: 'PUBLISHED',
        authorizationNumber: 'AUT/2027-ADM',
        authorizationRequired: true,
      });
      await expect(
        owner.request('/campaigns', 'POST', {
          title: 'Fictício',
          authorizationRequired: false,
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        owner.request('/campaigns', 'POST', {
          title: 'Fictício',
          promotionModality: 'unknown',
        }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('guards visibility restoration without reclassifying published legacy campaigns or draft states', async () => {
      const buyerEmail = 'buyer-visibility@example.test';
      await prisma.user.create({
        data: {
          name: 'Comprador fictício',
          email: buyerEmail,
          password: await hash(password, 4),
          role: UserRole.BUYER,
          verified: true,
        },
      });
      const buyer = new SortexClient(base, {
        read: async () => null,
        write: async () => {},
        clear: async () => {},
      });
      await buyer.login(buyerEmail, password);
      const visibleToBuyer = async (id: string) =>
        (
          await buyer.request<{ items: Array<{ id: string }> }>(
            '/buyer/campaigns',
          )
        ).items.some((item) => item.id === id);
      const unblock = (id: string) =>
        fetch(`${base}/admin/campaigns/${id}/action`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'UNBLOCK_PUBLICATION',
            reason: 'Restabelecimento de visibilidade sintético',
          }),
        });
      const legacy = await makeDraft(null);
      const required = await makeDraft();
      const draft = await makeDraft();
      const publishedAt = new Date('2026-10-21T12:00:00.000Z');
      for (const [row, authorizationRequired] of [
        [legacy, false],
        [required, true],
      ] as const) {
        await prisma.campaign.update({
          where: { id: row.id },
          data: {
            status: 'PUBLISHED',
            publishedAt,
            publicationBlocked: true,
            authorizationRequired,
          },
        });
        expect(await visibleToBuyer(row.id)).toBe(false);
      }
      await prisma.campaign.update({
        where: { id: draft.id },
        data: { publicationBlocked: true },
      });

      const denied = await unblock(required.id);
      expect(denied.status).toBe(400);
      expect(await denied.json()).toMatchObject({
        message: 'Informe o número de autorização para publicar',
      });
      expect(
        await prisma.campaign.findUniqueOrThrow({ where: { id: required.id } }),
      ).toMatchObject({ publicationBlocked: true, editRevision: 0 });
      expect(await visibleToBuyer(required.id)).toBe(false);

      expect([200, 201]).toContain((await unblock(legacy.id)).status);
      expect(
        await prisma.campaign.findUniqueOrThrow({ where: { id: legacy.id } }),
      ).toMatchObject({
        publishedAt,
        publicationBlocked: false,
        authorizationNumber: null,
        authorizationRequired: false,
        editRevision: 1,
      });
      expect(await visibleToBuyer(legacy.id)).toBe(true);
      expect([200, 201]).toContain((await unblock(legacy.id)).status);
      expect(
        await prisma.campaign.findUniqueOrThrow({ where: { id: legacy.id } }),
      ).toMatchObject({ editRevision: 1 });

      expect([200, 201]).toContain((await unblock(draft.id)).status);
      expect(
        await prisma.campaign.findUniqueOrThrow({ where: { id: draft.id } }),
      ).toMatchObject({
        status: 'DRAFT',
        publicationBlocked: false,
        editRevision: 0,
      });
      expect(await visibleToBuyer(draft.id)).toBe(false);
    });

    it('rejects stale guarded and concurrent edits while preserving the winner and the local typed text', async () => {
      const row = await makeDraft();
      const baseline = await owner.request<OrganizerDraftRecord>(
        `/campaigns/${row.id}`,
      );
      const local = {
        ...draftFields(baseline),
        title: 'Texto ainda no iPhone',
      };
      let webEdit: unknown;
      if (web) {
        const login = await fetch(web + '/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: account.email, password }),
        });
        expect(login.status).toBe(200);
        const cookie = login.headers
          .getSetCookie()
          .map((line) => line.split(';', 1)[0])
          .join('; ');
        const edit = await fetch(web + '/api/campaigns/' + row.id, {
          method: 'PATCH',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Texto salvo no site',
            expectedEditRevision: baseline.editRevision,
          }),
        });
        expect(edit.status).toBe(200);
        webEdit = await edit.json();
      } else {
        webEdit = await owner.request(`/campaigns/${row.id}`, 'PATCH', {
          title: 'Texto salvo no site',
        });
      }
      expect(webEdit).toMatchObject({
        title: 'Texto salvo no site',
        editRevision: 1,
      });
      await expect(
        saveOrganizerDraft(owner, local, baseline),
      ).rejects.toMatchObject({ status: 412 });
      expect(local.title).toBe('Texto ainda no iPhone');
      const current = await owner.request<OrganizerDraftRecord>(
        `/campaigns/${row.id}`,
      );
      expect(current).toMatchObject({
        title: 'Texto salvo no site',
        editRevision: 1,
      });
      const race = await Promise.allSettled([
        saveOrganizerDraft(
          owner,
          { ...draftFields(current), title: 'Primeira edição' },
          current,
        ),
        saveOrganizerDraft(
          owner,
          { ...draftFields(current), title: 'Segunda edição' },
          current,
        ),
      ]);
      expect(race.filter(({ status }) => status === 'fulfilled')).toHaveLength(
        1,
      );
      const refusal = race.find((result) => result.status === 'rejected');
      expect(refusal && refusal.reason).toBeInstanceOf(ApiError);
      expect(refusal && refusal.reason.status).toBe(412);
      expect(await owner.request(`/campaigns/${row.id}`)).toMatchObject({
        editRevision: 2,
      });
    });
    it('closes unfunded reservations, quarantines provider activity and restores new checkout without reopening held payment', async () => {
      const row = await makeDraft('without-reference');
      await prisma.campaign.update({
        where: { id: row.id },
        data: {
          status: 'PUBLISHED',
          publishedAt: new Date(),
          salesStartAt: new Date('2020-01-01T00:00:00.000Z'),
        },
      });
      const email = `block-buyer-${randomUUID()}@example.test`;
      const buyerUser = await prisma.user.create({
        data: {
          name: 'Comprador sintético',
          email,
          password: await hash(password, 4),
          role: 'BUYER',
          verified: true,
        },
      });
      const buyer = new SortexClient(base, {
        read: async () => null,
        write: async () => {},
        clear: async () => {},
      });
      await buyer.login(email, password);
      const reserve = (key = randomUUID()) =>
        buyer.request<{ id: string }>('/purchases/reserve-random', 'POST', {
          campaignId: row.id,
          quantity: 1,
          idempotencyKey: key,
        });
      const idempotencyKey = randomUUID();
      const plain = await reserve(idempotencyKey);
      const held = await reserve();
      const previous = await reserve();
      await prisma.purchase.update({
        where: { id: previous.id },
        data: { status: 'PAID', confirmedAt: new Date() },
      });
      await prisma.ticket.updateMany({
        where: { purchaseId: previous.id },
        data: { status: 'SOLD', reservedUntil: null },
      });
      await prisma.campaign.update({
        where: { id: row.id },
        data: {
          reservedNumbers: { decrement: 1 },
          soldNumbers: { increment: 1 },
        },
      });
      const createPayment = async (
        purchaseId: string,
        status: 'PENDING' | 'APPROVED',
      ) =>
        prisma.payment.create({
          data: {
            buyerId: buyerUser.id,
            purchaseId,
            campaignId: row.id,
            organizerId: ownerId,
            provider: 'MERCADO_PAGO',
            providerPaymentId: randomUUID(),
            externalReference: randomUUID(),
            activePurchaseKey: purchaseId,
            method: 'PIX',
            status,
            amount: 1,
            netAmount: 1,
            pixCopyPaste: 'SYNTHETIC_ONLY',
          },
        });
      const pending = await createPayment(held.id, 'PENDING');
      const approved = await createPayment(previous.id, 'APPROVED');
      const legacy = await makeDraft('without-reference');
      await prisma.campaign.update({
        where: { id: legacy.id },
        data: { status: 'PUBLISHED', publicationBlocked: true },
      });
      const makeMini = async (mainCampaignId: string) =>
        prisma.miniCampaign.create({
          data: {
            organizerId: ownerId,
            mainCampaignId,
            name: 'Mini campanha sintética',
            slug: randomUUID(),
            prizeType: 'BONUS',
            prizeDescription: 'Prêmio fictício',
            maxTickets: 50,
            ticketPrice: 1,
            rules: 'Regras sintéticas',
            soldTickets: 2,
            status: 'PUBLISHED',
          },
        });
      const mini = await makeMini(row.id);
      const legacyMini = await makeMini(legacy.id);
      const miniOrder = async (
        miniCampaignId: string,
        status: 'RESERVED' | 'AWAITING_PAYMENT' | 'PAID',
        number: number,
      ) =>
        prisma.miniCampaignOrder.create({
          data: {
            miniCampaignId,
            buyerId: buyerUser.id,
            code: randomUUID(),
            status,
            quantity: 1,
            unitPrice: 1,
            total: 1,
            tickets: { create: { miniCampaignId, number } },
          },
        });
      const miniOpen = await miniOrder(mini.id, 'AWAITING_PAYMENT', 1);
      const miniPaid = await miniOrder(mini.id, 'PAID', 2);
      const legacyOpen = await miniOrder(legacyMini.id, 'RESERVED', 1);
      await miniOrder(legacyMini.id, 'PAID', 2);
      const moderate = (
        action: 'BLOCK_PUBLICATION' | 'UNBLOCK_PUBLICATION',
        campaignId = row.id,
      ) =>
        fetch(`${base}/admin/campaigns/${campaignId}/action`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action, reason: 'Motivo interno sintético' }),
        });
      expect((await moderate('BLOCK_PUBLICATION')).status).toBe(201);
      expect(
        await prisma.miniCampaignOrder.findUniqueOrThrow({
          where: { id: miniOpen.id },
          include: { tickets: true },
        }),
      ).toMatchObject({ status: 'CANCELLED', tickets: [] });
      expect(
        await prisma.miniCampaignOrder.findUniqueOrThrow({
          where: { id: miniPaid.id },
          include: { tickets: true },
        }),
      ).toMatchObject({ status: 'PAID', tickets: [{ number: 2 }] });
      expect(
        await prisma.miniCampaign.findUniqueOrThrow({ where: { id: mini.id } }),
      ).toMatchObject({ soldTickets: 1 });
      expect(
        await prisma.miniCampaignOrder.findUniqueOrThrow({
          where: { id: legacyOpen.id },
        }),
      ).toMatchObject({ status: 'RESERVED' });
      const notices = await prisma.notification.count({
        where: { userId: ownerId, type: 'CAMPAIGN_ADMIN_ACTION' },
      });
      expect((await moderate('BLOCK_PUBLICATION', legacy.id)).status).toBe(201);
      expect((await moderate('BLOCK_PUBLICATION', legacy.id)).status).toBe(201);
      expect(
        await prisma.miniCampaignOrder.findUniqueOrThrow({
          where: { id: legacyOpen.id },
          include: { tickets: true },
        }),
      ).toMatchObject({ status: 'CANCELLED', tickets: [] });
      expect(
        await prisma.miniCampaign.findUniqueOrThrow({
          where: { id: legacyMini.id },
        }),
      ).toMatchObject({ soldTickets: 1 });
      expect(
        await prisma.campaign.findUniqueOrThrow({ where: { id: legacy.id } }),
      ).toMatchObject({ publicationBlocked: true, editRevision: 0 });
      expect(
        await prisma.notification.count({
          where: { userId: ownerId, type: 'CAMPAIGN_ADMIN_ACTION' },
        }),
      ).toBe(notices);
      expect(
        await prisma.auditLog.count({
          where: {
            entityType: 'Campaign',
            entityId: legacy.id,
            action: 'CAMPAIGN_BLOCK_PUBLICATION',
          },
        }),
      ).toBe(2);
      expect(
        await prisma.purchase.findUniqueOrThrow({ where: { id: plain.id } }),
      ).toMatchObject({ status: 'CANCELLED' });
      expect(
        await prisma.ticket.count({ where: { purchaseId: plain.id } }),
      ).toBe(0);
      expect(
        await prisma.purchase.findUniqueOrThrow({ where: { id: held.id } }),
      ).toMatchObject({ status: 'AWAITING_PAYMENT' });
      expect(
        await prisma.ticket.count({
          where: { purchaseId: held.id, status: 'RESERVED' },
        }),
      ).toBe(1);
      expect(
        await prisma.payment.findUniqueOrThrow({ where: { id: approved.id } }),
      ).toMatchObject({ status: 'APPROVED' });
      expect(
        await prisma.auditLog.count({
          where: {
            entityType: 'PAYMENT',
            entityId: { in: [approved.id, pending.id] },
            action: 'CAMPAIGN_BLOCK_PAYMENT_REVIEW',
          },
        }),
      ).toBe(2);
      await expect(reserve()).rejects.toMatchObject({
        status: 409,
        message: 'Campanha indisponível.',
      });
      await expect(reserve(idempotencyKey)).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        buyer.request('/payments/pix', 'POST', {
          purchaseId: held.id,
          acceptedTerms: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        buyer.request(`/payments/${pending.id}`),
      ).resolves.toMatchObject({ pixCopyPaste: null });
      await expect(
        owner.request(`/campaigns/${row.id}/draw/execute`, 'POST', {
          lotteryDrawId: 'unused-local',
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await owner.request(`/campaigns/${row.id}`)).toMatchObject({
        id: row.id,
        publicationBlocked: true,
      });

      const gateway = app!.get(PaymentGatewayService).get('MERCADO_PAGO');
      const validate = jest
        .spyOn(gateway, 'validateWebhook')
        .mockReturnValue(undefined);
      const parse = jest.spyOn(gateway, 'parseWebhookEvent');
      const get = jest.spyOn(gateway, 'getPaymentStatus').mockResolvedValue({
        providerPaymentId: pending.providerPaymentId!,
        externalReference: pending.externalReference,
        status: 'APPROVED',
        method: 'PIX',
        amount: '1.00',
      });
      try {
        const recorded = async () => {
          parse.mockReturnValue({
            providerEventId: randomUUID(),
            eventType: 'SYNTHETIC_APPROVAL',
            resourceId: pending.providerPaymentId!,
            payload: {},
          });
          await app!
            .get(PaymentsService)
            .handleMercadoPagoWebhook({ body: {} });
        };
        await recorded();
        expect((await moderate('UNBLOCK_PUBLICATION')).status).toBe(201);
        await recorded(); // New event ID must still not settle after unblocking.
        expect(
          await prisma.payment.findUniqueOrThrow({ where: { id: pending.id } }),
        ).toMatchObject({ status: 'PENDING' });
        expect(
          await prisma.paymentEvent.count({
            where: {
              paymentId: pending.id,
              processed: true,
              errorMessage: 'CAMPAIGN_BLOCK_MANUAL_REVIEW',
            },
          }),
        ).toBe(2);
        expect(
          await prisma.ledgerEntry.count({ where: { paymentId: pending.id } }),
        ).toBe(0);
        expect(
          await prisma.ticket.count({
            where: { purchaseId: held.id, status: 'SOLD' },
          }),
        ).toBe(0);
        await expect(
          buyer.request(`/payments/${pending.id}`),
        ).resolves.toMatchObject({ pixCopyPaste: null });
        await expect(reserve()).resolves.toHaveProperty('id');
        expect(get).toHaveBeenCalledTimes(2);
      } finally {
        validate.mockRestore();
        parse.mockRestore();
        get.mockRestore();
      }
    });
  },
);
