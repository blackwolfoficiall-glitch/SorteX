-- Read only. Run after the review migration; compare item membership and
-- original phase, including confirmed and AuditLog-only cases.
WITH facts AS (
  SELECT s."paymentId", s.phase, s."blockedAt" FROM "BlockedPaymentReviewSources" s
)
SELECT
  (SELECT count(*) FROM "Payment" WHERE "metadata" @> '{"campaignBlockManualReview":true}'::jsonb) AS flagged_metadata,
  (SELECT count(*) FROM facts) AS expected_report,
  (SELECT count(*) FROM "BlockedPaymentReview") AS actual_report,
  (SELECT count(*) FROM facts f WHERE NOT EXISTS (SELECT 1 FROM "BlockedPaymentReview" r WHERE r."paymentId" = f."paymentId")) AS missing,
  (SELECT count(*) FROM "BlockedPaymentReview" r WHERE NOT EXISTS (SELECT 1 FROM facts f WHERE f."paymentId" = r."paymentId")) AS unexpected,
  (SELECT count(*) FROM facts f JOIN "BlockedPaymentReview" r USING ("paymentId") WHERE r.phase <> f.phase) AS phase_mismatch,
  (SELECT count(*) FROM facts f JOIN "BlockedPaymentReview" r USING ("paymentId") WHERE f."blockedAt" IS DISTINCT FROM r."blockedAt") AS date_mismatch,
  NOT EXISTS (
    SELECT 1 FROM facts f FULL OUTER JOIN "BlockedPaymentReview" r USING ("paymentId")
    WHERE f.phase IS DISTINCT FROM r.phase OR f."blockedAt" IS DISTINCT FROM r."blockedAt"
  ) AS reconciled;
