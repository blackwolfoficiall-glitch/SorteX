import { createHash, timingSafeEqual } from 'node:crypto';

export const MAX_PAUSE_ATTEMPTS = 5;
export const PAUSE_LEASE_MS = 60_000;
export const META_REQUEST_TIMEOUT_MS = 5_000;

function explicitExternalMode() {
  return (
    process.env.APP_ENV === 'production' &&
    process.env.INTEGRATIONS_MODE === 'live' &&
    process.env.PAYMENT_ENV !== 'sandbox' &&
    process.env.SORTEX_AD_PAUSE_META_ENABLED === 'yes'
  );
}

export function readAdPauseConfig() {
  const workerToken = process.env.SORTEX_AD_PAUSE_WORKER_TOKEN?.trim();
  const version = process.env.META_GRAPH_VERSION?.trim();
  const encryptionKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  return {
    workerToken,
    version,
    encryptionKey,
    enabled: Boolean(
      explicitExternalMode() &&
      workerToken &&
      workerToken.length >= 32 &&
      version &&
      /^v\d{1,3}\.\d{1,2}$/.test(version) &&
      encryptionKey,
    ),
  };
}

export function hasAdPauseWorkerToken(
  candidate: string | undefined,
  expected: string | undefined,
) {
  if (!candidate || !expected) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(candidate), digest(expected));
}
