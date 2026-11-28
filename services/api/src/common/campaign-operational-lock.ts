import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

export function assertCampaignOperable(campaign: {
  publicationBlocked?: boolean;
}) {
  if (campaign.publicationBlocked)
    throw new ConflictException('Campanha indisponível.');
}

/** The same row is acquired by moderation and campaign mutations before writing. */
export async function lockCampaignOperation(
  tx: Prisma.TransactionClient,
  id: string,
) {
  const [campaign] = await tx.$queryRaw<{ publicationBlocked: boolean }[]>`
    SELECT "publicationBlocked" FROM "Campaign" WHERE "id" = ${id} FOR UPDATE
  `;
  if (!campaign) throw new NotFoundException('Campanha indisponível.');
  return campaign;
}

export function blockedPaymentReview(metadata: unknown): boolean {
  return (
    !!metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).campaignBlockManualReview === true
  );
}

export function metadataObject(metadata: unknown): Prisma.InputJsonObject {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Prisma.InputJsonObject)
    : {};
}
