import type { Prisma } from '@prisma/client';

export type ApprovalReviewReason =
  'APPROVED_WITHOUT_TICKET' | 'APPROVAL_WINDOW_UNCERTAIN';

export type ExpirationReconciliationResult = {
  outcome: 'RESOLVED' | 'RETRY' | 'MANUAL';
  reason?: string;
};

export function queuePaymentReview(
  db: Pick<Prisma.TransactionClient, 'paymentExpirationReview'>,
  paymentId: string,
  reason: ApprovalReviewReason,
  now = new Date(),
) {
  // Keep the initial event & accumulated attempts, but reopen a previously
  // resolved record when newer settlement evidence warrants another review.
  return db.paymentExpirationReview.upsert({
    where: { paymentId },
    create: { paymentId, state: 'MANUAL', reason, nextCheckAt: now },
    update: { state: 'MANUAL', reason, resolvedAt: null, nextCheckAt: now },
  });
}
