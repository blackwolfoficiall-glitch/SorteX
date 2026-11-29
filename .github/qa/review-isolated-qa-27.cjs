/* Offline review only: no hosted writer, API client, environment secret or provider credential. */
'use strict';
const { execFileSync } = require('node:child_process');
const { createHash, createPublicKey, verify } = require('node:crypto');
const path = require('node:path');

const pins = Object.freeze({
  repository: 'blackwolfoficiall-glitch/SorteX',
  branch: 'refs/heads/homologacao/web-ios-integrada',
  workflow: '.github/workflows/review-isolated-qa-27.yml',
  environment: 'sortex-web-ios-qa',
  project: 'lingering-mud-57461462',
  branchId: 'br-weathered-forest-bccwn49d',
  qaFunction: 'sortexqa',
  deployment: 13,
  baseline: '48eeb85830c2dddab048796d7859200e65cc73f9',
  candidate: 'fb91e3bd9a515f3bd74821acb786ccc3c9dd9c07',
  first21: 'd7dfe3b4f3d0d0951b1e4e38a72c33de6585c625f8553f498355488c85cf896b',
  all27: '72c564dc31d238f3b337bb51520b4f6aaa9f43d4f6dd06f3239804c70709a801',
  // No signer has been independently authorized. No hosted action can be unlocked here.
  receiptSignerFingerprint: null,
});
const root = 'services/api/prisma/migrations';
const hex40 = /^[a-f0-9]{40}$/;
const hex64 = /^[a-f0-9]{64}$/;
const utcTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const branchIdRe = /^br-[a-z0-9]+(?:-[a-z0-9]+)+$/;
const providerIdRe = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const lsnRe = /^[A-F0-9]{1,8}\/[A-F0-9]{1,8}$/;
const receiptTTL = 6 * 60 * 60 * 1_000;
const digest = value => createHash('sha256').update(value).digest('hex');
const fail = code => { throw new Error(code); };
const isString = value => typeof value === 'string';
const isHash = (value, re) => isString(value) && re.test(value);

function git(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' },
    });
  } catch {
    fail('QA_REVIEW_SOURCE_NOT_AVAILABLE');
  }
}

function gitObject(cwd, sha) {
  if (!isHash(sha, hex40) || git(cwd, ['rev-parse', '--verify', sha + '^{commit}']).toString().trim() !== sha) {
    fail('QA_REVIEW_WRONG_SOURCE');
  }
}

function validateManifest(rows) {
  if (!Array.isArray(rows) || rows.length !== 27 || rows.some((row, i) =>
    !Array.isArray(row) || row.length !== 2 || !isHash(row[0], /^[0-9]{14}_[a-z0-9_]+$/) ||
    !isHash(row[1], hex64) || (i > 0 && rows[i - 1][0] >= row[0])
  )) fail('QA_REVIEW_MIGRATION_COUNT_OR_ORDER');
  if (digest(JSON.stringify(rows.slice(0, 21))) !== pins.first21 || digest(JSON.stringify(rows)) !== pins.all27) {
    fail('QA_REVIEW_MIGRATION_HASH_DIVERGED');
  }
  return rows;
}

function readMigrationManifest(cwd) {
  gitObject(cwd, pins.candidate);
  const paths = git(cwd, ['ls-tree', '-r', '-z', '--name-only', pins.candidate, '--', root])
    .toString('utf8').split('\0').filter(Boolean);
  const lock = root + '/migration_lock.toml';
  if (paths.length !== 28 || !paths.includes(lock)) fail('QA_REVIEW_MIGRATION_COUNT');
  return validateManifest(paths.filter(file => file !== lock).map(file => {
    const name = file.slice(root.length + 1);
    const match = /^([0-9]{14}_[a-z0-9_]+)\/migration\.sql$/.exec(name);
    if (!file.startsWith(root + '/') || !match) fail('QA_REVIEW_UNEXPECTED_MIGRATION_FILE');
    const sql = git(cwd, ['cat-file', 'blob', pins.candidate + ':' + file]);
    if (!sql.length) fail('QA_REVIEW_EMPTY_MIGRATION');
    return [match[1], digest(sql)];
  }));
}

function assertGitHubPlanContext(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      env.GITHUB_REPOSITORY !== pins.repository || env.GITHUB_REF !== pins.branch ||
      env.GITHUB_RUN_ATTEMPT !== '1' || env.QA_REVIEW_MODE !== 'plan' || env.TZ !== 'UTC' ||
      env.GITHUB_WORKFLOW_REF !== pins.repository + '/' + pins.workflow + '@' + pins.branch ||
      !isHash(env.GITHUB_SHA, hex40) || env.RUNNER_DEBUG === '1') fail('QA_REVIEW_DISPATCH_REQUIRED');
}

function keysExactly(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
      JSON.stringify(Object.keys(obj).sort()) !== JSON.stringify([...keys].sort())) {
    fail('QA_REVIEW_RECEIPT_FIELDS_INVALID');
  }
}
function time(value) {
  if (!isHash(value, utcTime)) fail('QA_REVIEW_RECEIPT_TIME_INVALID');
  const n = Date.parse(value);
  if (!Number.isFinite(n) || new Date(n).toISOString() !== value) fail('QA_REVIEW_RECEIPT_TIME_INVALID');
  return n;
}

// Contract for verification in a separately reviewed future executor. A digest
// or workflow input alone never substitutes for an authorized signer and proof.
function verifySnapshotReceipt(bytes, signature, publicKey, fingerprint = pins.receiptSignerFingerprint, now = Date.now()) {
  if (!isHash(fingerprint, hex64)) fail('QA_REVIEW_SNAPSHOT_SIGNER_NOT_AUTHORIZED');
  if (!Buffer.isBuffer(bytes) || bytes.length > 8192 || !Buffer.isBuffer(signature) || signature.length !== 64) {
    fail('QA_REVIEW_RECEIPT_ENCODING_INVALID');
  }
  let key;
  try { key = createPublicKey(publicKey); } catch { fail('QA_REVIEW_RECEIPT_SIGNER_INVALID'); }
  if (key.asymmetricKeyType !== 'ed25519' ||
      digest(key.export({ type: 'spki', format: 'der' })) !== fingerprint ||
      !verify(null, bytes, key, signature)) fail('QA_REVIEW_RECEIPT_SIGNATURE_INVALID');
  let receipt;
  try { receipt = JSON.parse(bytes.toString('utf8')); } catch { fail('QA_REVIEW_RECEIPT_JSON_INVALID'); }
  keysExactly(receipt, ['version', 'project', 'sourceBranch', 'baselineSha', 'sourceDeployment', 'candidateSha',
    'baselineLedgerDigest', 'candidateLedgerDigest', 'snapshot', 'rehearsal', 'rollbackArtifactSha256']);
  const { snapshot, rehearsal } = receipt;
  keysExactly(snapshot, ['id', 'lsn', 'createdAt', 'ready', 'proofKind', 'proofSha256']);
  keysExactly(rehearsal, ['restoreBranch', 'restoredAt', 'verifiedAt', 'forwardLedgerDigest',
    'restoredLedgerDigest', 'sourceAggregateSha256', 'restoredAggregateSha256',
    'baselineHealthBehindFence', 'publicTrafficRemainsFencedOnBaselineRollback', 'effectiveRuntimeUtc']);
  if (receipt.version !== 1 || receipt.project !== pins.project || receipt.sourceBranch !== pins.branchId ||
      receipt.baselineSha !== pins.baseline || receipt.sourceDeployment !== pins.deployment ||
      receipt.candidateSha !== pins.candidate || receipt.baselineLedgerDigest !== pins.first21 ||
      receipt.candidateLedgerDigest !== pins.all27 || !isHash(receipt.rollbackArtifactSha256, hex64) ||
      !isHash(snapshot.id, providerIdRe) || snapshot.ready !== true || !isHash(snapshot.lsn, lsnRe) ||
      !['neon-provider-snapshot-receipt', 'encrypted-backup-artifact'].includes(snapshot.proofKind) ||
      !isHash(snapshot.proofSha256, hex64) ||
      !isHash(rehearsal.restoreBranch, branchIdRe) || rehearsal.restoreBranch === pins.branchId ||
      rehearsal.forwardLedgerDigest !== pins.all27 || rehearsal.restoredLedgerDigest !== pins.first21 ||
      !isHash(rehearsal.sourceAggregateSha256, hex64) || rehearsal.sourceAggregateSha256 !== rehearsal.restoredAggregateSha256 ||
      rehearsal.baselineHealthBehindFence !== true || rehearsal.publicTrafficRemainsFencedOnBaselineRollback !== true ||
      rehearsal.effectiveRuntimeUtc !== true) {
    fail('QA_REVIEW_RECEIPT_SCOPE_MISMATCH');
  }
  const captured = time(snapshot.createdAt), restored = time(rehearsal.restoredAt), verified = time(rehearsal.verifiedAt);
  if (!Number.isSafeInteger(now) || captured > restored || restored > verified || verified > now ||
      now - captured >= receiptTTL) fail('QA_REVIEW_RECEIPT_EXPIRED_OR_OUT_OF_ORDER');
  return { snapshot: snapshot.id, receiptSha256: digest(bytes) };
}

function plan(cwd) {
  const manifest = readMigrationManifest(cwd);
  return {
    scope: 'offline-review-only',
    repository: pins.repository,
    requiredRef: pins.branch,
    requiredEnvironment: pins.environment,
    candidateSha: pins.candidate,
    baselineSha: pins.baseline,
    baselineDeployment: pins.deployment,
    baselineMigrationCount: 21,
    targetMigrationCount: 27,
    baselineLedgerSha256: pins.first21,
    targetLedgerSha256: pins.all27,
    pendingMigrations: manifest.slice(21).map(([name, sha256]) => ({ name, sha256 })),
    snapshotReceipt: 'not-verified',
    hostedAction: 'blocked',
    hostingWrites: 0,
  };
}

function main(args = process.argv.slice(2), env = process.env) {
  const [mode, explicitRepo] = args;
  if (mode === '--github-plan' && args.length === 1) {
    assertGitHubPlanContext(env);
    const cwd = path.resolve(__dirname, '../..');
    const head = git(cwd, ['rev-parse', 'HEAD']).toString().trim();
    if (head !== env.GITHUB_SHA) fail('QA_REVIEW_WORKFLOW_REFS_DIVERGED');
    gitObject(cwd, pins.candidate);
    git(cwd, ['merge-base', '--is-ancestor', pins.candidate, head]);
    return plan(cwd);
  }
  if (mode === '--local-plan' && args.length === 2 && !env.GITHUB_ACTIONS) return plan(path.resolve(explicitRepo));
  fail('QA_REVIEW_NO_HOSTED_OPERATIONS');
}

if (require.main === module) {
  try { console.log(JSON.stringify(main(), null, 2)); }
  catch (error) {
    console.error(/^QA_REVIEW_[A-Z0-9_]+$/.test(error?.message) ? error.message : 'QA_REVIEW_REFUSED');
    process.exitCode = 1;
  }
}
module.exports = { pins, digest, validateManifest, assertGitHubPlanContext, verifySnapshotReceipt, main };
