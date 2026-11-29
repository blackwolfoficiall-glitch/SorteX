export const PIX_DURATION = 'PT30M';
export const MIN_PAYMENT_RESERVATION_SECONDS = 31 * 60;

function configured(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
) {
  const n = Number(value);
  return value?.trim() && Number.isSafeInteger(n) && n >= min && n <= max
    ? n
    : fallback;
}

export function pixApprovalTiming(env = process.env) {
  const qa =
    ['staging', 'test'].includes(env.APP_ENV ?? '') ||
    (env.APP_ENV === undefined && env.NODE_ENV === 'test');
  return {
    skewMs:
      1000 *
      configured(
        qa ? env.SORTEX_PIX_APPROVAL_CLOCK_SKEW_SECONDS : undefined,
        5,
        1,
        30,
      ),
    reviewWindowMs:
      1000 *
      configured(
        qa ? env.SORTEX_PIX_APPROVAL_REVIEW_WINDOW_SECONDS : undefined,
        120,
        30,
        600,
      ),
  };
}

export function absoluteProviderDate(raw: unknown) {
  if (
    typeof raw !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      raw,
    )
  )
    return undefined;
  const stamp = new Date(raw);
  return Number.isFinite(stamp.getTime()) ? stamp : undefined;
}

export type ApprovalDecision =
  'ON_TIME' | 'LATE' | 'DEADLINE_AMBIGUOUS' | 'EVIDENCE_PENDING';
export function decideApproval(
  input: {
    deadline: Date;
    verifiedAt: Date;
    firstConfirmedAt?: Date;
    approvedAt?: Date;
    invalidTimestamp?: boolean;
    earliestPossibleAt?: Date;
  },
  timing = pixApprovalTiming(),
): ApprovalDecision {
  const deadline = input.deadline.getTime();
  const verified = input.verifiedAt.getTime();
  const observed = Math.min(
    verified,
    input.firstConfirmedAt?.getTime() ?? verified,
  );
  const exact = input.approvedAt?.getTime();
  const earliest = input.earliestPossibleAt?.getTime();
  const uncertain =
    Math.abs(observed - deadline) <= timing.reviewWindowMs
      ? 'DEADLINE_AMBIGUOUS'
      : 'EVIDENCE_PENDING';
  if (
    input.invalidTimestamp ||
    !Number.isFinite(deadline) ||
    !Number.isFinite(observed)
  )
    return uncertain;
  if (exact !== undefined) {
    if (
      !Number.isFinite(exact) ||
      exact > observed + timing.skewMs ||
      (earliest !== undefined && exact < earliest - timing.skewMs)
    )
      return uncertain;
    return exact <= deadline ? 'ON_TIME' : 'LATE';
  }
  return observed + timing.skewMs <= deadline ? 'ON_TIME' : uncertain;
}
