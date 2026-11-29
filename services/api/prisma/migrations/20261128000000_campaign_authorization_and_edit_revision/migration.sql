-- Existing campaigns are deliberately not classified or inferred from their regulation.
ALTER TABLE "Campaign"
  ADD COLUMN "promotionModality" VARCHAR(48),
  ADD COLUMN "authorizationNumber" VARCHAR(80),
  ADD COLUMN "authorizationRequired" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "editRevision" INTEGER NOT NULL DEFAULT 0;
