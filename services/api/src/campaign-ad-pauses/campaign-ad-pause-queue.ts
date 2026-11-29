import { randomUUID } from 'node:crypto';
import {
  CampaignAdPauseChannel,
  CampaignAdPauseStatus,
  Prisma,
  SortexAdChannel,
} from '@prisma/client';
import { metaAssetId } from './meta-exact-ad-pause';

export async function enqueueCampaignAdPauses(
  tx: Prisma.TransactionClient,
  campaignId: string,
  organizerId: string,
  cycle: string,
) {
  const ads = await tx.sortexAdCampaign.findMany({
    where: { campaignId, organizerId },
    select: { id: true, channels: true, externalAdId: true, status: true },
  });
  const jobs: Prisma.CampaignAdPauseCreateManyInput[] = [];
  for (const ad of ads) {
    const externalAdId = metaAssetId(ad.externalAdId);
    if (
      ad.externalAdId ||
      (ad.status === 'LIVE_ACTIVE' &&
        ad.channels.some(
          (channel) => channel === 'FACEBOOK' || channel === 'INSTAGRAM',
        ))
    ) {
      jobs.push({
        adId: ad.id,
        cycle,
        channel: CampaignAdPauseChannel.META,
        externalAdId,
        status: externalAdId
          ? CampaignAdPauseStatus.PENDING
          : CampaignAdPauseStatus.MANUAL,
      });
    }
    if (['SCHEDULED', 'LIVE_ACTIVE', 'PAUSED'].includes(ad.status)) {
      for (const channel of [
        SortexAdChannel.GOOGLE,
        SortexAdChannel.YOUTUBE,
        SortexAdChannel.TIKTOK,
      ] as const) {
        if (ad.channels.includes(channel)) {
          jobs.push({
            adId: ad.id,
            cycle,
            channel,
            status: CampaignAdPauseStatus.MANUAL,
          });
        }
      }
    }
  }
  if (jobs.length)
    await tx.campaignAdPause.createMany({ data: jobs, skipDuplicates: true });
}

export function campaignAdPauseCycle(current: {
  publicationBlocked: boolean;
  adPauseCycle: string | null;
}) {
  return current.publicationBlocked && current.adPauseCycle
    ? current.adPauseCycle
    : randomUUID();
}
