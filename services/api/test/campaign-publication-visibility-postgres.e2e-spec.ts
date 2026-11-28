import type { INestApplication } from '@nestjs/common';
import { AdminTeamRole, UserRole } from '@prisma/client';
import { hash } from 'bcrypt';
import { randomBytes, randomUUID } from 'node:crypto';
import { createApplication } from '../src/application';
import { PrismaService } from '../src/prisma/prisma.service';

const database = process.env.SORTEX_CAMPAIGN_VISIBILITY_E2E_DATABASE_URL;
const web = process.env.SORTEX_CAMPAIGN_VISIBILITY_E2E_WEB_URL;
const isolated = database ? describe : describe.skip;

isolated('Administrative campaign block across public read surfaces', () => {
  jest.setTimeout(65_000);
  let app: INestApplication | undefined;
  let prisma: PrismaService;
  let origin: string;
  let admin: string;
  let organizer: string;
  let campaignId: string;
  let organizerId: string;
  const slug = 'sorteio-' + randomUUID();
  const shareCode = randomUUID();
  const customShareCode = randomUUID();
  const affiliateCode = randomUUID();
  const title = 'Título privado depois de bloqueado';
  const prize = 'Prêmio de teste oculto';
  const regulation = 'Regulamento de teste oculto';
  const previous = new Map<string, string | undefined>();
  function auth(token: string) {
    return { Authorization: `Bearer ${token}` };
  }
  function json(data: unknown) {
    return {
      body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json' },
    };
  }

  beforeAll(async () => {
    const url = new URL(database!);
    if (
      url.protocol !== 'postgresql:' ||
      url.hostname !== '127.0.0.1' ||
      !/^\/sortex_campaign_visibility_[a-z0-9_]+$/.test(url.pathname)
    ) {
      throw new Error(
        'Use a disposable IPv4 loopback database named sortex_campaign_visibility_*.',
      );
    }
    if (web && !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(web)) {
      throw new Error('Use a disposable Next runtime on IPv4 loopback.');
    }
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
      SORTEX_CAMPAIGN_MODALITIES: '[]',
    })) {
      previous.set(key, process.env[key]);
      process.env[key] = value;
    }
    const port = Number(
      process.env.SORTEX_CAMPAIGN_VISIBILITY_E2E_API_PORT ?? 0,
    );
    if (!Number.isInteger(port) || port < 0 || port > 65535 || (web && !port))
      throw new Error('Set the API port for the disposable Next route.');
    app = await createApplication();
    await app.listen(port, '127.0.0.1');
    prisma = app.get(PrismaService);
    origin = await app.getUrl();
    if (await prisma.user.count()) throw new Error('Database is not empty.');
    const password = randomBytes(16).toString('hex');
    const digest = await hash(password, 4);
    const owner = await prisma.user.create({
      data: {
        name: 'Organizador fictício',
        email: 'organizer@example.test',
        password: digest,
        role: UserRole.ORGANIZER,
        verified: true,
      },
    });
    organizerId = owner.id;
    const reviewer = await prisma.user.create({
      data: {
        name: 'Administrador fictício',
        email: 'admin@example.test',
        password: digest,
        role: UserRole.ADMIN,
        adminTeamRole: AdminTeamRole.SUPERADMIN,
        verified: true,
      },
    });
    async function login(email: string) {
      const response = await fetch(origin + '/auth/login', {
        method: 'POST',
        ...json({ email, password }),
      });
      expect(response.status).toBe(201);
      return (await response.json()).accessToken as string;
    }
    organizer = await login(owner.email);
    admin = await login(reviewer.email);
    const campaign = await prisma.campaign.create({
      data: {
        organizerId,
        title,
        slug,
        mainPrizeName: prize,
        regulation,
        numberSelectionMode: 'MANUAL',
        status: 'PUBLISHED',
        publishedAt: new Date(Date.now() - 3_600_000),
      },
    });
    campaignId = campaign.id;
    const program = await prisma.affiliateProgram.create({
      data: {
        organizerId,
        campaignId,
        name: 'Programa fictício',
        status: 'ACTIVE',
        commissionType: 'PERCENTAGE',
      },
    });
    const affiliate = await prisma.affiliate.create({
      data: {
        organizerId,
        programId: program.id,
        name: 'Afiliado fictício',
        email: 'affiliate@example.test',
        status: 'ACTIVE',
        referralCode: randomUUID(),
        slug: randomUUID(),
      },
    });
    await prisma.affiliateLink.create({
      data: {
        affiliateId: affiliate.id,
        programId: program.id,
        campaignId,
        code: affiliateCode,
        slug: randomUUID(),
        url: `/campanha/${slug}`,
      },
    });
    await prisma.shareLink.create({
      data: {
        organizerId,
        campaignId,
        code: shareCode,
        channel: 'WHATSAPP',
        destinationUrl: `/campanha/${slug}`,
      },
    });
    await prisma.shareLink.create({
      data: {
        organizerId,
        code: customShareCode,
        channel: 'WHATSAPP',
        destinationUrl: `/campanha/${slug}`,
      },
    });
  });

  afterAll(async () => {
    await app?.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function change(action: 'BLOCK_PUBLICATION' | 'UNBLOCK_PUBLICATION') {
    const { headers, body } = json({
      action,
      reason: 'Motivo interno sintético',
    });
    const response = await fetch(
      origin + `/admin/campaigns/${campaignId}/action`,
      {
        method: 'POST',
        headers: { ...headers, ...auth(admin) },
        body,
      },
    );
    expect(response.status).toBe(201);
  }

  async function publicPath(path: string) {
    return fetch(origin + path, { redirect: 'manual' });
  }
  async function expectHidden(path: string, anonymousPath: string) {
    const [actual, absent] = await Promise.all([
      publicPath(path),
      publicPath(anonymousPath),
    ]);
    expect(actual.status).toBe(404);
    expect(absent.status).toBe(404);
    const one = await actual.json();
    const two = await absent.json();
    expect({ statusCode: one.statusCode, message: one.message }).toEqual({
      statusCode: two.statusCode,
      message: two.message,
    });
    expect(JSON.stringify(one)).not.toContain(title);
    expect(JSON.stringify(one)).not.toContain(prize);
    expect(JSON.stringify(one)).not.toContain(regulation);
    expect(JSON.stringify(one)).not.toContain('Motivo interno sintético');
  }

  it('hides current publication and aliases without deleting owner data; restores on unblock', async () => {
    const path = `/public/campaigns/${slug}`;
    const invisible = '/public/campaigns/never-created';
    const redirect = `/r/${slug}?ref=${affiliateCode}`;
    const track = (visitorId: string) =>
      fetch(origin + '/affiliate-links/track', {
        method: 'POST',
        ...json({
          code: affiliateCode,
          visitorId,
          landingPage: `/campanha/${slug}`,
        }),
      });
    const active = await publicPath(path);
    expect(active.status).toBe(200);
    expect(active.headers.get('cache-control')).toContain('no-store');
    expect(await active.json()).toMatchObject({ title, regulation });
    expect((await publicPath('/share/' + shareCode)).status).toBe(200);
    if (web) {
      const page = await fetch(web + `/campanha/${slug}`, {
        redirect: 'manual',
      });
      expect(page.status).toBe(200);
      expect(page.headers.get('cache-control')).toContain('no-store');
      expect((await fetch(web + redirect, { redirect: 'manual' })).status).toBe(
        307,
      );
    }
    await change('BLOCK_PUBLICATION');
    await expectHidden(path, invisible);
    await expectHidden(path + '/milestones', invisible + '/milestones');
    await expectHidden(path + '/instant-prizes', invisible + '/instant-prizes');
    for (const endpoint of ['availability', 'numbers', 'promotions']) {
      await expectHidden(path + '/' + endpoint, invisible + '/' + endpoint);
    }
    await expectHidden(
      `/public/campaigns/media/${campaignId}/cover`,
      '/public/campaigns/media/never-created/cover',
    );
    expect((await publicPath('/share/' + shareCode)).status).toBe(404);
    expect((await publicPath('/share/' + customShareCode)).status).toBe(404);
    const beforeTrack = await prisma.affiliateClick.count();
    expect((await track(randomUUID())).status).toBe(404);
    expect(await prisma.affiliateClick.count()).toBe(beforeTrack);
    const list = await publicPath('/public/campaigns');
    expect(JSON.stringify(await list.json())).not.toContain(slug);
    const hub = await publicPath(
      `/public/campaigns/organizers/${organizerId}/profile`,
    );
    expect(JSON.stringify(await hub.json())).not.toContain(slug);
    const owner = await fetch(origin + `/campaigns/${campaignId}`, {
      headers: auth(organizer),
    });
    const owned = await owner.json();
    expect(owned).toMatchObject({
      title,
      regulation,
      publicationBlocked: true,
    });
    expect(JSON.stringify(owned)).not.toContain('Motivo interno sintético');
    if (web) {
      const page = await fetch(web + `/campanha/${slug}`, {
        redirect: 'manual',
      });
      expect(page.status).toBe(404);
      expect(page.headers.get('cache-control')).toContain('no-store');
      const html = await page.text();
      expect(html).toContain('Campanha indisponível');
      expect(html).toContain('noindex');
      expect(page.headers.get('x-robots-tag')).toContain('noindex');
      expect(html).toContain(
        'property="og:title" content="Campanha indisponível"',
      );
      expect(html).not.toContain(slug);
      const absent = await fetch(web + '/campanha/never-created', {
        redirect: 'manual',
      });
      expect(absent.status).toBe(404);
      expect(await absent.text()).toBe(html);
      for (const value of [
        title,
        prize,
        regulation,
        'Motivo interno sintético',
      ])
        expect(html).not.toContain(value);
      const affiliate = await fetch(web + redirect, { redirect: 'manual' });
      expect(affiliate.status).toBe(404);
      expect(affiliate.headers.has('Set-Cookie')).toBe(false);
      expect(affiliate.headers.has('Location')).toBe(false);
      const shared = await fetch(web + `/s/${shareCode}`, {
        redirect: 'manual',
      });
      expect(shared.status).toBe(404);
      expect(shared.headers.has('Location')).toBe(false);
    }
    await change('UNBLOCK_PUBLICATION');
    const visible = await publicPath(path);
    expect(visible.status).toBe(200);
    expect(await visible.json()).toMatchObject({
      id: campaignId,
      title,
      regulation,
    });
    for (const endpoint of ['availability', 'numbers', 'promotions']) {
      const response = await publicPath(path + '/' + endpoint);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
    expect((await track(randomUUID())).status).toBe(201);
    if (web)
      expect(
        (await fetch(web + `/campanha/${slug}`, { redirect: 'manual' })).status,
      ).toBe(200);
  });
});
