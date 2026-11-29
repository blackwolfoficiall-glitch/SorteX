CREATE TABLE "BlockedPaymentReview" (
    "paymentId" TEXT NOT NULL,
    "phase" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "blockedAt" TIMESTAMP(3),
    "auditAt" TIMESTAMP(3),
    "auditId" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BlockedPaymentReview_pkey" PRIMARY KEY ("paymentId"),
    CONSTRAINT "BlockedPaymentReview_phase_check" CHECK ("phase" IN ('CONFIRMED_REVIEW', 'PROVIDER_CLOSURE_REQUIRED')),
    CONSTRAINT "BlockedPaymentReview_status_check" CHECK ("status" IN ('PENDING', 'IN_REVIEW', 'REVIEWED')),
    CONSTRAINT "BlockedPaymentReview_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "BlockedPaymentReview_status_blockedAt_idx" ON "BlockedPaymentReview"("status","blockedAt");
CREATE INDEX "BlockedPaymentReview_phase_blockedAt_idx" ON "BlockedPaymentReview"("phase","blockedAt");

-- The oldest attributable audit decision is authoritative. A metadata-only
-- case proves it was reviewed for moderation, not the date of the block.
CREATE VIEW "BlockedPaymentReviewSources" AS
WITH audit AS (
  SELECT DISTINCT ON (a."entityId") a."entityId" AS "paymentId", a."createdAt" AS "auditAt", a.id AS "auditId",
    CASE WHEN a."action" = 'CAMPAIGN_BLOCK_PAYMENT_REVIEW'
        AND a."metadata"->>'phase' = 'CONFIRMED_REVIEW'
      THEN 'CONFIRMED_REVIEW' ELSE 'PROVIDER_CLOSURE_REQUIRED' END AS phase
  FROM "AuditLog" a JOIN "Payment" p ON p.id = a."entityId"
  WHERE a."entityType" = 'PAYMENT' AND
    a."action" IN ('CAMPAIGN_BLOCK_PAYMENT_REVIEW', 'CAMPAIGN_BLOCK_PROVIDER_APPROVAL_REVIEW')
  ORDER BY a."entityId", a."createdAt", a.id
), blocks AS (
  SELECT a."entityId" AS "paymentId", min(a."createdAt") AS "blockedAt"
  FROM "AuditLog" a
  WHERE a."entityType" = 'PAYMENT' AND a."action" = 'CAMPAIGN_BLOCK_PAYMENT_REVIEW'
  GROUP BY a."entityId"
)
SELECT p.id AS "paymentId", COALESCE(audit.phase, 'PROVIDER_CLOSURE_REQUIRED') AS phase,
  audit."auditAt", audit."auditId", blocks."blockedAt"
FROM "Payment" p LEFT JOIN audit ON audit."paymentId" = p.id
LEFT JOIN blocks ON blocks."paymentId" = p.id
WHERE audit."paymentId" IS NOT NULL OR p."metadata" @> '{"campaignBlockManualReview": true}'::jsonb;

INSERT INTO "BlockedPaymentReview" ("paymentId", "phase", "blockedAt", "auditAt", "auditId")
SELECT "paymentId", phase, "blockedAt", "auditAt", "auditId" FROM "BlockedPaymentReviewSources";

-- Keep the projection inside the transaction that wrote the fact. Triggers
-- do not issue gateway commands or touch money, tickets, or payment state.
CREATE FUNCTION "project_blocked_payment_metadata"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."metadata" @> '{"campaignBlockManualReview": true}'::jsonb THEN
    INSERT INTO "BlockedPaymentReview" ("paymentId", phase)
    VALUES (NEW.id, 'PROVIDER_CLOSURE_REQUIRED')
    ON CONFLICT ("paymentId") DO NOTHING;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "blocked_payment_metadata_projection"
AFTER INSERT OR UPDATE OF "metadata" ON "Payment"
FOR EACH ROW EXECUTE FUNCTION "project_blocked_payment_metadata"();

CREATE FUNCTION "project_blocked_payment_audit"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  phase_snapshot TEXT;
BEGIN
  IF NEW."entityType" <> 'PAYMENT' OR
      NEW."action" NOT IN ('CAMPAIGN_BLOCK_PAYMENT_REVIEW', 'CAMPAIGN_BLOCK_PROVIDER_APPROVAL_REVIEW')
      OR NOT EXISTS (SELECT 1 FROM "Payment" WHERE id = NEW."entityId") THEN
    RETURN NEW;
  END IF;
  phase_snapshot := CASE WHEN NEW."action" = 'CAMPAIGN_BLOCK_PAYMENT_REVIEW'
      AND NEW."metadata"->>'phase' = 'CONFIRMED_REVIEW'
    THEN 'CONFIRMED_REVIEW' ELSE 'PROVIDER_CLOSURE_REQUIRED' END;
  -- A later gateway notice proves a review, not the date of the original block.
  INSERT INTO "BlockedPaymentReview" ("paymentId", phase, "blockedAt", "auditAt", "auditId")
  VALUES (NEW."entityId", phase_snapshot,
    CASE WHEN NEW."action" = 'CAMPAIGN_BLOCK_PAYMENT_REVIEW' THEN NEW."createdAt" END,
    NEW."createdAt", NEW.id)
  ON CONFLICT ("paymentId") DO UPDATE SET
    phase = CASE WHEN "BlockedPaymentReview"."auditAt" IS NULL OR
      (EXCLUDED."auditAt", EXCLUDED."auditId") < ("BlockedPaymentReview"."auditAt", "BlockedPaymentReview"."auditId")
      THEN EXCLUDED.phase ELSE "BlockedPaymentReview".phase END,
    "blockedAt" = LEAST(EXCLUDED."blockedAt", "BlockedPaymentReview"."blockedAt"),
    "auditAt" = LEAST(EXCLUDED."auditAt", "BlockedPaymentReview"."auditAt"),
    "auditId" = CASE WHEN "BlockedPaymentReview"."auditAt" IS NULL OR
      (EXCLUDED."auditAt", EXCLUDED."auditId") < ("BlockedPaymentReview"."auditAt", "BlockedPaymentReview"."auditId")
      THEN EXCLUDED."auditId" ELSE "BlockedPaymentReview"."auditId" END;
  RETURN NEW;
END
$$;
CREATE TRIGGER "blocked_payment_audit_projection"
AFTER INSERT ON "AuditLog"
FOR EACH ROW
WHEN (NEW."entityType" = 'PAYMENT' AND NEW."action" IN ('CAMPAIGN_BLOCK_PAYMENT_REVIEW', 'CAMPAIGN_BLOCK_PROVIDER_APPROVAL_REVIEW'))
EXECUTE FUNCTION "project_blocked_payment_audit"();
