/** A checkout may only count down an explicit provider expiry, never a local
 * reservation deadline or an estimate from a phone/browser wall clock. */
export type PixDeadline = {
  providerExpiresAt: number;
  serverObservedAt: number;
  observedAtMonotonic: number;
};

const explicitIsoInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function instant(value: unknown) {
  return typeof value === "string" && explicitIsoInstant.test(value)
    ? Date.parse(value)
    : NaN;
}

export function observePixDeadline(
  snapshot: { pixExpiresAt?: unknown; serverNow?: unknown },
  observedAtMonotonic: number,
  reservationExpiresAt?: string,
): PixDeadline | null {
  const providerExpiresAt = instant(snapshot.pixExpiresAt);
  const serverObservedAt = instant(snapshot.serverNow);
  if (
    !Number.isFinite(providerExpiresAt) ||
    !Number.isFinite(serverObservedAt) ||
    !Number.isFinite(observedAtMonotonic) ||
    observedAtMonotonic < 0 ||
    (reservationExpiresAt !== undefined &&
      !(providerExpiresAt <= instant(reservationExpiresAt)))
  ) return null;
  return { providerExpiresAt, serverObservedAt, observedAtMonotonic };
}

export function pixRemainingMillis(
  deadline: PixDeadline | null,
  monotonicNow: number,
): number | null {
  if (!deadline || !Number.isFinite(monotonicNow) ||
      monotonicNow < deadline.observedAtMonotonic) return null;
  return Math.max(
    0,
    deadline.providerExpiresAt -
      deadline.serverObservedAt -
      (monotonicNow - deadline.observedAtMonotonic),
  );
}

export function formatPixCountdown(millis: number) {
  const seconds = Math.ceil(Math.max(0, millis) / 1000);
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export function pendingPixStatus(status: string) {
  return status === "CREATED" || status === "PENDING" || status === "PROCESSING";
}

export function purchaseCancellationAvailable(
  order: { status: string; paymentAttempted?: boolean },
) {
  return order.paymentAttempted === false &&
    (order.status === "RESERVED" || order.status === "AWAITING_PAYMENT");
}
