import { BalanceAvailabilityService } from '../src/finance/balance-availability.service';
import { AffiliateCommissionService } from '../src/affiliates/affiliate-commission.service';
import type { INestApplication } from '@nestjs/common';
import { LedgerStatus, UserRole } from '@prisma/client';
import { hash } from 'bcrypt';
import { randomBytes, randomUUID } from 'node:crypto';
import { SortexClient } from '../../../apps/mobile/src/api/client';
import {
  loadOrganizerFinance,
  organizerFinanceSession,
} from '../../../apps/mobile/src/organizer/finance';
import { loadOrganizerFinanceDashboard } from '../../../apps/web/lib/finance/load-organizer-finance-dashboard';
import { createApplication } from '../src/application';
import { PrismaService } from '../src/prisma/prisma.service';

const database = process.env.SORTEX_FINANCE_E2E_DATABASE_URL;
const web = process.env.SORTEX_FINANCE_E2E_WEB_URL;
const isolated = database ? describe : describe.skip;

function gate() {
  let open!: () => void;
  const waiting = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { waiting, open };
}

describe('Web organizer finance dashboard request order', () => {
  it('waits for the overview before fetching statement and campaign data', async () => {
    const overview = gate();
    const paths: string[] = [];
    async function get<T>(path: string): Promise<T> {
      paths.push(path);
      if (path === '/api/finance/overview') await overview.waiting;
      return path as T;
    }

    const load = loadOrganizerFinanceDashboard<string, string, string>(
      get,
      () => true,
    );
    const early = [...paths];
    overview.open();

    await expect(load).resolves.toEqual({
      overview: '/api/finance/overview',
      statement: '/api/finance/statement?limit=100',
      campaigns: '/api/finance/campaigns',
    });
    expect(early).toEqual(['/api/finance/overview']);
    expect(paths).toEqual([
      '/api/finance/overview',
      '/api/finance/statement?limit=100',
      '/api/finance/campaigns',
    ]);
  });

  it('preserves request errors and drops responses after leaving the page', async () => {
    const overview = gate();
    const error = new Error('Erro financeiro.');
    const paths: string[] = [];
    let active = true;
    async function get<T>(path: string): Promise<T> {
      paths.push(path);
      await overview.waiting;
      return path as T;
    }
    const abandoned = loadOrganizerFinanceDashboard(get, () => active);
    active = false;
    overview.open();
    await expect(abandoned).resolves.toBeUndefined();
    expect(paths).toEqual(['/api/finance/overview']);

    await expect(
      loadOrganizerFinanceDashboard(
        async () => {
          throw error;
        },
        () => true,
      ),
    ).rejects.toBe(error);
    await expect(
      loadOrganizerFinanceDashboard(
        async <T>(path: string) => {
          if (path.endsWith('campaigns')) throw error;
          return path as T;
        },
        () => true,
      ),
    ).rejects.toBe(error);
  });
});

isolated(
  'Organizer finance snapshots and existing Web overview against isolated PostgreSQL',
  () => {
    jest.setTimeout(30_000);
    let app: INestApplication | undefined;
    let prisma: PrismaService | undefined;
    let base: string;
    const saved = new Map<string, string | undefined>();
    const password = randomBytes(18).toString('hex');
    const version = randomBytes(20).toString('hex');

    beforeAll(async () => {
      const url = new URL(database!);
      if (
        url.protocol !== 'postgresql:' ||
        url.hostname !== '127.0.0.1' ||
        !/^\/sortex_finance_[a-z0-9_]+$/.test(url.pathname)
      )
        throw new Error(
          'Use a freshly migrated disposable loopback database named sortex_finance_*.',
        );

      for (const [key, value] of Object.entries({
        DATABASE_URL: database!,
        APP_ENV: 'staging',
        APP_VERSION: version,
        UPLOADS_DISABLED: 'true',
        EMAIL_DELIVERY_MODE: 'disabled',
        PAYMENT_ENV: 'sandbox',
        FEATURE_REAL_PAYMENTS: 'false',
        FEATURE_EXTERNAL_CRM: 'false',
        JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
        JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
      })) {
        saved.set(key, process.env[key]);
        process.env[key] = value;
      }
      if (web && !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(web))
        throw new Error('The optional Next BFF must also be on IPv4 loopback.');
      const port = Number(process.env.SORTEX_FINANCE_E2E_API_PORT ?? 0);
      if (!Number.isInteger(port) || port < 0 || port > 65535 || (web && !port))
        throw new Error('Set the API port for the local Next BFF.');
      app = await createApplication();
      await app.listen(port, '127.0.0.1');
      prisma = app.get(PrismaService);
      base = await app.getUrl();
      if (
        (await prisma.user.count()) ||
        (await prisma.financialAccount.count())
      )
        throw new Error(
          'Synthetic fixtures require an empty disposable database.',
        );
    });

    afterAll(async () => {
      try {
        await app?.close();
        await prisma?.$disconnect();
      } finally {
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    async function account(role: UserRole) {
      const user = await prisma!.user.create({
        data: {
          name: 'Synthetic finance QA',
          email: `sortex-finance-${randomUUID()}@example.test`,
          password: await hash(password, 4),
          role,
        },
      });
      return user;
    }

    async function mobile(email: string) {
      const client = new SortexClient(base, {
        read: () => Promise.resolve(null),
        write: async () => {},
        clear: async () => {},
      });
      await client.login(email, password);
      return client;
    }

    async function webSession(email: string, userId: string) {
      // Check the exact local Nest instance before sending fixture credentials.
      const health = await fetch(web + '/api/health', { redirect: 'error' });
      expect(health.status).toBe(200);
      expect(((await health.json()) as { version: string }).version).toBe(
        version,
      );
      const login = await fetch(web + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
        redirect: 'error',
      });
      expect(login.status).toBe(200);
      expect(((await login.json()) as { user: { id: string } }).user.id).toBe(
        userId,
      );
      const cookie = login.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ');
      expect(cookie).not.toBe('');
      return { cookie };
    }

    it('loads truthful, paginated internal values for the owner without mutating the ledger', async () => {
      const owner = await account(UserRole.ORGANIZER);
      const other = await account(UserRole.ORGANIZER);
      const empty = await account(UserRole.ORGANIZER);
      const buyer = await account(UserRole.BUYER);
      const ledger = await prisma!.financialAccount.create({
        data: {
          ownerType: 'ORGANIZER',
          ownerId: owner.id,
          availableBalance: '8.00',
          pendingBalance: '10.00',
          blockedBalance: '2.00',
          lifetimeGrossRevenue: '9999999999999999.99',
          lifetimeNetRevenue: '20.00',
          lifetimePlatformFees: '1.29',
          lifetimeGatewayFees: '0.71',
        },
      });
      const foreign = await prisma!.financialAccount.create({
        data: {
          ownerType: 'ORGANIZER',
          ownerId: other.id,
          availableBalance: '123.45',
        },
      });
      const seed = {
        type: 'ORGANIZER_NET_REVENUE',
        direction: 'CREDIT',
        status: 'PENDING',
        amount: '10.00',
        balanceBefore: '0.00',
        balanceAfter: '10.00',
        description: 'Synthetic read-only fixture',
        metadata: { private: 'not exposed' },
      } as const;
      const pending = await prisma!.ledgerEntry.create({
        data: {
          ...seed,
          accountId: ledger.id,
          reference: 'finance-synthetic-pending',
          availableAt: new Date('2020-01-01T00:00:00.000Z'),
          createdAt: new Date('2026-10-02T00:00:00.000Z'),
        },
      });
      const privateForeign = await prisma!.ledgerEntry.create({
        data: {
          ...seed,
          accountId: foreign.id,
          reference: 'finance-synthetic-foreign',
        },
      });
      await prisma!.ledgerEntry.createMany({
        data: Array.from({ length: 15 }, (_, i) => ({
          ...seed,
          amount: '0.71',
          accountId: ledger.id,
          reference: `finance-synthetic-${i}`,
          type: 'GATEWAY_FEE',
          direction: 'DEBIT',
          status: 'COMPLETED',
          createdAt: new Date(
            `2026-10-01T00:00:${String(i).padStart(2, '0')}.000Z`,
          ),
        })),
      });

      const native = await mobile(owner.email);
      const current = organizerFinanceSession(native)!;
      const a = await loadOrganizerFinance(native, current, 1);
      const b = await loadOrganizerFinance(native, current, 2);
      if (a.kind !== 'ok' || b.kind !== 'ok')
        throw new Error('Native snapshot unavailable.');
      expect(a.balance).toEqual({
        currency: 'BRL',
        accountExists: true,
        gross: '9999999999999999.99',
        net: '20.00',
        available: '8.00',
        pending: '10.00',
        blocked: '2.00',
        platformFees: '1.29',
        gatewayFees: '0.71',
      });
      expect(a.statement.pagination).toEqual({
        page: 1,
        limit: 15,
        total: 16,
        pages: 2,
      });
      expect(a.statement.data[0]).toMatchObject({
        id: pending.id,
        amount: '10.00',
        status: 'PENDING',
      });
      const all = [...a.statement.data, ...b.statement.data];
      expect(new Set(all.map((row) => row.id)).size).toBe(16);
      expect(all.some((row) => row.id === privateForeign.id)).toBe(false);

      const auth = async (email: string) => {
        const response = await fetch(base + '/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        expect(response.status).toBe(201);
        return {
          Authorization: `Bearer ${((await response.json()) as { accessToken: string }).accessToken}`,
        };
      };
      const ownerHeaders = await auth(owner.email);
      for (const url of [
        '/finance/balance/snapshot',
        '/finance/statement/snapshot',
      ]) {
        expect((await fetch(base + url)).status).toBe(401);
        expect(
          (await fetch(base + url, { headers: await auth(buyer.email) }))
            .status,
        ).toBe(403);
      }
      const statement = await fetch(
        base + '/finance/statement/snapshot?page=1&limit=15',
        { headers: ownerHeaders },
      );
      expect(statement.headers.get('cache-control')).toBe('private, no-store');
      expect(await statement.json()).toEqual(a.statement);
      if (web) {
        const headers = await webSession(owner.email, owner.id);
        for (const [suffix, expected] of [
          ['/balance/snapshot', a.balance],
          ['/statement/snapshot?page=1&limit=15', a.statement],
          ['/statement/snapshot?page=2&limit=15', b.statement],
        ] as const) {
          const result = await fetch(web + '/api/finance' + suffix, {
            headers,
            redirect: 'error',
          });
          expect(result.status).toBe(200);
          expect(result.headers.get('cache-control')).toBe('private, no-store');
          expect(await result.json()).toEqual(expected);
        }
      }
      expect(
        (
          await fetch(base + '/finance/statement/snapshot?page=1.5', {
            headers: ownerHeaders,
          })
        ).status,
      ).toBe(400);

      const another = await mobile(other.email);
      const unrelated = await loadOrganizerFinance(
        another,
        organizerFinanceSession(another)!,
        1,
      );
      expect(unrelated).toMatchObject({
        kind: 'ok',
        balance: { available: '123.45' },
        statement: {
          data: [expect.objectContaining({ id: privateForeign.id })],
        },
      });
      const newOrganizer = await mobile(empty.email);
      const notOpened = await loadOrganizerFinance(
        newOrganizer,
        organizerFinanceSession(newOrganizer)!,
        1,
      );
      expect(notOpened).toMatchObject({
        kind: 'ok',
        balance: { accountExists: false },
        statement: { data: [], pagination: { total: 0, pages: 0 } },
      });
      expect(await prisma!.financialAccount.count()).toBe(2);
      expect(await prisma!.ledgerEntry.count()).toBe(17);
      expect(
        await prisma!.auditLog.count({ where: { action: 'BALANCE_RELEASED' } }),
      ).toBe(0);
      expect(
        (
          await prisma!.ledgerEntry.findUniqueOrThrow({
            where: { id: pending.id },
          })
        ).status,
      ).toBe(LedgerStatus.PENDING);
    });

    const withWeb = web ? it : it.skip;
    withWeb(
      'keeps the legacy ledger read-only across Web and native refresh',
      async () => {
        const owner = await account(UserRole.ORGANIZER);
        const other = await account(UserRole.ORGANIZER);
        async function seed(organizerId: string, label: string) {
          const account = await prisma!.financialAccount.create({
            data: {
              ownerType: 'ORGANIZER',
              ownerId: organizerId,
              availableBalance: '8.00',
              pendingBalance: '10.00',
              blockedBalance: '2.00',
              lifetimeGrossRevenue: '22.00',
              lifetimeNetRevenue: '20.00',
              lifetimePlatformFees: '1.29',
              lifetimeGatewayFees: '0.71',
            },
          });
          const due = await prisma!.ledgerEntry.create({
            data: {
              accountId: account.id,
              type: 'ORGANIZER_NET_REVENUE',
              direction: 'CREDIT',
              status: 'PENDING',
              amount: '10.00',
              balanceBefore: '8.00',
              balanceAfter: '8.00',
              availableAt: new Date('2020-01-01T00:00:00.000Z'),
              reference: `synthetic-finance-web-overview-${label}`,
              description:
                'Synthetic local due credit; no provider transaction',
            },
          });
          return { account, due };
        }
        const own = await seed(owner.id, 'owner');
        const foreign = await seed(other.id, 'other');
        const native = await mobile(owner.email);
        const otherNative = await mobile(other.email);
        const ownSession = organizerFinanceSession(native)!;
        const otherSession = organizerFinanceSession(otherNative)!;
        const before = await loadOrganizerFinance(native, ownSession, 1);
        const foreignBefore = await loadOrganizerFinance(
          otherNative,
          otherSession,
          1,
        );
        if (before.kind !== 'ok' || foreignBefore.kind !== 'ok')
          throw new Error('Synthetic original snapshot unavailable.');
        expect(before.balance).toMatchObject({
          available: '8.00',
          pending: '10.00',
          blocked: '2.00',
          platformFees: '1.29',
          gatewayFees: '0.71',
        });
        expect(before.statement.data).toEqual([
          expect.objectContaining({
            id: own.due.id,
            amount: '10.00',
            status: LedgerStatus.PENDING,
          }),
        ]);
        expect(foreignBefore.statement.data).toEqual([
          expect.objectContaining({
            id: foreign.due.id,
            status: LedgerStatus.PENDING,
          }),
        ]);
        expect(
          await prisma!.auditLog.count({
            where: { action: 'BALANCE_RELEASED' },
          }),
        ).toBe(0);

        const headers = await webSession(owner.email, owner.id);
        const requests: string[] = [];
        const overviewPath = '/api/finance/overview';
        const statementPath = '/api/finance/statement?limit=100';
        const campaignsPath = '/api/finance/campaigns';
        const overviewWaiting = gate();
        const allowOverview = gate();
        type WebOverview = {
          account: { id: string };
          balance: Record<string, number>;
        };
        type WebStatement = { data: { id: string; status: LedgerStatus }[] };
        async function get<T>(path: string): Promise<T> {
          requests.push(path);
          if (path === overviewPath) {
            overviewWaiting.open();
            await allowOverview.waiting;
          }
          const response = await fetch(web + path, {
            headers,
            redirect: 'error',
          });
          expect(response.status).toBe(200);
          expect(response.headers.get('cache-control')).toBe(
            'private, no-store',
          );
          return (await response.json()) as T;
        }
        function loadWebDashboard() {
          return loadOrganizerFinanceDashboard<
            WebOverview,
            WebStatement,
            unknown[]
          >(get, () => true);
        }

        const opening = loadWebDashboard();
        let startedBeforeOverview: string[];
        try {
          await overviewWaiting.waiting;
          startedBeforeOverview = [...requests];
        } finally {
          allowOverview.open();
        }
        const dashboard = await opening;
        expect(startedBeforeOverview).toEqual([overviewPath]);
        expect(requests).toEqual([overviewPath, statementPath, campaignsPath]);
        expect(dashboard?.statement.data).toMatchObject([
          { id: own.due.id, status: LedgerStatus.PENDING },
        ]);
        expect(dashboard?.campaigns).toEqual([]);
        const website = dashboard!.overview;
        expect(website.account.id).toBe(own.account.id);
        expect(website.balance).toMatchObject({
          available: 8,
          pending: 10,
          blocked: 2,
          platformFees: 1.29,
          gatewayFees: 0.71,
        });

        const after = await loadOrganizerFinance(native, ownSession, 1);
        expect(after).toEqual(before);
        // Repeated read visits must not release internal credits or write audit.
        expect((await loadWebDashboard())?.overview.balance).toEqual(
          website.balance,
        );
        expect(await loadOrganizerFinance(native, ownSession, 1)).toEqual(
          after,
        );
        expect(
          await loadOrganizerFinance(otherNative, otherSession, 1),
        ).toEqual(foreignBefore);
        const audits = await prisma!.auditLog.findMany({
          where: { action: 'BALANCE_RELEASED' },
        });
        expect(audits).toHaveLength(0);
        expect(
          await prisma!.ledgerEntry.findUnique({
            where: { id: own.due.id },
          }),
        ).toEqual(own.due);
        expect(
          await prisma!.financialAccount.findUnique({
            where: { id: own.account.id },
          }),
        ).toEqual(own.account);
        expect(
          await prisma!.ledgerEntry.findUnique({
            where: { id: foreign.due.id },
          }),
        ).toEqual(foreign.due);
        expect(
          await prisma!.financialAccount.findUnique({
            where: { id: foreign.account.id },
          }),
        ).toEqual(foreign.account);
        expect(await prisma!.payment.count()).toBe(0);
        expect(await prisma!.payoutRequest.count()).toBe(0);
      },
    );

    it('executes both retired maturity routines without changing historically eligible entries or audits', async () => {
      const owner = await account(UserRole.ORGANIZER);
      const buyer = await account(UserRole.BUYER);
      const a = await prisma!.financialAccount.create({
        data: {
          ownerType: 'ORGANIZER',
          ownerId: owner.id,
          availableBalance: 8,
          pendingBalance: 20,
        },
      });
      const campaign = await prisma!.campaign.create({
        data: {
          organizerId: owner.id,
          title: 'Synthetic historical ledger',
          slug: randomUUID(),
          totalNumbers: 10,
          numberPrice: 20,
        },
      });
      const entry = await prisma!.ledgerEntry.create({
        data: {
          accountId: a.id,
          campaignId: campaign.id,
          type: 'ORGANIZER_NET_REVENUE',
          direction: 'CREDIT',
          status: 'PENDING',
          amount: 20,
          balanceBefore: 8,
          balanceAfter: 8,
          availableAt: new Date('2020-01-01T00:00:00Z'),
          description: 'Synthetic legacy historical entry',
          reference: 'legacy-' + randomUUID(),
        },
      });
      const purchase = await prisma!.purchase.create({
        data: {
          buyerId: buyer.id,
          campaignId: campaign.id,
          quantity: 1,
          selectionMode: 'MANUAL',
          unitPrice: 20,
          subtotal: 20,
          discount: 0,
          total: 20,
          status: 'PAID',
          expiresAt: new Date('2020-01-01T00:00:00Z'),
        },
      });
      const program = await prisma!.affiliateProgram.create({
        data: {
          organizerId: owner.id,
          name: 'Synthetic historical program',
          commissionType: 'FIXED',
        },
      });
      const affiliate = await prisma!.affiliate.create({
        data: {
          organizerId: owner.id,
          programId: program.id,
          name: 'Synthetic affiliate',
          email: 'legacy-' + randomUUID() + '@example.test',
          referralCode: randomUUID(),
          slug: randomUUID(),
        },
      });
      const created = await prisma!.affiliateConversion.create({
        data: {
          affiliateId: affiliate.id,
          programId: program.id,
          campaignId: campaign.id,
          purchaseId: purchase.id,
          buyerId: buyer.id,
          grossAmount: 20,
          eligibleAmount: 20,
          commissionAmount: 2,
          status: 'APPROVED',
        },
      });
      const commission = await prisma!.affiliateCommission.create({
        data: {
          affiliateId: affiliate.id,
          conversionId: created.id,
          amount: 2,
          status: 'APPROVED',
          availableAt: new Date('2020-01-01T00:00:00Z'),
        },
      });
      const auditsBefore = await prisma!.auditLog.count();
      const beforeSummary = await prisma!.campaignFinancialSummary.findUnique({
        where: { campaignId: campaign.id },
      });
      const availability = app!.get(BalanceAvailabilityService);
      const affiliateAvailability = app!.get(AffiliateCommissionService);
      await expect(availability.releaseDue()).resolves.toEqual({ released: 0 });
      await expect(availability.releaseDue(a.id)).resolves.toEqual({
        released: 0,
      });
      await expect(
        prisma!.$transaction((tx) => affiliateAvailability.releaseDue(tx)),
      ).resolves.toEqual({ released: 0 });
      expect(await prisma!.auditLog.count()).toBe(auditsBefore);
      expect(
        await prisma!.auditLog.count({ where: { action: 'BALANCE_RELEASED' } }),
      ).toBe(0);
      expect(
        await prisma!.ledgerEntry.findUnique({ where: { id: entry.id } }),
      ).toEqual(entry);
      expect(
        await prisma!.financialAccount.findUnique({ where: { id: a.id } }),
      ).toEqual(a);
      expect(
        await prisma!.campaignFinancialSummary.findUnique({
          where: { campaignId: campaign.id },
        }),
      ).toEqual(beforeSummary);
      expect(
        await prisma!.affiliateCommission.findUnique({
          where: { id: commission.id },
        }),
      ).toEqual(commission);
      expect(
        await prisma!.affiliateConversion.findUnique({
          where: { id: created.id },
        }),
      ).toEqual(created);
    });
  },
);
