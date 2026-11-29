type RuntimeEnv = Readonly<Partial<Pick<
  NodeJS.ProcessEnv,
  'APP_VERSION' | 'NODE_ENV' | 'PAYMENT_ENV' | 'FEATURE_REAL_PAYMENTS'
>>>;

const knownTimeZones = new Set(Intl.supportedValuesOf('timeZone'));
const gitSha = /^[0-9a-f]{40}$/;
const shortSemver = /^(?:0|[1-9][0-9]{0,3})(?:\.(?:0|[1-9][0-9]{0,3})){2}$/;
const legacyVersions = new Set(['phase1-preview', 'neon-homologacao']);

export function healthRuntime(env: RuntimeEnv = process.env) {
  const configuredVersion = env.APP_VERSION ?? '';
  const revision = gitSha.test(configuredVersion) ? configuredVersion : null;
  const version = revision ??
    (shortSemver.test(configuredVersion) || legacyVersions.has(configuredVersion)
      ? configuredVersion
      : '1.0.0');

  // Measure Node's effective calendar, never echo the TZ environment input.
  const zone = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone;
  const timeZone = zone === 'UTC' || knownTimeZones.has(zone) ? zone : null;
  const environment = env.NODE_ENV === 'production' || env.NODE_ENV === 'test'
    ? env.NODE_ENV
    : 'development';
  const paymentEnvironment = env.PAYMENT_ENV === 'sandbox' ||
    env.PAYMENT_ENV === 'test' || env.PAYMENT_ENV === 'production'
    ? env.PAYMENT_ENV
    : null;
  // Absent or invalid is unverified, not proof that QA disabled real payment.
  const featureRealPayments = env.FEATURE_REAL_PAYMENTS === 'true' ? true
    : env.FEATURE_REAL_PAYMENTS === 'false' ? false
    : null;

  return { version, revision, environment, timeZone, paymentEnvironment, featureRealPayments };
}
