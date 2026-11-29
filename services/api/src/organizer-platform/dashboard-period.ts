import { BadRequestException } from '@nestjs/common';
import {
  IsIn,
  IsString,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';

const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/u;
const DAY_MS = 86_400_000;
const MAX_INCLUSIVE_DAYS = 367;
export const DASHBOARD_TIME_ZONE = 'America/Sao_Paulo' as const;
export type DashboardGrouping = 'day' | 'month';

const ZONE_FORMAT = /^[A-Za-z][A-Za-z0-9_+\/-]*$/u;

function dashboardTimeZone(input: unknown) {
  const invalid = () =>
    new BadRequestException(
      'Fuso horário inválido. Use um nome IANA, como America/Sao_Paulo.',
    );
  if (input === undefined) return DASHBOARD_TIME_ZONE;
  if (
    typeof input !== 'string' ||
    input.length > 100 ||
    !ZONE_FORMAT.test(input)
  )
    throw invalid();
  try {
    return new Intl.DateTimeFormat('en', { timeZone: input }).resolvedOptions()
      .timeZone;
  } catch {
    throw invalid();
  }
}

export class DashboardPeriodQuery {
  @Matches(DATE_FORMAT, { message: 'start deve usar o formato AAAA-MM-DD.' })
  start!: string;

  @Matches(DATE_FORMAT, { message: 'end deve usar o formato AAAA-MM-DD.' })
  end!: string;

  @ValidateIf((_obj, value: unknown) => value !== undefined)
  @IsString({
    message: 'Informe um fuso horário IANA, como America/Sao_Paulo.',
  })
  @MaxLength(100, { message: 'Fuso horário inválido.' })
  timezone?: string;

  @ValidateIf((_obj, value: unknown) => value !== undefined)
  @IsIn(['day', 'month'], { message: 'groupBy deve ser day ou month.' })
  groupBy?: DashboardGrouping;
}

function calendarDay(value: string) {
  if (
    typeof value !== 'string' ||
    value.length !== 10 ||
    !DATE_FORMAT.test(value) ||
    value < '2000-01-01'
  )
    return NaN;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
    ? parsed.getTime() / DAY_MS
    : NaN;
}

export function validateDashboardPeriod(
  { start, end, timezone }: DashboardPeriodQuery,
  now = new Date(),
) {
  const timeZone = dashboardTimeZone(timezone);
  const todayFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = Object.fromEntries(
    todayFormatter.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const days = calendarDay(end) - calendarDay(start) + 1;
  if (
    !Number.isFinite(days) ||
    days < 1 ||
    days > MAX_INCLUSIVE_DAYS ||
    end > today
  )
    throw new BadRequestException(
      'Informe datas válidas, em ordem, sem datas futuras e com até 367 dias de intervalo.',
    );
  return { start, end, timeZone };
}

/** Keep the chosen civil timezone and its actual offset at this instant. */
export function dashboardInstantIso(instant: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      fractionalSecondDigits: 3,
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    })
      .formatToParts(instant)
      .map(({ type, value }) => [type, value]),
  );
  const suffix =
    parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.slice(3);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}${suffix}`;
}
