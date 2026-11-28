import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';

const modalityKey = /^[a-z0-9](?:[a-z0-9_-]{0,47})$/u;
const singleLine = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;
export type CampaignModality = {
  key: string;
  label: string;
  authorizationRequired: boolean;
};

type CampaignAuthorization = {
  promotionModality?: string | null;
  authorizationNumber?: string | null;
  authorizationRequired?: boolean;
  publishedAt?: Date | null;
};

/** Server-managed policy; no legal assumptions or automatic classification. */
export function campaignModalityCatalog(
  raw = process.env.SORTEX_CAMPAIGN_MODALITIES,
): readonly CampaignModality[] {
  if (raw === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length > 40) throw new Error();
    const known = new Set<string>();
    return parsed.map((row: unknown) => {
      if (!row || typeof row !== 'object') throw new Error();
      const { key, label, authorizationRequired } =
        row as Partial<CampaignModality>;
      if (
        typeof key !== 'string' ||
        !modalityKey.test(key) ||
        known.has(key) ||
        typeof label !== 'string' ||
        label !== label.trim() ||
        label.length > 100 ||
        !singleLine.test(label) ||
        typeof authorizationRequired !== 'boolean' ||
        Object.keys(row).length !== 3
      )
        throw new Error();
      known.add(key);
      return { key, label, authorizationRequired };
    });
  } catch {
    // Don't log or echo raw configuration values.
    throw new ServiceUnavailableException(
      'A configuração de modalidades está indisponível.',
    );
  }
}

export function campaignModalityRequirement(
  key: string | null,
  catalog: readonly CampaignModality[],
) {
  if (key === null) return false;
  const modality = catalog.find((item) => item.key === key);
  if (!modality)
    throw new BadRequestException('Selecione uma modalidade disponível.');
  return modality.authorizationRequired;
}

export function authorizationForPublication(
  current: CampaignAuthorization,
): boolean {
  if (current.publishedAt) {
    // Existing publications retain the requirement that was effective when first published.
    const required = current.authorizationRequired === true;
    if (required && !current.authorizationNumber?.trim()) missingNumber();
    return required;
  }
  const catalog = campaignModalityCatalog();
  const key = current.promotionModality ?? null;
  if (!key && catalog.length)
    throw new BadRequestException('Selecione a modalidade para publicar.');
  const required = campaignModalityRequirement(key, catalog);
  if (required && !current.authorizationNumber?.trim()) missingNumber();
  return required;
}

function missingNumber(): never {
  throw new BadRequestException(
    'Informe o número de autorização para publicar',
  );
}
