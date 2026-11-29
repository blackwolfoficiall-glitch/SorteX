import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { healthRuntime } from './health-runtime';

const revision = 'fb91e3bd9a515f3bd74821acb786ccc3c9dd9c07';

describe('public health runtime metadata', () => {
  it('keeps compatibility for a version while emitting only the canonical revision', () => {
    expect(healthRuntime({
      APP_VERSION: revision, NODE_ENV: 'production',
      PAYMENT_ENV: 'sandbox', FEATURE_REAL_PAYMENTS: 'false',
    })).toMatchObject({
      version: revision, revision, environment: 'production',
      paymentEnvironment: 'sandbox', featureRealPayments: false,
    });
    expect(healthRuntime({ APP_VERSION: '1.2.3' }))
      .toMatchObject({ version: '1.2.3', revision: null });
    expect(healthRuntime({ APP_VERSION: 'phase1-preview' }))
      .toMatchObject({ version: 'phase1-preview', revision: null });
    expect(healthRuntime({ APP_VERSION: 'fb91e3b' }))
      .toMatchObject({ version: '1.0.0', revision: null });
  });

  it('does not emit secrets, nonclassified env input, or pretend undefined is safe', () => {
    const secret = 'synthetic-test-secret-do-not-emit';
    const env = {
      APP_VERSION: secret, NODE_ENV: secret, PAYMENT_ENV: secret,
      FEATURE_REAL_PAYMENTS: secret, DATABASE_URL: secret, TZ: secret,
    };
    const health = healthRuntime(env);
    expect(health).toMatchObject({
      version: '1.0.0', revision: null, environment: 'development',
      paymentEnvironment: null, featureRealPayments: null,
    });
    expect(JSON.stringify(health)).not.toContain(secret);
    expect(healthRuntime({ PAYMENT_ENV: 'production', FEATURE_REAL_PAYMENTS: 'true' }))
      .toMatchObject({ paymentEnvironment: 'production', featureRealPayments: true });
    expect(healthRuntime({ PAYMENT_ENV: 'SANDBOX', FEATURE_REAL_PAYMENTS: 'FALSE' }))
      .toMatchObject({ paymentEnvironment: null, featureRealPayments: null });
  });

  it.each(['UTC', 'America/Sao_Paulo'])('reads the actual Node timezone in a new %s process', (zone) => {
    const source = resolve(__dirname, 'health-runtime.ts');
    const child = spawnSync(process.execPath, ['--experimental-strip-types',
      '-e', `const {healthRuntime} = require(${JSON.stringify(source)});
      process.stdout.write(JSON.stringify({ actual: healthRuntime({}).timeZone, offset: new Date('2026-11-29T15:00:00Z').getTimezoneOffset() }));`],
    { env: { TZ: zone }, encoding: 'utf8' });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      actual: zone, offset: zone === 'UTC' ? 0 : 180,
    });
  });
});
