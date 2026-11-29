import { createHash, timingSafeEqual } from 'node:crypto';

export const heartbeatId = 'PAYMENT_EXPIRATION';
export const tickLeaseMs = 90_000;
export const tickBudgetMs = 45_000;
export const maxChecksPerTick = 5;

function boundedNumber(
  raw: string | undefined,
  min: number,
  max: number,
  fallback: number,
) {
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

export function paymentReviewConfig(env: NodeJS.ProcessEnv = process.env) {
  const requested = env.SORTEX_PAYMENT_EXPIRY_WORKER_ENABLED === 'true';
  const token = env.SORTEX_PAYMENT_EXPIRY_WORKER_TOKEN || '';
  const startValue = env.SORTEX_PAYMENT_EXPIRY_MONITORING_START_AT || '';
  const parsedStart = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(
    startValue,
  )
    ? Date.parse(startValue)
    : NaN;
  const startedAt = Number.isFinite(parsedStart) ? new Date(parsedStart) : null;
  const enabled =
    requested &&
    env.APP_ENV === 'staging' &&
    env.PAYMENT_ENV === 'sandbox' &&
    env.FEATURE_REAL_PAYMENTS === 'false' &&
    Buffer.byteLength(token) >= 32 &&
    startedAt !== null;
  return {
    requested,
    enabled,
    token,
    startedAt,
    silenceMs:
      boundedNumber(
        env.SORTEX_PAYMENT_EXPIRY_HEARTBEAT_SECONDS,
        120,
        3_600,
        180,
      ) * 1000,
    manualRecheckMs:
      boundedNumber(
        env.SORTEX_PAYMENT_EXPIRY_MANUAL_RECHECK_MINUTES,
        5,
        1440,
        15,
      ) * 60_000,
    manualAlertMs:
      boundedNumber(
        env.SORTEX_PAYMENT_EXPIRY_MANUAL_ALERT_MINUTES,
        1,
        10_080,
        0,
      ) * 60_000,
    maxAutomaticAttempts: boundedNumber(
      env.SORTEX_PAYMENT_EXPIRY_AUTO_ATTEMPTS,
      1,
      10,
      3,
    ),
  };
}

export function hasWorkerToken(provided: unknown, expected: string) {
  if (typeof provided !== 'string' || provided.length > 512) return false;
  const hash = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(provided), hash(expected));
}

export type HeartbeatRecord = {
  lastStartedAt: Date | null;
  lastCompletedAt: Date | null;
  lastFailedAt: Date | null;
};

export type HeartbeatStatus =
  | 'DISABLED'
  | 'CONFIGURATION_REQUIRED'
  | 'WAITING'
  | 'HEALTHY'
  | 'STOPPED'
  | 'FAILING';

export function heartbeatStatus(
  config: ReturnType<typeof paymentReviewConfig>,
  record: HeartbeatRecord | null,
  now: Date,
): HeartbeatStatus {
  if (!config.requested) return 'DISABLED';
  if (!config.enabled || !config.startedAt) return 'CONFIGURATION_REQUIRED';
  const started = config.startedAt.getTime();
  if (started > now.getTime()) return 'WAITING';
  const lastStarted = record?.lastStartedAt?.getTime() ?? -Infinity;
  const lastCompleted = record?.lastCompletedAt?.getTime() ?? -Infinity;
  const lastFailed = record?.lastFailedAt?.getTime() ?? -Infinity;
  if (Math.max(lastStarted, started) + config.silenceMs <= now.getTime())
    return 'STOPPED';
  if (lastFailed >= started && lastFailed >= lastCompleted) return 'FAILING';
  if (
    lastCompleted >= started &&
    lastCompleted + config.silenceMs > now.getTime()
  )
    return 'HEALTHY';
  return started + config.silenceMs > now.getTime() ? 'WAITING' : 'STOPPED';
}

export function reviewReason(raw: unknown, fallback: string) {
  switch (raw) {
    case 'APPROVED_WITHOUT_TICKET':
    case 'APPROVAL_WINDOW_UNCERTAIN':
    case 'GATEWAY_PENDING':
    case 'PAYMENT_NOT_LINKED':
    case 'GATEWAY_LOOKUP_FAILED':
    case 'GATEWAY_LOOKUP_UNAVAILABLE':
    case 'GATEWAY_DATA_MISMATCH':
    case 'EVIDENCE_PENDING':
    case 'GATEWAY_REVIEW_REQUIRED':
      return raw;
    default:
      return fallback;
  }
}
