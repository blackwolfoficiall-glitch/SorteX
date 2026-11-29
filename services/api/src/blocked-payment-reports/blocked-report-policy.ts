import { BadRequestException } from '@nestjs/common';

export const reviewStatuses = ['PENDING', 'IN_REVIEW', 'REVIEWED'] as const;
export const reviewPhases = [
  'PROVIDER_CLOSURE_REQUIRED',
  'CONFIRMED_REVIEW',
] as const;
type ReviewStatus = (typeof reviewStatuses)[number];
type ReviewPhase = (typeof reviewPhases)[number];

export function readReportQuery(query: Record<string, unknown>) {
  const only = (param: string) => {
    const item = query[param];
    if (item == undefined || item === '') return undefined;
    if (typeof item !== 'string' || item.length > 100)
      throw new BadRequestException('Filtro inválido.');
    return item;
  };
  const phase = only('phase') as ReviewPhase | undefined;
  const status = only('status') as ReviewStatus | undefined;
  if (phase && !reviewPhases.includes(phase))
    throw new BadRequestException('Classificação inválida.');
  if (status && !reviewStatuses.includes(status))
    throw new BadRequestException('Situação de análise inválida.');
  const page = only('page') || '1';
  if (!/^\d{1,5}$/.test(page) || Number(page) < 1)
    throw new BadRequestException('Página inválida.');

  function date(value: string | undefined) {
    if (!value) return undefined;
    // Validate calendar dates before passing parameters to PostgreSQL.
    const ms = Date.parse(value + 'T00:00:00.000Z');
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(ms) ||
      new Date(ms).toISOString().slice(0, 10) !== value ||
      value < '1900-01-01'
    )
      throw new BadRequestException('Data inválida.');
    return value;
  }
  const from = date(only('from'));
  const to = date(only('to'));
  if (from && to && from > to)
    throw new BadRequestException('Período invertido.');
  const campaignId = only('campaignId');
  if (campaignId && !/^[a-zA-Z0-9_-]{1,80}$/.test(campaignId))
    throw new BadRequestException('Campanha inválida.');
  return { phase, status, page: Number(page), from, to, campaignId };
}

export function reviewAgeDays(env: NodeJS.ProcessEnv = process.env) {
  const v = env.SORTEX_BLOCKED_PAYMENT_REVIEW_ALERT_DAYS || '';
  if (!/^\d{1,4}$/.test(v)) return null;
  const n = Number(v);
  return n >= 1 && n <= 3_650 ? n : null;
}

const br = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  dateStyle: 'short',
  timeStyle: 'short',
});
export function csvField(raw: string) {
  const dangerous =
    /^[\s\u0000-\u001f\u007f\ufeff]*[=+@-]/u.test(raw) ||
    /^[\t\r\n\u0000-\u001f]/u.test(raw);
  return '"' + (dangerous ? "'" : '') + raw.replaceAll('"', '""') + '"';
}

export function reportText(phase: string) {
  return phase === 'CONFIRMED_REVIEW'
    ? 'Já confirmado antes do bloqueio'
    : 'Em análise por bloqueio';
}

export function reportStatus(status: string) {
  return (
    {
      PENDING: 'Pendente',
      IN_REVIEW: 'Em análise',
      REVIEWED: 'Análise concluída',
    }[status] ?? status
  );
}

export function reportTime(date: Date | null) {
  return date ? br.format(date) : 'Sem data comprovada';
}
