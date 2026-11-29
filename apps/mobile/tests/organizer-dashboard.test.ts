import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ApiError, SortexClient, type AuthState } from "../src/api/client";
import {
  loadOrganizerDashboard,
  organizerDashboardSession,
  parseOrganizerDashboard,
} from "../src/organizer/dashboard";

import { organizerRevenueGeometry } from "../src/organizer/premium-chart";

const organizer = {
  id: "synthetic-organizer",
  role: "ORGANIZER" as const,
  name: "Organizer",
  email: "organizer@example.test",
};
const generatedAt = "2026-11-26T19:03:04.000Z";
const campaigns = [
  {
    id: "public-1",
    title: "Publicada",
    status: "PUBLISHED",
    publicationBlocked: false,
    totalNumbers: 10,
    soldNumbers: 1,
  },
  {
    id: "sold-out-2",
    title: "Esgotada",
    status: "SOLD_OUT",
    publicationBlocked: false,
    totalNumbers: 10,
    soldNumbers: 10,
  },
  {
    id: "blocked-3",
    title: "Bloqueada",
    status: "PUBLISHED",
    publicationBlocked: true,
    totalNumbers: 10,
    soldNumbers: 0,
  },
];
const summary = {
  grossRevenue: 17.42,
  activeCampaigns: 2,
  participants: 1,
  soldTickets: 11,
};
const data = { generatedAt, summary, campaigns };

test("dashboard uses only known persisted fields and keeps sold out active but blocked inactive", () => {
  assert.deepEqual(
    parseOrganizerDashboard({
      ...data,
      summary: { ...summary, accountBalance: 444 },
      campaigns: campaigns.map((c) => ({
        ...c,
        grossRevenue: 999,
        memo: "not surfaced",
      })),
    }),
    data,
  );
  assert.deepEqual(
    parseOrganizerDashboard({
      generatedAt,
      campaigns: [],
      summary: {
        grossRevenue: 0,
        activeCampaigns: 0,
        participants: 0,
        soldTickets: 0,
      },
    }).campaigns,
    [],
  );
});

test("malformed, contradictory and missing fields never become valid zeroes", () => {
  for (const invalid of [
    null,
    {},
    { ...data, generatedAt: "wrong" },
    { ...data, summary: { ...summary, grossRevenue: "17.42" } },
    { ...data, summary: { ...summary, participants: NaN } },
    { ...data, summary: { ...summary, activeCampaigns: 3 } },
    { ...data, campaigns: [...campaigns, campaigns[0]] },
    { ...data, campaigns: campaigns.map(({ publicationBlocked, ...c }) => c) },
    { ...data, summary: { ...summary, activeCampaigns: 0 }, campaigns: [] },
  ])
    assert.throws(
      () => parseOrganizerDashboard(invalid),
      /indicadores válidos/,
    );
});

test("buyer and expired sessions do not request organizer metrics; server errors remain errors", async () => {
  const auth: AuthState = { status: "signedIn", user: organizer };
  let called = 0;
  const fixture = {
    snapshot: () => auth,
    activeSessionRevision: () => 1,
    request: async <T>(path: string): Promise<T> => {
      assert.equal(path, "/dashboard");
      ++called;
      throw new ApiError("Service unavailable", 503);
    },
  };
  const expected = organizerDashboardSession(fixture)!;
  await assert.rejects(
    loadOrganizerDashboard(fixture, expected),
    /Service unavailable/,
  );
  auth.user = { ...organizer, role: "BUYER" };
  assert.equal(organizerDashboardSession(fixture), null);
  assert.equal(await loadOrganizerDashboard(fixture, expected), null);
  auth.status = "signedOut";
  assert.equal(await loadOrganizerDashboard(fixture, expected), null);
  assert.equal(called, 1);
});

test("old organizer response is discarded after logout even after signing in as that organizer again", async () => {
  let complete: ((response: Response) => void) | undefined;
  const client = new SortexClient(
    "https://isolation.example.test",
    {
      read: async () => null,
      write: async () => {},
      clear: async () => {},
    },
    async (input) => {
      switch (new URL(String(input)).pathname) {
        case "/auth/login":
          return Response.json({
            user: organizer,
            accessToken: "access",
            refreshToken: "refresh",
          });
        case "/auth/me":
          return Response.json(organizer);
        case "/auth/logout":
          return Response.json({});
        case "/dashboard":
          return new Promise((resolve) => {
            complete = resolve;
          });
        default:
          throw new Error("Unexpected fixture request");
      }
    },
  );
  await client.login(organizer.email, "synthetic");
  const first = organizerDashboardSession(client)!;
  const run = loadOrganizerDashboard(client, first);
  assert.ok(complete);
  await client.logout();
  await client.login(organizer.email, "synthetic");
  assert.notEqual(organizerDashboardSession(client)?.revision, first.revision);
  complete(Response.json(data));
  assert.equal(await run, null);
});

import {
  DEFAULT_DASHBOARD_PERIOD,
  chartBucketsFor,
  dashboardReferenceDay,
  selectedDashboardRange,
  chartFor,
  dayInSaoPaulo,
  dashboardSalesPresentation,
  loadDashboardPeriod,
  parseCustomPeriod,
  parsePeriodDashboard,
  periodFor,
} from "../src/organizer/dashboard-period";
import {
  calendarDayAllowed, calendarMonth, dashboardCalendarCells, dashboardCalendarLimits,
  moveCalendarMonth,
} from "../src/organizer/dashboard-calendar";
import { organizerCampaignShareUrl } from "../src/organizer/campaign-share";
import { QA_API } from "../src/api/config";
import { organizerGroups } from "../src/organizer/premium-navigation";

test("premium dashboard periods follow Brasília civil dates across UTC midnight and leap days", () => {
  assert.equal(dayInSaoPaulo("2026-11-27T01:00:00.000Z"), "2026-11-26");
  assert.deepEqual(periodFor("week", "2024-03-01"), { start: "2024-02-24", end: "2024-03-01" });
  assert.deepEqual(periodFor("year", "2026-11-26"), { start: "2025-12-01", end: "2026-11-26" });
  assert.deepEqual(parseCustomPeriod("29/02/2024", "04/03/2024", "2026-11-26"), {
    start: "2024-02-29", end: "2024-03-04",
  });
  for (const [from, to] of [["29/02/2026","05/03/2026"],["03/04/2026","02/04/2026"],
    ["03/04/2026","29/11/2026"],["04/04/2024","08/04/2025"],["01/12/1999","01/01/2000"]]) {
    assert.equal(parseCustomPeriod(from!, to!, "2026-11-26"), null);
  }
});

const period = { start: "2026-11-20", end: "2026-11-26" };
const v1 = {
  version: 1, period: { ...period, timeZone: "America/Sao_Paulo" },
  summary: { grossRevenue: 17.42, soldTickets: 10, participants: 2, averageTicket: 8.71, paidOrders: 2 },
  revenueHistory: [{ date: "2026-11-20", revenue: 8.71 }, { date: "2026-11-24", revenue: 8.71 }],
};

test("premium period dashboard rejects invalid or mismatched server data without silently zeroing it", () => {
  assert.deepEqual(chartFor(parsePeriodDashboard(v1, period).revenueHistory!, period), [8.71,0,0,0,8.71,0,0]);
  for (const result of [
    { ...v1, period: { ...period, timeZone: "UTC" } },
    { ...v1, period: { ...v1.period, start: "2026-11-19" } },
    { ...v1, summary: { ...v1.summary, participants: 3 } },
    { ...v1, summary: { ...v1.summary, grossRevenue: Infinity } },
    { ...v1, revenueHistory: [...v1.revenueHistory].reverse() },
    { ...v1, revenueHistory: [{ date: "2026-11-27", revenue: 12 }] },
  ]) assert.throws(() => parsePeriodDashboard(result, period));
  assert.deepEqual(parseOrganizerDashboard({ ...data, revenueHistory: v1.revenueHistory, summary: { ...summary, averageTicket: 3.56 } }), {
    ...data, summary: { ...summary, averageTicket: 3.56 }, revenueHistory: v1.revenueHistory,
  });
});

test("404 marks the requested period unsupported and session switches drop stale period data", async () => {
  let revision = 1;
  let failureStatus = 404;
  let replaceSessionOnRequest = false;
  const mock = {
    snapshot: () => ({ status: "signedIn", user: organizer }) as AuthState,
    activeSessionRevision: () => revision,
    request: async (path: string): Promise<never> => {
      assert.equal(path, "/dashboard/period?start=2026-11-20&end=2026-11-26&timezone=America%2FSao_Paulo&groupBy=day");
      if (replaceSessionOnRequest) revision++;
      throw new ApiError("Request failed", failureStatus);
    },
  };
  const session = { organizerId: organizer.id, revision };
  assert.deepEqual(await loadDashboardPeriod(mock, session, period), { kind: "unsupported" });
  failureStatus = 403;
  await assert.rejects(loadDashboardPeriod(mock, session, period), /Request failed/);
  replaceSessionOnRequest = true;
  assert.deepEqual(await loadDashboardPeriod(mock, session, period), { kind: "stale" });
});

test("share never exposes a draft, private test API, mismatched campaign, arbitrary host or unsafe slug", () => {
  const request = { id: "c1", slug: "boa-campanha" };
  const publicDetail = { ...request, status: "PUBLISHED" };
  assert.equal(organizerCampaignShareUrl(QA_API, request, publicDetail),
    "https://sortex-qa-privada.workspace-de-1136.chatgpt.site/campanha/boa-campanha");
  for (const candidate of [
    { ...publicDetail, id: "c2" }, { ...publicDetail, slug: "outro" },
    { ...publicDetail, status: "DRAFT" }, { ...publicDetail, publicationBlocked: true },
  ]) assert.equal(organizerCampaignShareUrl(QA_API, request, candidate), null);
  assert.equal(organizerCampaignShareUrl("https://other.example.test", request, publicDetail), null);
  assert.equal(organizerCampaignShareUrl(QA_API, { ...request, slug: ".." }, { ...publicDetail, slug: ".." }), null);
});

test("Mais catalog retains all requested modules and distinguish real native routes from unavailability", () => {
  assert.deepEqual(organizerGroups.map((group) => group.entries.length), [6, 6, 4]);
  for (const { entries } of organizerGroups) for (const item of entries) {
    assert.ok("route" in item ? !("unavailable" in item) : !!item.unavailable);
  }
});

test("the mobile uses São Paulo boundaries instead of rebucketing Web's legacy UTC totals", async () => {
  const web = await import("../../web/lib/api/dashboard-period");
  const generatedAt = "2026-11-27T01:30:00.000Z";
  const br = dashboardReferenceDay(generatedAt)!;
  assert.equal(br, "2026-11-26");
  assert.equal(web.todayInSaoPaulo(new Date(generatedAt)), br);
  assert.deepEqual(periodFor("today", br), { start: br, end: br });
  assert.deepEqual(web.legacyUtcRange(generatedAt, "today", null), { start: "2026-11-27", end: "2026-11-27" });
  assert.equal(DEFAULT_DASHBOARD_PERIOD, web.DEFAULT_DASHBOARD_PERIOD);
  assert.equal(dashboardSalesPresentation(periodFor("today", br), null, false).summary, null);
});

test("period presentation separates confirmed zero, missing history and positive sales", () => {
  const zero = { grossRevenue: 0, participants: 0, soldTickets: 0, averageTicket: 0, paidOrders: 0 };
  assert.deepEqual(dashboardSalesPresentation(period, null, true), { summary: zero, buckets: [], hasChart: false });
  assert.deepEqual(dashboardSalesPresentation(period, null, false), { summary: null, buckets: [], hasChart: false });
  for (const history of [undefined, [], [{ date: period.start, revenue: 0 }]]) {
    const empty = { period, summary: zero, revenueHistory: history };
    assert.deepEqual(dashboardSalesPresentation(period, empty, false), { summary: zero, buckets: [], hasChart: false });
    assert.equal(dashboardSalesPresentation(period, { ...empty, summary: { ...zero, paidOrders: 1 } }, false).hasChart, false);
  }
  const positive = parsePeriodDashboard(v1, period);
  assert.equal(dashboardSalesPresentation(period, positive, false).hasChart, true);
  assert.equal(dashboardSalesPresentation(period, { ...positive, revenueHistory: undefined }, false).hasChart, false);
  assert.equal(dashboardSalesPresentation({ start: period.end, end: period.end }, positive, false).summary, null);
});

test("sales ticket geometry renders real increases in order without fabricating a value", () => {
  const shape = organizerRevenueGeometry([0, 13, 26]);
  assert.equal(shape?.maximum, 26);
  assert.equal(shape?.points, "2,59 150,32.5 298,6");
  assert.equal(shape?.area, "M2 59 L2 59 L150 32.5 L298 6 L298 59 Z");
});

test("a one-day ticket draws one positive point, never a white trend line for zero", () => {
  assert.equal(organizerRevenueGeometry([0]), null);
  assert.equal(organizerRevenueGeometry([0, 0, 0]), null);
  assert.deepEqual(organizerRevenueGeometry([25]), { maximum: 25, vertex: [150, 6], points: null, area: null });
  assert.equal(organizerRevenueGeometry([]), null);
  assert.equal(organizerRevenueGeometry([0, NaN]), null);
  assert.equal(organizerRevenueGeometry([0, -1]), null);
});

test("the chart distinguishes an available day with zero recorded revenue from missing history", () => {
  const day = periodFor("today", "2026-11-26");
  assert.deepEqual(chartBucketsFor([], day), [{ first: day.start, last: day.end, revenue: 0 }]);
  assert.deepEqual(chartBucketsFor([{ date: day.start, revenue: 0.21 }], day),
    [{ first: day.start, last: day.end, revenue: 0.21 }]);
  assert.deepEqual(chartBucketsFor(undefined, day), []);
  assert.deepEqual(chartBucketsFor([], null), []);
});

test("30-day chart dates match the existing unrounded bucket boundary and preserve cents", () => {
  const month = periodFor("month", "2026-11-26");
  const history = [
    { date: "2026-10-28", revenue: 0.10 },
    { date: "2026-10-30", revenue: 0.20 },
    { date: "2026-10-31", revenue: 20.01 },
    { date: "2026-11-26", revenue: 0.02 },
  ];
  const buckets = chartBucketsFor(history, month);
  assert.equal(buckets.length, 10);
  assert.deepEqual(buckets.slice(0, 2), [
    { first: "2026-10-28", last: "2026-10-30", revenue: 0.30 },
    { first: "2026-10-31", last: "2026-11-02", revenue: 20.01 },
  ]);
  assert.deepEqual(buckets[2], { first: "2026-11-03", last: "2026-11-05", revenue: 0 });
  assert.deepEqual(buckets.at(-1), { first: "2026-11-24", last: "2026-11-26", revenue: 0.02 });
});

test("calendário civil preserva dias em São Paulo, ano bissexto e virada de ano", () => {
  const today = dayInSaoPaulo("2024-03-01T01:30:00.000Z");
  assert.equal(today, "2024-02-29");
  const feb = dashboardCalendarCells(calendarMonth(today));
  assert.equal(feb.every((week) => week.length === 7), true);
  assert.deepEqual(feb[0], [null, null, null, null, "2024-02-01", "2024-02-02", "2024-02-03"]);
  assert.equal(feb.flat().filter(Boolean).length, 29);
  assert.equal(feb.flat().filter(Boolean).at(-1), "2024-02-29");
  assert.equal(dashboardCalendarCells("2026-02-01").flat().filter(Boolean).length, 28);
  const all = dashboardCalendarLimits("start", { start: "", end: "" }, "2026-11-26")!;
  assert.equal(moveCalendarMonth("2026-01-01", -1, all), "2025-12-01");
  assert.equal(moveCalendarMonth("2026-01-01", -12, all), "2025-01-01");
  assert.equal(moveCalendarMonth("2000-01-01", -1, all), null);
  assert.equal(moveCalendarMonth("2026-11-01", 1, all), null);
});

test("seleção inicial/final e aplicação seguem a mesma regra de 367 dias inclusivos", () => {
  const today = "2026-11-26";
  const startLimits = dashboardCalendarLimits("start", { start: "", end: "2025-11-26" }, today)!;
  assert.deepEqual(startLimits, { min: "2024-11-25", max: "2025-11-26" });
  assert.equal(calendarDayAllowed("2024-11-24", startLimits), false);
  assert.equal(calendarDayAllowed("2024-11-25", startLimits), true);
  assert.equal(calendarDayAllowed("2025-11-27", startLimits), false);
  const endLimits = dashboardCalendarLimits("end", { start: "2025-11-25", end: "" }, today)!;
  assert.deepEqual(endLimits, { min: "2025-11-25", max: today });
  assert.equal(calendarDayAllowed("2025-11-24", endLimits), false);
  assert.equal(calendarDayAllowed("2026-11-27", endLimits), false);
  assert.equal(calendarDayAllowed("2026-02-29", endLimits), false);
  assert.equal(calendarDayAllowed("2026-11-26", endLimits), true);
  assert.deepEqual(parseCustomPeriod("25/11/2025", "26/11/2026", today),
    { start: "2025-11-25", end: "2026-11-26" });
  assert.equal(parseCustomPeriod("24/11/2025", "26/11/2026", today), null);
  assert.equal(dashboardCalendarLimits("start", { start: "", end: "" }, "2026-02-29"), null);
});

test("botões Data inicial e Data final abrem calendário pt-BR no painel sem consultar antes de aplicar", () => {
  const screen = readFileSync(new URL("../src/organizer/NativeOrganizerDashboard.tsx", import.meta.url), "utf8");
  const calendar = readFileSync(new URL("../src/organizer/NativeOrganizerDashboardCalendar.tsx", import.meta.url), "utf8");
  assert.match(screen, /\["start", "Data inicial"\], \["end", "Data final"\]/);
  assert.match(screen, /accessibilityHint="Abre o calendário" onPress=\{\(\) => setCalendar\(field\)\}/);
  assert.match(screen, /calendar && calendarLimits && <NativeOrganizerDashboardCalendar key=\{calendar\}/);
  assert.match(screen, /parseCustomPeriod\(dateLabel\(inputs.start\), dateLabel\(inputs.end\), today\)/);
  assert.match(screen, /selectedDashboardRange\(selected, custom, today\)/);
  assert.match(calendar, /<Modal visible[\s\S]*accessibilityViewIsModal/);
  assert.match(calendar, /DateTimeFormat\("pt-BR", \{ dateStyle: "full", timeZone: "UTC" \}\)/);
  assert.match(calendar, /accessibilityState=\{\{ disabled: !enabled, selected: isSelected \}\}/);
  assert.match(calendar, /usePremiumTheme\(\)/);
});

test("preset and custom dates follow the confirmed dashboard contract on the UTC/Brasília boundary", () => {
  const snapshot = "2026-11-28T02:59:59.000Z";
  const brasilia = dashboardReferenceDay(snapshot)!;
  assert.equal(brasilia, "2026-11-27");
  assert.equal(dashboardReferenceDay("2026-11-28T03:00:00.000Z"), "2026-11-28");
  assert.equal(dashboardReferenceDay("2026-11-28T03:00:00"), null);
  assert.deepEqual(selectedDashboardRange("week", null, brasilia), { start: "2026-11-21", end: "2026-11-27" });
  assert.deepEqual(selectedDashboardRange("month", null, brasilia), { start: "2026-10-29", end: "2026-11-27" });
  assert.deepEqual(selectedDashboardRange("year", null, brasilia), { start: "2025-12-01", end: "2026-11-27" });
  const utcDay = { start: "2026-11-28", end: "2026-11-28" };
  const calendarBR = dashboardCalendarLimits("end", { start: "", end: "" }, brasilia)!;
  assert.equal(calendarDayAllowed(utcDay.start, calendarBR), false);
  assert.deepEqual(selectedDashboardRange("custom", utcDay, brasilia), null);
});

test("dashboard does not render missing history, unsupported numbers or personal actions outside a session", () => {
  const screen = readFileSync(new URL("../src/organizer/NativeOrganizerDashboard.tsx", import.meta.url), "utf8");
  const layout = readFileSync(new URL("../src/organizer/NativeOrganizerNavigation.tsx", import.meta.url), "utf8");
  assert.match(screen, /if \(!session\) return null;[\s\S]*<PremiumPage>/);
  assert.match(screen, /const key = !unsupported/);
  assert.match(screen, /dashboardSalesPresentation\(period, verified, noCampaigns\)/);
  assert.match(screen, /Histórico geral/);
  assert.match(screen, /hasChart \? <RevenueChart/);
  assert.match(screen, /Sem vendas no período/);
  assert.match(screen, /title="Financeiro e extrato"/);
  assert.doesNotMatch(screen, /Horário UTC|Ambiente de homologação|dashboard\?\.revenueHistory/);
  assert.match(screen, /backgroundColor: t\.surface, borderColor: t\.line/);
  assert.match(layout, /paddingBottom: Math\.max\(6, insets\.bottom\)/);
  const page = readFileSync(new URL("../src/theme/premium.tsx", import.meta.url), "utf8");
  assert.match(layout, /dock\?\.reportHeight\(nativeEvent.layout.height\)/);
  assert.match(page, /dock && \{ paddingBottom: dock.height \+ 16 \}/);
  assert.match(page, /bottom && !dock/);
  const bounds = { start: "2026-11-01", end: "2026-11-30" };
  const maxUnit = Number.MAX_SAFE_INTEGER / 100;
  assert.deepEqual(chartBucketsFor([{ date: "2026-11-01", revenue: maxUnit },
    { date: "2026-11-02", revenue: maxUnit }], bounds), []);
});


test("ticket lettering, status controls and back arrow keep WCAG AA token contrast", () => {
  const luminance = (rgb: string) => [0, 2, 4].reduce((sum, at, i) => {
    const s = Number.parseInt(rgb.slice(at, at + 2), 16) / 255;
    return sum + (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][i]!;
  }, 0);
  const ratio = (x: string, y: string) => {
    const [lo, hi] = [luminance(x), luminance(y)].sort((a, b) => a - b) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };
  for (const fg of ["F2EEFF", "FFFFFF"]) {
    for (let step = 0; step <= 20; step++) {
      const rgb = [0, 2, 4].map((at) => {
        const a = Number.parseInt("7130F2".slice(at, at + 2), 16);
        const b = Number.parseInt("234ED2".slice(at, at + 2), 16);
        return Math.round(a + (b - a) * step / 20).toString(16).padStart(2, "0");
      }).join("");
      assert.ok(ratio(fg, rgb) >= 4.5);
    }
  }
  for (const bg of ["F3F0FF", "FFFFFF"]) assert.ok(ratio("8E7CA8", bg) >= 3.0);
  for (const bg of ["14102A", "231B40"]) assert.ok(ratio("796A94", bg) >= 3.0);
  // Worst-case light background under #14102AE8 plus pressed background.
  for (const bg of ["29263D", "332450"]) assert.ok(ratio("FFFFFF", bg) >= 4.5);
});

test("validated São Paulo metadata and dense local month labels drive the chart", () => {
  const range = { start: "2026-10-30", end: "2026-12-01" };
  const server = {
    version: 2, period: { ...range, timeZone: "America/Sao_Paulo", groupBy: "month",
      startAt: "2026-10-30T00:00:00.000-03:00", endAt: "2026-12-01T23:59:59.999-03:00" },
    summary: { grossRevenue: 20.11, soldTickets: 2, participants: 1, averageTicket: 10.06, paidOrders: 2 },
    revenueHistory: [
      { date: "2026-10-01", revenue: 10 },
      { date: "2026-11-01", revenue: 10.11 },
      { date: "2026-12-01", revenue: 0 },
    ],
  };
  const parsed = parsePeriodDashboard(server, range, "month");
  assert.deepEqual(parsed.effectiveInterval, { startAt: server.period.startAt, endAt: server.period.endAt });
  assert.deepEqual(dashboardSalesPresentation(range, parsed, false).buckets, [
    { first: "2026-10-30", last: "2026-10-31", revenue: 10 },
    { first: "2026-11-01", last: "2026-11-30", revenue: 10.11 },
    { first: "2026-12-01", last: "2026-12-01", revenue: 0 },
  ]);
  for (const invalid of [
    { ...server, period: { ...server.period, groupBy: "day" } },
    { ...server, period: { ...server.period, startAt: "2026-10-30T00:00:00.000+00:00" } },
    { ...server, period: { ...server.period, endAt: undefined } },
    { ...server, revenueHistory: server.revenueHistory.slice(0, 2) },
    { ...server, summary: { ...server.summary, grossRevenue: 999 } },
  ]) assert.throws(() => parsePeriodDashboard(invalid, range, "month"), /indicadores válidos/);
});

test("the app requests an explicit zone and only falls back to a server-confirmed São Paulo contract", async () => {
  const calls: string[] = [];
  let mode: "legacy" | "missing" | "mismatched" = "legacy";
  const client = {
    snapshot: () => ({ status: "signedIn", user: organizer }) as AuthState,
    activeSessionRevision: () => 1,
    request: async <T>(path: string): Promise<T> => {
      calls.push(path);
      if (mode === "legacy" && path.includes("timezone="))
        throw new ApiError("property timezone should not exist", 400);
      if (mode === "missing") return { ...v1, period } as T;
      if (mode === "mismatched") return { ...v1, period: { ...period, timeZone: "UTC" } } as T;
      return v1 as T;
    },
  };
  const session = { organizerId: organizer.id, revision: 1 };
  const good = await loadDashboardPeriod(client, session, period, "month");
  assert.equal(good.kind, "ok");
  assert.deepEqual(calls, [
    "/dashboard/period?start=2026-11-20&end=2026-11-26&timezone=America%2FSao_Paulo&groupBy=month",
    "/dashboard/period?start=2026-11-20&end=2026-11-26",
  ]);
  if (good.kind === "ok")
    assert.deepEqual(dashboardSalesPresentation(period, good.data, false).buckets, [
      { first: "2026-11-20", last: "2026-11-26", revenue: 17.42 },
    ]);
  mode = "missing";
  assert.deepEqual(await loadDashboardPeriod(client, session, period), { kind: "unsupported" });
  mode = "mismatched";
  await assert.rejects(loadDashboardPeriod(client, session, period), /indicadores válidos/);
});
