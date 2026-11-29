CREATE TYPE "CampaignAdPauseStatus" AS ENUM ('PENDING', 'PAUSED', 'MANUAL', 'FAILED');
CREATE TYPE "CampaignAdPauseChannel" AS ENUM ('META', 'GOOGLE', 'YOUTUBE', 'TIKTOK');

ALTER TABLE "Campaign" ADD COLUMN "adPauseCycle" TEXT;
ALTER TABLE "SortexAdCampaign"
  ADD COLUMN "activationFence" TEXT,
  ADD COLUMN "activationUntil" TIMESTAMP(3);

CREATE TABLE "CampaignAdPause" (
  "id" TEXT NOT NULL,
  "adId" TEXT NOT NULL,
  "cycle" TEXT NOT NULL,
  "channel" "CampaignAdPauseChannel" NOT NULL,
  "externalAdId" TEXT,
  "status" "CampaignAdPauseStatus" NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttempt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lease" TEXT,
  "leaseUntil" TIMESTAMP(3),
  "failure" TEXT,
  "confirmedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CampaignAdPause_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CampaignAdPause_adId_fkey" FOREIGN KEY ("adId") REFERENCES "SortexAdCampaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CampaignAdPause_attempts_check" CHECK ("attempts" BETWEEN 0 AND 5)
);
CREATE UNIQUE INDEX "CampaignAdPause_adId_cycle_channel_key" ON "CampaignAdPause"("adId", "cycle", "channel");
CREATE INDEX "CampaignAdPause_status_nextAttempt_leaseUntil_idx" ON "CampaignAdPause"("status", "nextAttempt", "leaseUntil");
CREATE INDEX "CampaignAdPause_adId_createdAt_idx" ON "CampaignAdPause"("adId", "createdAt");

-- Project jobs from currently blocked campaigns only; no network action.
UPDATE "Campaign" SET "adPauseCycle" = 'legacy:' || "id" WHERE "publicationBlocked";
INSERT INTO "CampaignAdPause" ("id", "adId", "cycle", "channel", "externalAdId", "status", "nextAttempt", "createdAt", "updatedAt")
SELECT md5(ad."id" || ':' || c."adPauseCycle" || ':' || x.channel), ad."id", c."adPauseCycle",
       x.channel::"CampaignAdPauseChannel",
       CASE WHEN x.channel = 'META' AND ad."externalAdId" ~ '^[0-9]{1,32}$' THEN ad."externalAdId" END,
       CASE WHEN x.channel = 'META' AND ad."externalAdId" ~ '^[0-9]{1,32}$' THEN 'PENDING'::"CampaignAdPauseStatus" ELSE 'MANUAL'::"CampaignAdPauseStatus" END,
       CURRENT_TIMESTAMP AT TIME ZONE 'UTC', CURRENT_TIMESTAMP AT TIME ZONE 'UTC', CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM "Campaign" c
JOIN "SortexAdCampaign" ad ON ad."campaignId" = c."id" AND ad."organizerId" = c."organizerId"
CROSS JOIN LATERAL (VALUES ('META'), ('GOOGLE'), ('YOUTUBE'), ('TIKTOK')) AS x(channel)
WHERE c."publicationBlocked" AND (
    (x.channel = 'META' AND (ad."externalAdId" IS NOT NULL OR
      (ad."status" = 'LIVE_ACTIVE' AND ad."channels" && ARRAY['FACEBOOK','INSTAGRAM']::"SortexAdChannel"[]))) OR
    (x.channel <> 'META' AND ad."status" IN ('SCHEDULED','LIVE_ACTIVE','PAUSED') AND x.channel::"SortexAdChannel" = ANY(ad."channels"))
);
