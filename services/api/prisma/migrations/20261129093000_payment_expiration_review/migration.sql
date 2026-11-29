CREATE TABLE "PaymentExpirationReview" (
    "paymentId" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "reason" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextCheckAt" TIMESTAMP(3) NOT NULL,
    "lastCheckedAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PaymentExpirationReview_pkey" PRIMARY KEY ("paymentId"),
    CONSTRAINT "PaymentExpirationReview_state_check" CHECK ("state" IN ('PENDING', 'MANUAL', 'RESOLVED'))
);

CREATE INDEX "PaymentExpirationReview_state_nextCheckAt_idx" ON "PaymentExpirationReview"("state", "nextCheckAt");

ALTER TABLE "PaymentExpirationReview" ADD CONSTRAINT "PaymentExpirationReview_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "PaymentReviewHeartbeat" (
    "id" TEXT NOT NULL,
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "lastStartedAt" TIMESTAMP(3),
    "lastCompletedAt" TIMESTAMP(3),
    "lastFailedAt" TIMESTAMP(3),
    CONSTRAINT "PaymentReviewHeartbeat_pkey" PRIMARY KEY ("id")
);
