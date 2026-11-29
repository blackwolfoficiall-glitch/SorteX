import { Injectable } from '@nestjs/common';
import { createDecipheriv, createHash } from 'node:crypto';
import { META_REQUEST_TIMEOUT_MS, readAdPauseConfig } from './ad-pause-policy';

type PauseFailure =
  | 'RECONNECT_META'
  | 'ACCOUNT_MISMATCH'
  | 'AD_NOT_PAUSABLE'
  | 'RETRY_NETWORK'
  | 'RETRY_PROVIDER'
  | 'RETRY_UNCONFIRMED'
  | 'RETRY_EXHAUSTED';

export class MetaPauseError extends Error {
  constructor(
    readonly reason: PauseFailure,
    readonly permanent = false,
  ) {
    super(reason);
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function metaAssetId(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{1,32}$/.test(value)
    ? value
    : undefined;
}

export function selectedMetaAccount(value: unknown) {
  const selected = object(value).selectedAdAccountId;
  return typeof selected === 'string'
    ? metaAssetId(selected.replace(/^act_/, ''))
    : undefined;
}

function ownToken(ciphertext: string, key: string) {
  try {
    const raw = Buffer.from(ciphertext, 'base64url');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      createHash('sha256').update(key).digest(),
      raw.subarray(0, 12),
    );
    decipher.setAuthTag(raw.subarray(12, 28));
    const token = Buffer.concat([
      decipher.update(raw.subarray(28)),
      decipher.final(),
    ]).toString('utf8');
    if (!token || /[\s\x00-\x1f]/.test(token)) throw new Error();
    return token;
  } catch {
    throw new MetaPauseError('RECONNECT_META', true);
  }
}

@Injectable()
export class MetaExactAdPause {
  async pause(
    adId: string,
    accountId: string,
    ciphertext: string,
    assertLease: () => Promise<void>,
  ) {
    const { enabled, version, encryptionKey } = readAdPauseConfig();
    if (!enabled || !version || !encryptionKey)
      throw new MetaPauseError('RETRY_PROVIDER');
    if (!metaAssetId(adId) || !metaAssetId(accountId))
      throw new MetaPauseError('ACCOUNT_MISMATCH', true);
    const token = ownToken(ciphertext, encryptionKey);
    const path = 'https://graph.facebook.com/' + version + '/' + adId;
    const state = async () => {
      const result = await this.request(
        path + '?fields=id,account_id,configured_status',
        token,
        'GET',
      );
      if (result.id !== adId || result.account_id !== accountId)
        throw new MetaPauseError('ACCOUNT_MISMATCH', true);
      return result.configured_status;
    };
    await assertLease();
    const before = await state();
    if (before === 'PAUSED') return;
    if (before === 'DELETED' || before === 'ARCHIVED')
      throw new MetaPauseError('AD_NOT_PAUSABLE', true);
    if (before !== 'ACTIVE') throw new MetaPauseError('RETRY_UNCONFIRMED');
    await assertLease();
    const response = await this.request(path, token, 'POST');
    if (response.success !== true)
      throw new MetaPauseError('RETRY_UNCONFIRMED');
    await assertLease();
    if ((await state()) !== 'PAUSED')
      throw new MetaPauseError('RETRY_UNCONFIRMED');
  }

  private async request(url: string, token: string, method: 'GET' | 'POST') {
    // No provider body, URL, secrets or error object escapes this adapter.
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        redirect: 'error',
        cache: 'no-store',
        headers: {
          Authorization: 'Bearer ' + token,
          ...(method === 'POST'
            ? { 'Content-Type': 'application/x-www-form-urlencoded' }
            : {}),
        },
        ...(method === 'POST'
          ? { body: new URLSearchParams({ adgroup_status: 'PAUSED' }) }
          : {}),
        signal: AbortSignal.timeout(META_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new MetaPauseError('RETRY_NETWORK');
    }
    const body = object(await response.json().catch(() => null));
    const error = object(body.error);
    if (
      response.status === 429 ||
      response.status >= 500 ||
      error.is_transient === true ||
      [1, 2, 4, 17, 32, 613, 80004].includes(Number(error.code))
    ) {
      throw new MetaPauseError('RETRY_PROVIDER');
    }
    if (!response.ok || Object.keys(error).length) {
      throw new MetaPauseError('RECONNECT_META', true);
    }
    return body;
  }
}
