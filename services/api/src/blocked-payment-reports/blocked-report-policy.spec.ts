import {
  csvField,
  readReportQuery,
  reviewAgeDays,
} from './blocked-report-policy';

describe('blocked payment review input policy', () => {
  it.each([
    '=cmd()',
    ' \t=cmd()',
    '+2',
    '-3',
    '@X',
    '\ri',
    '\tx',
    '\ni',
    '\ufeff=2',
  ])(
    'neutralizes formula input rather than trusting CSV quoting: %j',
    (value) => expect(csvField(value)).toBe('"' + "'" + value + '"'),
  );

  it('escapes delimiters and quotes without altering safe strings', () => {
    expect(csvField('Pedido: 1; status "ok"')).toBe(
      '"Pedido: 1; status ""ok"""',
    );
  });

  it('rejects ambiguous or malformed filters', () => {
    expect(() => readReportQuery({ from: '2026-02-30' })).toThrow();
    expect(() =>
      readReportQuery({ from: '2026-11-29', to: '2026-11-28' }),
    ).toThrow();
    expect(() => readReportQuery({ campaignId: ['id'] })).toThrow();
    expect(() => readReportQuery({ phase: 'other' })).toThrow();
    expect(() => readReportQuery({ page: '0' })).toThrow();
    expect(readReportQuery({ from: '2026-11-01', page: '2' })).toMatchObject({
      from: '2026-11-01',
      page: 2,
    });
  });

  it('keeps the optional age warning off if not configured', () => {
    expect(reviewAgeDays({})).toBeNull();
    expect(
      reviewAgeDays({ SORTEX_BLOCKED_PAYMENT_REVIEW_ALERT_DAYS: '0' }),
    ).toBeNull();
    expect(
      reviewAgeDays({ SORTEX_BLOCKED_PAYMENT_REVIEW_ALERT_DAYS: '5' }),
    ).toBe(5);
  });
});
