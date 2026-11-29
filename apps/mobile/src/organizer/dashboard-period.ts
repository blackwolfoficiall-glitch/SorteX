import { ApiError } from "../api/client";
import { organizerDashboardSession, type DashboardClient, type DashboardSession } from "./dashboard";

export type DayRevenue = { date: string; revenue: number };
export type Period = { start: string; end: string };
export type PeriodGrouping = "day" | "month";
export type PeriodKey = "today" | "week" | "month" | "year" | "custom";
export const DEFAULT_DASHBOARD_PERIOD = "month" satisfies PeriodKey;
export type PeriodDashboard = {
  period: Period;
  groupBy?: PeriodGrouping;
  effectiveInterval?: { startAt: string; endAt: string };
  summary: { grossRevenue: number; soldTickets: number; participants: number; averageTicket: number; paidOrders: number };
  revenueHistory?: DayRevenue[];
};
const tz = "America/Sao_Paulo";
const DAY_MS = 86_400_000;
const localInstantFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
  hourCycle: "h23",
});
const dayFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
});
const isoDay = (n: number) => new Date(n).toISOString().slice(0, 10);
const stamp = (day: string) => Date.parse(day + "T00:00:00Z");

export const validDay = (day: unknown): day is string =>
  typeof day === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day) && Number.isFinite(stamp(day)) && isoDay(stamp(day)) === day;
export const validAmount = (amount: unknown): amount is number =>
  typeof amount === "number" && Number.isFinite(amount) && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER / 100;
const validCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function dayInSaoPaulo(now: string | Date) {
  const parts = Object.fromEntries(dayFormat.formatToParts(new Date(now)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function periodFor(key: Exclude<PeriodKey, "custom">, end: string): Period {
  const date = new Date(stamp(end));
  if (key === "year") {
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() - 11);
  } else date.setUTCDate(date.getUTCDate() - (key === "week" ? 6 : key === "month" ? 29 : 0));
  return { start: isoDay(date.getTime()), end };
}

export function parseCustomPeriod(from: string, to: string, today: string): Period | null {
  const convert = (input: string) => {
    const parts = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(input.trim());
    return parts ? `${parts[3]}-${parts[2]}-${parts[1]}` : "";
  };
  return validateRange(convert(from), convert(to), today);
}

function validateRange(start: unknown, end: unknown, today: string): Period | null {
  return validDay(start) && validDay(end) && start >= "2000-01-01" && start <= end && end <= today &&
    stamp(end) - stamp(start) <= 366 * DAY_MS ? { start, end } : null;
}

/** Follow the clock of the authenticated response, never the phone or a guessed rebucket. */
export function dashboardReferenceDay(generatedAt: unknown): string | null {
  if (typeof generatedAt !== "string") return null;
  const generated = Date.parse(generatedAt);
  if (!Number.isFinite(generated) || new Date(generated).toISOString() !== generatedAt) return null;
  return dayInSaoPaulo(generatedAt);
}

export function selectedDashboardRange(preset: PeriodKey, custom: Period | null, today: string): Period | null {
  return preset === "custom" ? validateRange(custom?.start, custom?.end, today) : periodFor(preset, today);
}

export function parseRevenueHistory(payload: unknown, period?: Period): DayRevenue[] {
  const invalid = () => new Error("A API não devolveu um histórico válido para o painel.");
  if (!Array.isArray(payload) || payload.length > 367) throw invalid();
  let after = "";
  return payload.map((value: unknown) => {
    const { date, revenue } = (value ?? {}) as Partial<DayRevenue>;
    if (!validDay(date) || date <= after || !validAmount(revenue) ||
        (period && (date < period.start || date > period.end))) throw invalid();
    after = date;
    return { date, revenue };
  });
}

function canonicalBucketDays(period: Period, groupBy: PeriodGrouping) {
  const start = stamp(period.start);
  const days = (stamp(period.end) - start) / DAY_MS + 1;
  if (!Number.isInteger(days) || days < 1 || days > 367) return [];
  if (groupBy === "day")
    return Array.from({ length: days }, (_, index) => isoDay(start + index * DAY_MS));
  const month = new Date(start);
  month.setUTCDate(1);
  const labels: string[] = [];
  for (let label = isoDay(month.getTime()); label <= period.end; label = isoDay(month.getTime())) {
    labels.push(label);
    month.setUTCMonth(month.getUTCMonth() + 1);
  }
  return labels;
}

function validLocalInstant(value: unknown, day: string): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/.test(value) ||
      value.slice(0, 10) !== day) return false;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return false;
  const date = new Date(instant);
  const p = Object.fromEntries(localInstantFormat.formatToParts(date).map(({ type, value }) => [type, value]));
  const normalizedHour = p.hour === "24" ? "00" : p.hour;
  const milliseconds = String(date.getUTCMilliseconds()).padStart(3, "0");
  return value.slice(0, 23) === `${p.year}-${p.month}-${p.day}T${normalizedHour}:${p.minute}:${p.second}.${milliseconds}`;
}

export function parsePeriodDashboard(payload: unknown, expected: Period, expectedGrouping: PeriodGrouping = "day"): PeriodDashboard {
  const data = (payload ?? {}) as Partial<Omit<PeriodDashboard, "period">> & {
    version?: number; period?: Partial<Period> & { timeZone?: string; groupBy?: PeriodGrouping; startAt?: string; endAt?: string };
  };
  const invalid = () => new Error("A API não devolveu indicadores válidos para o período.");
  const summary = data.summary;
  if ((data.version !== 1 && data.version !== 2) ||
      data.period?.start !== expected.start || data.period?.end !== expected.end ||
      data.period?.timeZone !== tz || !summary || !validAmount(summary.grossRevenue) ||
      !validAmount(summary.averageTicket) || !validCount(summary.soldTickets) ||
      !validCount(summary.participants) || !validCount(summary.paidOrders) ||
      summary.participants > summary.paidOrders ||
      (summary.paidOrders === 0 && (summary.grossRevenue !== 0 || summary.averageTicket !== 0 || summary.soldTickets !== 0)))
    throw invalid();

  let revenueHistory: DayRevenue[] | undefined;
  let effectiveInterval: PeriodDashboard["effectiveInterval"];
  if (data.version === 2) {
    const { groupBy, startAt, endAt } = data.period;
    if (groupBy !== expectedGrouping ||
        !validLocalInstant(startAt, expected.start) || !validLocalInstant(endAt, expected.end) ||
        Date.parse(startAt) > Date.parse(endAt)) throw invalid();
    revenueHistory = parseRevenueHistory(data.revenueHistory);
    const labels = canonicalBucketDays(expected, groupBy);
    if (labels.length !== revenueHistory.length ||
        labels.some((label, index) => revenueHistory![index]?.date !== label)) throw invalid();
    const sum = revenueHistory.reduce((total, row) => total + Math.round(row.revenue * 100), 0);
    if (!Number.isSafeInteger(sum) || sum !== Math.round(summary.grossRevenue * 100)) throw invalid();
    effectiveInterval = { startAt, endAt };
  } else {
    // Previous server speaks only daily São Paulo buckets. Only this
    // explicitly zoned version is accepted when it rejects the new query.
    revenueHistory = data.revenueHistory === undefined ? undefined : parseRevenueHistory(data.revenueHistory, expected);
  }

  return {
    period: expected,
    ...(data.version === 2 ? { groupBy: expectedGrouping, effectiveInterval } :
      expectedGrouping === "month" ? { groupBy: "month" as const } : {}),
    summary: {
      grossRevenue: summary.grossRevenue, averageTicket: summary.averageTicket,
      soldTickets: summary.soldTickets, participants: summary.participants, paidOrders: summary.paidOrders,
    }, ...(revenueHistory ? { revenueHistory } : {}),
  };
}

export async function loadDashboardPeriod(client: DashboardClient, session: DashboardSession, period: Period, groupBy: PeriodGrouping = "day") {
  const same = () => {
    const active = organizerDashboardSession(client);
    return active?.organizerId === session.organizerId && active.revision === session.revision;
  };
  if (!same()) return { kind: "stale" } as const;
  try {
    const base = `/dashboard/period?start=${encodeURIComponent(period.start)}&end=${encodeURIComponent(period.end)}`;
    let payload: unknown;
    try {
      payload = await client.request<unknown>(`${base}&timezone=${encodeURIComponent(tz)}&groupBy=${groupBy}`);
    } catch (error) {
      if (!same()) return { kind: "stale" } as const;
      if (!(error instanceof ApiError) || error.status !== 400 ||
          !/property (timezone|groupBy) should not exist/.test(error.message)) throw error;
      payload = await client.request<unknown>(base);
    }
    if (!same()) return { kind: "stale" } as const;
    if (typeof (payload as { period?: { timeZone?: unknown } } | null)?.period?.timeZone !== "string")
      return { kind: "unsupported" } as const;
    return { kind: "ok", data: parsePeriodDashboard(payload, period, groupBy) } as const;
  } catch (error) {
    if (!same()) return { kind: "stale" } as const;
    if (error instanceof ApiError && error.status === 404) return { kind: "unsupported" } as const;
    throw error;
  }
}

export type RevenueBucket = { first: string; last: string; revenue: number };

export function chartBucketsFor(history: DayRevenue[] | undefined, period: Period | null): RevenueBucket[] {
  if (!history || !period) return [];
  const start = stamp(period.start);
  const days = (stamp(period.end) - start) / DAY_MS + 1;
  if (!Number.isInteger(days) || days < 1 || days > 367) return [];
  const count = days > 45 ? 12 : days > 14 ? 10 : days;
  // The date labels invert the existing day → bucket mapping, exactly as the Web chart does.
  const buckets = Array.from({ length: count }, (_, index) => ({
    first: isoDay(start + Math.ceil(index * days / count) * DAY_MS),
    last: isoDay(start + (Math.ceil((index + 1) * days / count) - 1) * DAY_MS),
    cents: 0,
  }));
  for (const row of history) {
    if (row.date >= period.start && row.date <= period.end) {
      const day = (stamp(row.date) - start) / DAY_MS;
      const bucket = buckets[Math.floor(day * count / days)]!;
      const cents = Math.round(row.revenue * 100);
      if (!Number.isSafeInteger(bucket.cents + cents)) return [];
      bucket.cents += cents;
    }
  }
  return buckets.map(({ first, last, cents }) => ({ first, last, revenue: cents / 100 }));
}

function civilChartBuckets(history: DayRevenue[], period: Period, groupBy: PeriodGrouping): RevenueBucket[] {
  const dates = canonicalBucketDays(period, groupBy);
  const centsByDate = new Map<string, number>();
  for (const row of history) {
    const key = groupBy === "month" ? row.date.slice(0, 7) + "-01" : row.date;
    const next = (centsByDate.get(key) ?? 0) + Math.round(row.revenue * 100);
    if (!Number.isSafeInteger(next)) return [];
    centsByDate.set(key, next);
  }
  return dates.map((key, index) => {
    const next = dates[index + 1];
    return {
      first: key < period.start ? period.start : key,
      last: next ? isoDay(stamp(next) - DAY_MS) : period.end,
      revenue: (centsByDate.get(key) ?? 0) / 100,
    };
  });
}

export function chartFor(history: DayRevenue[], period: Period): number[] {
  return chartBucketsFor(history, period).map(({ revenue }) => revenue);
}


/** The chart never accepts the older UTC revenue series or guesses a missing count. */
export function dashboardSalesPresentation(period: Period | null, verified: PeriodDashboard | null, noCampaigns: boolean) {
  const actual = verified && period && verified.period.start === period.start && verified.period.end === period.end
    ? verified : null;
  const summary = actual?.summary ?? (period && noCampaigns
    ? { grossRevenue: 0, paidOrders: 0, participants: 0, soldTickets: 0, averageTicket: 0 } : null);
  const buckets = summary && summary.grossRevenue > 0 && actual?.revenueHistory
    ? civilChartBuckets(actual.revenueHistory, actual.period, actual.groupBy ?? "day") : [];
  return { summary, buckets, hasChart: buckets.some(({ revenue }) => revenue > 0) };
}
