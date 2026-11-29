'use strict';
const { readFileSync } = require('node:fs');
const { generateKeyPairSync, sign } = require('node:crypto');
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const {
  pins, digest, validateManifest, assertGitHubPlanContext, verifySnapshotReceipt, main,
} = require('./review-isolated-qa-27.cjs');
const now = Date.parse('2026-11-29T18:00:00.000Z');
const repeated = c => c.repeat(64);
const sha = '3'.repeat(40);
const validContext = {
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REPOSITORY: pins.repository,
  GITHUB_REF: pins.branch,
  GITHUB_RUN_ATTEMPT: '1',
  QA_REVIEW_MODE: 'plan',
  GITHUB_SHA: sha,
  GITHUB_WORKFLOW_REF: pins.repository + '/' + pins.workflow + '@' + pins.branch,
  TZ: 'UTC',
};

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
const pubDigest = digest(publicKey.export({ type: 'spki', format: 'der' }));
const receipt = () => ({
  version: 1,
  project: pins.project,
  sourceBranch: pins.branchId,
  baselineSha: pins.baseline,
  sourceDeployment: 13,
  candidateSha: pins.candidate,
  baselineLedgerDigest: pins.first21,
  candidateLedgerDigest: pins.all27,
  snapshot: {
    id: 'snap-synthetic-qa', lsn: '0/ABCD', createdAt: '2026-11-29T17:00:00.000Z', ready: true,
    proofKind: 'neon-provider-snapshot-receipt', proofSha256: repeated('c'),
  },
  rehearsal: {
    restoreBranch: 'br-synthetic-restore-proof',
    restoredAt: '2026-11-29T17:20:00.000Z',
    verifiedAt: '2026-11-29T17:40:00.000Z',
    forwardLedgerDigest: pins.all27,
    restoredLedgerDigest: pins.first21,
    sourceAggregateSha256: repeated('d'),
    restoredAggregateSha256: repeated('d'),
    baselineHealthBehindFence: true,
    publicTrafficRemainsFencedOnBaselineRollback: true,
    effectiveRuntimeUtc: true,
  },
  rollbackArtifactSha256: repeated('b'),
});
function signedReceipt(value) {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  return [bytes, sign(null, bytes, privateKey), pubPem];
}
function verifiedForTest(value, when = now) {
  return verifySnapshotReceipt(...signedReceipt(value), pubDigest, when);
}

test('only the original manual dispatch on the allowed official ref can plan', () => {
  assert.doesNotThrow(() => assertGitHubPlanContext(validContext));
  for (const change of [
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REPOSITORY: 'another/preview' },
    { GITHUB_REF: 'refs/heads/review/qa-executor-fb91e3b' },
    { GITHUB_REF: 'refs/heads/main' },
    { GITHUB_RUN_ATTEMPT: '2' },
    { QA_REVIEW_MODE: 'apply' },
    { TZ: 'America/Sao_Paulo' },
    { GITHUB_WORKFLOW_REF: 'forged' },
    { RUNNER_DEBUG: '1' },
  ]) assert.throws(() => assertGitHubPlanContext({ ...validContext, ...change }), /DISPATCH_REQUIRED/);
});

test('no apply, revert, snapshot, restore, or alternate hosted CLI modes exist', () => {
  for (const option of ['--apply', '--revert', '--rollback', '--snapshot', '--restore', '--deploy']) {
    assert.throws(() => main([option], validContext), /NO_HOSTED_OPERATIONS/);
  }
  assert.throws(() => main(['--local-plan', '.'], validContext), /NO_HOSTED_OPERATIONS/);
});

test('manifest rejects truncated, duplicated, hostile-name and changed 27-entry manifests', () => {
  const fake = Array.from({ length: 27 }, (_, i) => ['20261129' + String(i).padStart(6, '0') + '_mock', repeated('a')]);
  assert.throws(() => validateManifest(fake.slice(0, 26)), /MIGRATION_COUNT_OR_ORDER/);
  assert.throws(() => validateManifest([fake[0], ...fake.slice(0, 26)]), /MIGRATION_COUNT_OR_ORDER/);
  assert.throws(() => validateManifest([['../../production', repeated('a')], ...fake.slice(1)]), /MIGRATION_COUNT_OR_ORDER/);
  assert.throws(() => validateManifest(fake), /MIGRATION_HASH_DIVERGED/);
});

test('a missing or untrusted signer cannot unlock a receipt even when self-signed', () => {
  const args = signedReceipt(receipt());
  assert.throws(() => verifySnapshotReceipt(...args), /SIGNER_NOT_AUTHORIZED/);
  assert.throws(() => verifySnapshotReceipt(...args, repeated('9'), now), /SIGNATURE_INVALID/);
  assert.throws(() => verifySnapshotReceipt(Buffer.from('{}'), args[1], args[2], pubDigest, now), /SIGNATURE_INVALID/);
});

test('signature and rehearsal scope must bind the old deployment and the exact release', () => {
  const v = receipt();
  const result = verifiedForTest(v);
  assert.equal(result.snapshot, v.snapshot.id);
  assert.equal(result.receiptSha256, digest(Buffer.from(JSON.stringify(v))));
  for (const override of [
    { sourceDeployment: 14 },
    { candidateSha: '7'.repeat(40) },
    { baselineLedgerDigest: repeated('f') },
    { candidateLedgerDigest: repeated('f') },
    { snapshot: { ...v.snapshot, ready: false } },
    { rehearsal: { ...v.rehearsal, restoreBranch: pins.branchId } },
    { snapshot: { ...v.snapshot, proofKind: 'unverified-text' } },
    { snapshot: { ...v.snapshot, proofSha256: 'unsigned-blob' } },
    { rehearsal: { ...v.rehearsal, baselineHealthBehindFence: false } },
    { rehearsal: { ...v.rehearsal, publicTrafficRemainsFencedOnBaselineRollback: false } },
    { rehearsal: { ...v.rehearsal, restoredAggregateSha256: repeated('e') } },
    { rehearsal: { ...v.rehearsal, effectiveRuntimeUtc: false } },
    { rehearsal: { ...v.rehearsal, restoredLedgerDigest: repeated('a') } },
    { rollbackArtifactSha256: 'not-a-checksum' },
  ]) assert.throws(() => verifiedForTest({ ...v, ...override }), /SCOPE_MISMATCH/);
});

test('expired, future or out-of-order snapshot and rehearsal evidence is rejected', () => {
  const v = receipt();
  assert.throws(() => verifiedForTest(v, Date.parse('2026-11-29T23:00:00.000Z')), /EXPIRED_OR_OUT_OF_ORDER/);
  assert.throws(() => verifiedForTest(v, Date.parse('2026-11-29T17:35:00.000Z')), /EXPIRED_OR_OUT_OF_ORDER/);
  assert.throws(() => verifiedForTest({
    ...v, snapshot: { ...v.snapshot, createdAt: '2026-11-29T16:00:00-03:00' },
  }), /TIME_INVALID/);
});

test('workflow declares only workflow_dispatch, protected environment, read-only permissions and no credentials', () => {
  const workflow = readFileSync(path.resolve(__dirname, '../workflows/review-isolated-qa-27.yml'), 'utf8');
  const on = workflow.split(/\non:\n/)[1].split(/\n(?=[^\s])/)[0];
  assert.deepEqual(on.split('\n').filter(line => /^  [a-z_]+:/.test(line)).map(line => line.trim()), ['workflow_dispatch:']);
  assert.match(workflow, /environment: sortex-web-ios-qa/);
  assert.match(workflow, /\npermissions:\n  contents: read\n/);
  assert.match(workflow, /persist-credentials: false/);
  assert.doesNotMatch(workflow, /secrets\.|:\s*write\b|curl\s|migrate\s|pg_dump|pg_restore|gh workflow|uses:.*deploy/);
});
