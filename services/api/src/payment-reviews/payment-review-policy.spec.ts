import {
  hasWorkerToken,
  heartbeatStatus,
  paymentReviewConfig,
  reviewReason,
} from './payment-review-policy';

const start = new Date('2026-11-29T11:00:00Z');
const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);
const enabled: NodeJS.ProcessEnv = {
  SORTEX_PAYMENT_EXPIRY_WORKER_ENABLED: 'true',
  SORTEX_PAYMENT_EXPIRY_WORKER_TOKEN: 'synthetic-worker-token-for-tests-only',
  SORTEX_PAYMENT_EXPIRY_MONITORING_START_AT: start.toISOString(),
  APP_ENV: 'staging',
  PAYMENT_ENV: 'sandbox',
  FEATURE_REAL_PAYMENTS: 'false',
};

describe('payment review heartbeat policy', () => {
  it('stays disabled by default, even in an isolated runtime', () => {
    const { SORTEX_PAYMENT_EXPIRY_WORKER_ENABLED: _, ...env } = enabled;
    const config = paymentReviewConfig(env);
    expect(config.enabled).toBe(false);
    expect(heartbeatStatus(config, null, at(1000))).toBe('DISABLED');
  });

  it.each([
    ['APP_ENV', 'production'],
    ['PAYMENT_ENV', 'production'],
    ['FEATURE_REAL_PAYMENTS', 'true'],
    ['SORTEX_PAYMENT_EXPIRY_WORKER_TOKEN', 'short'],
    ['SORTEX_PAYMENT_EXPIRY_MONITORING_START_AT', '2026-11-29'],
  ])('rejects unsafe activation: %s', (name, value) => {
    const config = paymentReviewConfig({ ...enabled, [name]: value });
    expect(config.enabled).toBe(false);
    expect(heartbeatStatus(config, null, at(1000))).toBe(
      'CONFIGURATION_REQUIRED',
    );
  });

  it('distinguishes startup grace, first heartbeat missing, and an old heartbeat', () => {
    const config = paymentReviewConfig(enabled);
    expect(heartbeatStatus(config, null, at(179))).toBe('WAITING');
    expect(heartbeatStatus(config, null, at(180))).toBe('STOPPED');
    const lastRun = {
      lastStartedAt: at(60),
      lastCompletedAt: at(61),
      lastFailedAt: null,
    };
    expect(heartbeatStatus(config, lastRun, at(239))).toBe('HEALTHY');
    expect(heartbeatStatus(config, lastRun, at(240))).toBe('STOPPED');
  });

  it('reports batch failures, then recovers after a completed tick', () => {
    const config = paymentReviewConfig(enabled);
    expect(
      heartbeatStatus(
        config,
        {
          lastStartedAt: at(60),
          lastCompletedAt: at(10),
          lastFailedAt: at(62),
        },
        at(90),
      ),
    ).toBe('FAILING');
    expect(
      heartbeatStatus(
        config,
        {
          lastStartedAt: at(120),
          lastCompletedAt: at(123),
          lastFailedAt: at(62),
        },
        at(130),
      ),
    ).toBe('HEALTHY');
  });

  it('checks the entire token and does not accept arrays, partial values, or no token', () => {
    const token = enabled.SORTEX_PAYMENT_EXPIRY_WORKER_TOKEN!;
    expect(hasWorkerToken(token, token)).toBe(true);
    expect(hasWorkerToken(token.slice(1), token)).toBe(false);
    expect(hasWorkerToken([token], token)).toBe(false);
    expect(hasWorkerToken(undefined, token)).toBe(false);
  });

  it('does not return arbitrary gateway errors as operator-facing data', () => {
    expect(reviewReason('GATEWAY_LOOKUP_FAILED', 'fallback')).toBe(
      'GATEWAY_LOOKUP_FAILED',
    );
    expect(
      reviewReason('possible provider credential or PII', 'fallback'),
    ).toBe('fallback');
  });
});
