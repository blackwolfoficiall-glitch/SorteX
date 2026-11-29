import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CampaignAdPauseStatus,
  OrganizerIntegrationStatus,
  OrganizerIntegrationType,
  SortexAdStatus,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import {
  assertCampaignOperable,
  lockCampaignOperation,
} from '../common/campaign-operational-lock';
import { PrismaService } from '../prisma/prisma.service';
import {
  MAX_PAUSE_ATTEMPTS,
  PAUSE_LEASE_MS,
  readAdPauseConfig,
} from './ad-pause-policy';
import {
  MetaExactAdPause,
  MetaPauseError,
  selectedMetaAccount,
} from './meta-exact-ad-pause';

const ACTIONABLE = [
  CampaignAdPauseStatus.PENDING,
  CampaignAdPauseStatus.FAILED,
  CampaignAdPauseStatus.MANUAL,
];

@Injectable()
export class CampaignAdPausesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly meta: MetaExactAdPause,
  ) {}

  async list(organizerId?: string) {
    const disabled = !readAdPauseConfig().enabled;
    const where = organizerId
      ? { ad: { organizerId, campaign: { organizerId } } }
      : {};
    const [open, rows] = await Promise.all([
      this.prisma.campaignAdPause.count({
        where: { ...where, status: { in: ACTIONABLE } },
      }),
      this.prisma.campaignAdPause.findMany({
        where,
        take: 100,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          channel: true,
          status: true,
          confirmedAt: true,
          createdAt: true,
          attempts: true,
          failure: true,
          nextAttempt: true,
          ad: {
            select: {
              id: true,
              name: true,
              campaign: { select: { id: true, title: true } },
            },
          },
        },
      }),
    ]);
    const manualChannels = ['Google Ads', 'YouTube', 'TikTok Ads'];
    return {
      open,
      manualChannels,
      ...(organizerId ? {} : { workerEnabled: !disabled }),
      items: rows.map(({ ad, attempts, failure, nextAttempt, ...row }) => ({
        ...row,
        ad,
        attention:
          row.status === 'MANUAL' ||
          row.status === 'FAILED' ||
          (row.status === 'PENDING' && disabled),
        ...(organizerId ? {} : { attempts, failure, nextAttempt }),
      })),
    };
  }

  async run() {
    if (!readAdPauseConfig().enabled)
      return { claimed: 0, paused: 0, retried: 0, failed: 0 };
    const outcomes = await Promise.all(
      Array.from({ length: 3 }, () => this.processOne()),
    );
    return {
      claimed: outcomes.filter(Boolean).length,
      paused: outcomes.filter((x) => x === 'PAUSED').length,
      retried: outcomes.filter((x) => x === 'PENDING').length,
      failed: outcomes.filter((x) => x === 'FAILED').length,
    };
  }

  /** Acquire an activation lease before any external activation request.
   * Moderation may commit immediately; its worker waits for this fence to drain. */
  async withActivationFence<T>(
    ad: { id: string; campaignId: string; organizerId: string },
    operation: (check: () => Promise<void>, fence: string) => Promise<T>,
  ): Promise<T> {
    const fence = randomUUID();
    const until = new Date(Date.now() + PAUSE_LEASE_MS);
    await this.prisma.$transaction(async (tx) => {
      assertCampaignOperable(await lockCampaignOperation(tx, ad.campaignId));
      const latest = await tx.sortexAdCampaign.findFirst({
        where: {
          id: ad.id,
          campaignId: ad.campaignId,
          organizerId: ad.organizerId,
        },
        select: { activationUntil: true },
      });
      if (!latest) throw new NotFoundException('Divulgação não encontrada.');
      if (latest.activationUntil && latest.activationUntil > new Date())
        throw new ConflictException(
          'Uma atualização do anúncio ainda está em andamento.',
        );
      const activePause = await tx.campaignAdPause.count({
        where: { adId: ad.id, channel: 'META', status: 'PENDING' },
      });
      if (activePause)
        throw new ConflictException(
          'A confirmação da pausa deste anúncio ainda está pendente.',
        );
      await tx.sortexAdCampaign.update({
        where: { id: ad.id },
        data: { activationFence: fence, activationUntil: until },
      });
    });
    const check = () =>
      this.prisma.$transaction(async (tx) => {
        assertCampaignOperable(await lockCampaignOperation(tx, ad.campaignId));
        const live = await tx.sortexAdCampaign.findFirst({
          where: {
            id: ad.id,
            campaignId: ad.campaignId,
            organizerId: ad.organizerId,
            activationFence: fence,
            activationUntil: { gt: new Date(Date.now() + 8_000) },
          },
          select: { id: true },
        });
        if (!live)
          throw new ConflictException(
            'Atualize a página antes de tentar novamente.',
          );
      });
    // If an outbound call failed or timed out, retain the lease to drain any
    // ambiguous in-flight request. The worker rechecks actual provider state.
    const result = await operation(check, fence);
    await this.prisma.sortexAdCampaign.updateMany({
      where: { id: ad.id, activationFence: fence },
      data: { activationFence: null, activationUntil: null },
    });
    return result;
  }

  private async processOne() {
    const lease = randomUUID();
    const job = await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string; attempts: number }[]>`
        SELECT q."id", q."attempts"
        FROM "CampaignAdPause" q JOIN "SortexAdCampaign" ad ON ad."id" = q."adId"
        WHERE q."status" = 'PENDING' AND q."channel" = 'META'
          AND q."nextAttempt" <= (NOW() AT TIME ZONE 'UTC') AND (q."leaseUntil" IS NULL OR q."leaseUntil" <= (NOW() AT TIME ZONE 'UTC'))
          AND (ad."activationUntil" IS NULL OR ad."activationUntil" <= (NOW() AT TIME ZONE 'UTC'))
          AND NOT EXISTS (
            SELECT 1 FROM "CampaignAdPause" older
            WHERE older."adId" = q."adId" AND older."channel" = 'META'
              AND older."status" = 'PENDING'
              AND (older."createdAt", older."id") < (q."createdAt", q."id")
          )
        ORDER BY q."nextAttempt", q."id"
        LIMIT 1 FOR UPDATE OF q SKIP LOCKED
      `;
      if (!row) return null;
      const updated = await tx.campaignAdPause.update({
        where: { id: row.id },
        data: {
          lease,
          leaseUntil: new Date(Date.now() + PAUSE_LEASE_MS),
          ...(row.attempts < MAX_PAUSE_ATTEMPTS
            ? { attempts: { increment: 1 } }
            : {}),
        },
        include: {
          ad: {
            include: { campaign: { select: { id: true, organizerId: true } } },
          },
        },
      });
      return { ...updated, exhausted: row.attempts >= MAX_PAUSE_ATTEMPTS };
    });
    if (!job) return null;
    let state: CampaignAdPauseStatus = 'PAUSED';
    let failure: string | null = null;
    try {
      // A process lost during the fifth attempt is reaped, never granted a sixth.
      if (job.exhausted) throw new MetaPauseError('RETRY_EXHAUSTED', true);
      if (
        !job.externalAdId ||
        job.ad.organizerId !== job.ad.campaign.organizerId ||
        job.ad.externalAdId !== job.externalAdId
      )
        throw new MetaPauseError('ACCOUNT_MISMATCH', true);
      const integration = await this.prisma.organizerIntegration.findUnique({
        where: {
          organizerId_type: {
            organizerId: job.ad.organizerId,
            type: OrganizerIntegrationType.META_ADS,
          },
        },
        select: {
          status: true,
          sandbox: true,
          publicConfig: true,
          secretCiphertext: true,
          permissions: true,
        },
      });
      const account = selectedMetaAccount(integration?.publicConfig);
      if (
        !integration ||
        integration.sandbox ||
        integration.status !== OrganizerIntegrationStatus.CONNECTED ||
        !account ||
        !integration.permissions.includes('ads_management') ||
        !integration.secretCiphertext
      )
        throw new MetaPauseError('RECONNECT_META', true);
      await this.meta.pause(
        job.externalAdId,
        account,
        integration.secretCiphertext,
        async () => {
          const current = await this.prisma.campaignAdPause.findFirst({
            where: {
              id: job.id,
              lease,
              leaseUntil: { gt: new Date(Date.now() + 8_000) },
            },
            select: { id: true },
          });
          if (!current) throw new MetaPauseError('RETRY_NETWORK');
        },
      );
    } catch (error) {
      const known =
        error instanceof MetaPauseError
          ? error
          : new MetaPauseError('RETRY_NETWORK');
      state =
        known.permanent || job.attempts >= MAX_PAUSE_ATTEMPTS
          ? 'FAILED'
          : 'PENDING';
      failure = known.reason;
    }
    const saved = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const result = await tx.campaignAdPause.updateMany({
        where: {
          id: job.id,
          lease,
          status: 'PENDING',
          leaseUntil: { gt: now },
        },
        data: {
          status: state,
          failure,
          lease: null,
          leaseUntil: null,
          confirmedAt: state === 'PAUSED' ? now : null,
          ...(state === 'PENDING'
            ? {
                nextAttempt: new Date(
                  now.getTime() + 60_000 * 2 ** (job.attempts - 1),
                ),
              }
            : {}),
        },
      });
      if (!result.count) return null;
      if (state !== 'PENDING') {
        await tx.auditLog.create({
          data: {
            entityType: 'SORTEX_AD',
            entityId: job.adId,
            action: 'CAMPAIGN_AD_PAUSE_' + state,
            metadata: {
              jobId: job.id,
              campaignId: job.ad.campaignId,
              attempts: job.attempts,
              reason: failure,
            },
          },
        });
        if (state === 'FAILED') {
          await tx.notification.create({
            data: {
              userId: job.ad.organizerId,
              type: 'SORTEX_AD_PAUSE_ATTENTION',
              title: 'Confira a pausa do anúncio na Meta',
              message:
                'Não foi possível confirmar a pausa. Abra o gerenciador da Meta para verificar ou reconecte sua conta no SorteX Ads.',
              data: {
                campaignId: job.ad.campaignId,
                adId: job.adId,
                path: '/dashboard/ads',
              },
            },
          });
        } else if (
          job.ad.channels.length &&
          job.ad.channels.every(
            (channel) => channel === 'FACEBOOK' || channel === 'INSTAGRAM',
          )
        ) {
          await tx.sortexAdCampaign.updateMany({
            where: {
              id: job.adId,
              externalAdId: job.externalAdId,
              status: SortexAdStatus.LIVE_ACTIVE,
            },
            data: { status: 'PAUSED', lastSyncedAt: now },
          });
        }
      }
      return state;
    });
    return saved;
  }
}
