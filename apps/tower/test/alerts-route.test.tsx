import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "./render";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AlertHistoryRow } from "@shared/alert-history";
import type { AttentionItem, SnoozedItem, WallPayload } from "@shared/wall";

const state = vi.hoisted(() => ({
  data: null as WallPayload | null,
  isPending: false,
}));

vi.mock("@/hooks/useWall", () => ({
  useWall: () => ({ data: state.data, isPending: state.isPending, isError: false }),
}));

vi.mock("@/hooks/useNow", () => ({
  useNow: () => Date.parse("2026-08-01T12:00:00.000Z"),
}));

// The strip reads one page of the settled archive for its "Settled · 7d"
// figure; the History view reads it with its own query. One stand-in serves
// both, and `history.data` is what each test sets.
const history = vi.hoisted(() => ({
  data: undefined as unknown,
  isError: false,
}));

vi.mock("@/hooks/useAlertHistory", () => ({
  // The key FlagActions invalidates after every action.
  ALERT_HISTORY_KEY: ["alert-history"],
  useAlertHistory: () => ({
    data: history.data,
    isPending: history.data === undefined,
    isError: history.isError,
    error: null,
  }),
}));

import { AlertsRoute } from "@/routes/AlertsRoute";

vi.mock("@/hooks/useTaskSource", () => import("./task-source-mock"));

/** An open flag whose rule the translator has never heard of, so the headline
 * is the store's own message. */
function alert(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: 1,
    asset: "meadow.example",
    assetDisplayName: "Meadow Board",
    severity: "warn",
    kind: "anomaly",
    message: "Signups well below normal",
    firedAt: "2026-08-01T09:00:00.000Z",
    metric: null,
    ruleId: "rule-the-translator-does-not-know",
    ruleInputs: null,
    correlatedChanges: [],
    occurrences: 1,
    firstFiredAt: "2026-08-01T09:00:00.000Z",
    ...overrides,
  };
}

/** One row of the settled archive, closed on the given day. Only the two dates
 * the strip reads are meaningful; the rest is a valid `FlagRecord` so the
 * History view could render it unchanged. */
function settledRow(id: number, resolvedAt: string): AlertHistoryRow {
  return {
    flag: {
      id,
      firedAt: "2026-07-01T09:00:00.000Z",
      firstFiredAt: "2026-07-01T09:00:00.000Z",
      severity: "warn",
      kind: "anomaly",
      metric: null,
      message: "Signups well below normal",
      ruleId: "rule-the-translator-does-not-know",
      ruleInputs: null,
      correlatedChanges: [],
      disposition: null,
      dispositionAt: null,
      dispositionNote: null,
      snoozeUntil: null,
      ackExpiry: null,
      resolvedAt,
      liveness: { state: "historical" },
      occurrences: 1,
    },
    asset: { id: "meadow.example", domain: "meadow.example", displayName: "Meadow Board" },
  };
}

/** Only the slices `/alerts` reads: the flags and the asset names its filter
 * offers. Everything else on the payload is another page's business. */
function payload(attention: AttentionItem[], snoozed: SnoozedItem[] = []): WallPayload {
  return {
    generatedAt: "2026-08-01T12:00:00.000Z",
    portfolio: { netTrendCurrency: 'USD', netTrendAllCurrency: 'USD',
      period: "2026-08",
      booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
      forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
      netTrend: [],
      netTrendAll: [],
      trendGranularity: "monthly",
      bookedDelta: null,
      residue: {
        booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
        forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
      },
      firstRun: true,
      daysIn: 1,
      periodIsCurrent: true,
    },
    system: {
      assetId: "root-os",
      hasPulse: true,
      spendTodayUsd: 1,
      dailyCapUsd: 2,
      ingest: { fresh: 2, stale: 0, notExpected: 0, expected: 2 },
      scheduledLanes: [],
    },
    dashboard: {
      countdown: { emoji: "🌁", label: "SF", targetAt: "2026-09-01T07:00:00.000Z" },
    },
    assets: [
      assetCard("meadow.example", "Meadow Board"),
      assetCard("acorn.example", "Areas"),
    ],
    attention,
    snoozed,
    operator: {
      waiting: 0,
      urgent: 0,
      measuredProjects: 1,
      urgentMeasuredProjects: 1,
      projectCount: 1,
      capturedAt: "2026-08-01T11:59:30.000Z",
    },
    ledgerRecordedAt: null,
  };
}

function assetCard(id: string, displayName: string): WallPayload["assets"][number] {
  return { netByMonthCurrency: 'USD',
    id,
    displayName,
    status: "live",
    senseOnly: false,
    worstSeverity: null,
    openError: 0,
    openWarn: 0,
    booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
    forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
    netPeriod: "2026-08",
    pulseReceivedAt: "2026-08-01T11:00:00.000Z",
    firstReportAt: null,
    dataSources: [],
    activeUsers: {
      series: [],
      provisionalFrom: null,
      collectedAt: null,
      timeZoneChanges: [],
    },
    work: null,
    panelReview: null,
    searchClicks: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
    netByMonth: [],
    netByMonthProvisionalFrom: null,
    latestPanelDate: null,
  };
}

function renderAlerts(
  attention: AttentionItem[],
  url = "/alerts",
  snoozed: SnoozedItem[] = [],
) {
  state.data = payload(attention, snoozed);
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[url]}>
        <AlertsRoute />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  window.localStorage.clear();
  state.data = null;
  state.isPending = false;
  history.data = undefined;
  history.isError = false;
});

it("keeps the alert reading and actions available with explicit filters", () => {
  const { container } = renderAlerts([
    alert({ id: 1, metric: "signups", ruleId: "flow-pct-drop", ruleInputs: { observed: 12, baselinePerDay: 30, minDropFraction: 0.2 } }),
    alert({ id: 2, severity: "error", asset: "acorn.example", assetDisplayName: "Areas" }),
  ], "/alerts?asset=meadow.example&severity=warn&kind=anomaly");
  const row = container.querySelector<HTMLElement>('[data-alert-row="1"]')!;
  fireEvent.click(row.querySelector("button[aria-expanded]")!);
  expect(screen.getByRole("combobox", { name: "Product" })).toHaveValue("meadow.example");
  expect(screen.getByRole("combobox", { name: "Severity" })).toHaveValue("warn");
  expect(container.querySelectorAll("[data-alert-row]")).toHaveLength(1);
  expect(row).toHaveTextContent("12");
  expect(within(row).getByRole("link", { name: "Open Meadow Board" })).toHaveAttribute("href", "/assets/meadow.example");
});

/** The page's one sentence: how many are open and how bad. */
function answer(container: HTMLElement): string {
  const found = container.querySelector<HTMLElement>("[data-alerts-answer] h2");
  if (found === null) throw new Error("no answer line on the page");
  return found.textContent ?? "";
}

/** One figure beside the answer, by its mark. */
function figure(container: HTMLElement, mark: string): string | null {
  return container.querySelector<HTMLElement>(`[data-${mark}] dd`)?.textContent ?? null;
}

/** The board of open rows. The week's timeline below it names the same
 * alerts on its bars, so a headline is looked for here. */
function board(): HTMLElement {
  const found = document.querySelector<HTMLElement>("[data-alert-board]");
  if (found === null) throw new Error("no board on the page");
  return found;
}

/** Unfold the alerts open for over a week, as an operator does. */
function unfoldLongStanding(): void {
  fireEvent.click(within(board()).getByRole("button", { name: /Open for over a week/ }));
}

/** Open the row whose line matches, the way an operator does: the verbs are
 * inside the row and never printed under it. */
function openRow(name: RegExp | string): HTMLElement {
  const row = screen.getByRole("button", { name });
  fireEvent.click(row);
  return row.closest("li") as HTMLElement;
}

describe("/alerts — the portfolio's open exceptions", () => {
  it('links filed open and closed tasks inside the alert without changing its severity', () => {
    renderAlerts([alert({ handoffTasks: [
      { kind: 'alert', key: '1', taskId: 'md-repair', status: 'open', closedAt: null },
      { kind: 'alert', key: '1', taskId: 'md-review', status: 'closed', closedAt: '2026-07-31T12:00:00.000Z' },
    ] })]);
    const row = openRow(/Signups well below normal/);
    const open = within(row).getByRole('link', { name: 'Filed as work, still open, task md-repair' });
    expect(open).toHaveAttribute('href', '/tasks/md-repair');
    expect(open.closest('button')).toBeNull();
    const closed = within(row).getByRole('link', { name: 'Task recorded closed; outcome not verified, task md-review' });
    expect(closed).toHaveAttribute('href', '/tasks/md-review');
    expect(row.querySelector('[data-handoff-task="closed"]')).not.toHaveClass('text-healthy');
    expect(within(row).getByRole('button', { name: 'Resolve alert' })).toBeInTheDocument();
  });

  it.each([undefined, []])('shows no task marker without a recorded handoff (%j)', (handoffTasks) => {
    renderAlerts([alert({ handoffTasks })]);
    const row = openRow(/Signups well below normal/);
    expect(row.querySelector('[data-handoff-task]')).toBeNull();
    expect(within(row).getByRole('button', { name: /^File task for/ })).toBeInTheDocument();
  });
  it("gives each alert one line, with Snooze and Resolve on the row and the rest behind it", () => {
    const { container } = renderAlerts([
      alert(),
      alert({
        id: 2,
        asset: "acorn.example",
        assetDisplayName: "Areas",
        severity: "error",
        message: "Clicks fell off a cliff",
      }),
    ]);
    expect(screen.queryByRole("button", { name: "Mark alert read" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Resolve alert" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Snooze alert" })).toHaveLength(2);
    expect(answer(container)).toBe("2 open alerts, 1 error, 1 warning");

    const row = openRow(/Signups well below normal/);
    expect(within(row).getByRole("button", { name: "Mark alert read" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Snooze alert" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Resolve alert" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: /^File task for/ })).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "Open Meadow Board" })).toHaveAttribute(
      "href",
      "/assets/meadow.example",
    );
    expect(screen.getAllByRole("button", { name: "Mark alert read" })).toHaveLength(1);
  });

  it("reads its filters from the URL, so a filtered view is a link", () => {
    const { container } = renderAlerts(
      [
        alert(),
        alert({ id: 2, asset: "acorn.example", assetDisplayName: "Areas", severity: "error", message: "Clicks fell off a cliff" }),
      ],
      "/alerts?asset=acorn.example",
    );

    expect(screen.getByText("Clicks fell off a cliff")).toBeInTheDocument();
    expect(screen.queryByText("Signups well below normal")).toBeNull();
    // The strip stays portfolio-wide; the panel says what a filter left on screen.
    expect(answer(container)).toBe("2 open alerts, 1 error, 1 warning");
    expect(screen.getByText("1 of 2 open")).toBeInTheDocument();
    expect(screen.getByLabelText("Product")).toHaveValue("acorn.example");
  });

  it("narrows by severity and kind from the same query string", () => {
    renderAlerts(
      [
        alert({ id: 1, severity: "error", kind: "anomaly", message: "An error anomaly" }),
        alert({ id: 2, severity: "warn", kind: "anomaly", message: "A warning anomaly" }),
        alert({ id: 3, severity: "error", kind: "opportunity", message: "An error opportunity" }),
      ],
      "/alerts?severity=error&kind=anomaly",
    );

    expect(screen.getByText("An error anomaly")).toBeInTheDocument();
    expect(screen.queryByText("A warning anomaly")).toBeNull();
    expect(screen.queryByText("An error opportunity")).toBeNull();
  });

  /** The Open list holds warnings and errors only, and a milestone is always
   * info-severity, so "Milestones" could only ever empty the list. */
  it("offers only the kinds an open row can be, and reads an old milestone link as every kind", () => {
    renderAlerts(
      [
        alert({ id: 1, kind: "anomaly", message: "A warning anomaly" }),
        alert({ id: 2, kind: "opportunity", message: "A warning opportunity" }),
      ],
      "/alerts?kind=milestone",
    );

    const kind = screen.getByLabelText("Kind") as HTMLSelectElement;
    expect([...kind.options].map((option) => option.textContent)).toEqual([
      "Any kind",
      "Anomalies",
      "Opportunities",
    ]);
    expect(kind).toHaveValue("all");
    expect(screen.getByText("A warning anomaly")).toBeInTheDocument();
    expect(screen.getByText("A warning opportunity")).toBeInTheDocument();
    expect(screen.queryByText(/^\d+ of \d+ open$/)).toBeNull();
  });

  it("narrows the page when the operator picks a filter", () => {
    renderAlerts([
      alert(),
      alert({ id: 2, asset: "acorn.example", assetDisplayName: "Areas", message: "Clicks fell off a cliff" }),
    ]);

    fireEvent.change(screen.getByLabelText("Product"), {
      target: { value: "acorn.example" },
    });

    expect(screen.getByText("Clicks fell off a cliff")).toBeInTheDocument();
    expect(screen.queryByText("Signups well below normal")).toBeNull();
  });

  // The never-reported row stands for four assets and carries each of their
  // actions, so filtering to one of them must not hide it.
  it("keeps a cross-asset row when the filter picks any asset it stands for", () => {
    renderAlerts([
      alert({
        id: 7,
        asset: "ferns.example",
        assetDisplayName: "Fern Index",
        severity: "error",
        ruleId: "ingest-freshness",
        ruleInputs: { rule: "ingest-freshness", state: "never-reported" },
        occurrences: 2,
        members: [
          { id: 7, asset: "ferns.example", assetDisplayName: "Fern Index", firedAt: "2026-07-05T09:00:00.000Z" },
          { id: 8, asset: "acorn.example", assetDisplayName: "Areas", firedAt: "2026-07-06T09:00:00.000Z" },
        ],
      }),
    ]);

    fireEvent.change(screen.getByLabelText("Product"), {
      target: { value: "acorn.example" },
    });

    expect(within(board()).getByText("Two products have no nightly reports")).toBeInTheDocument();
    expect(screen.queryByText("No open alerts match these filters")).toBeNull();
  });

  /** The sidebar and the command palette open a site with no number yet on
   * its Data sources; these links must agree. */
  it("opens an asset where the nav does, and builds every asset link with the id encoded", () => {
    const firstNumberYet = { ...assetCard("meadow.example", "Meadow Board"), pulseReceivedAt: null };
    state.data = {
      ...payload([
        alert({
          correlatedChanges: [
            { id: 3, at: "2026-08-01T08:00:00.000Z", kind: "deploy", ref: "abc1234", note: "shipped" },
          ],
        }),
        alert({
          id: 7,
          asset: "acorn.example",
          assetDisplayName: "Areas",
          ruleId: "ingest-freshness",
          ruleInputs: { rule: "ingest-freshness", state: "never-reported" },
          occurrences: 2,
          members: [
            { id: 7, asset: "acorn.example", assetDisplayName: "Areas", firedAt: "2026-07-05T09:00:00.000Z" },
            { id: 8, asset: "meadow.example", assetDisplayName: "Meadow Board", firedAt: "2026-07-06T09:00:00.000Z" },
          ],
        }),
      ]),
      assets: [firstNumberYet, assetCard("acorn.example", "Areas")],
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/alerts"]}>
          <AlertsRoute />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const row = openRow(/Signups well below normal/);
    expect(within(row).getByRole("link", { name: "Open Meadow Board" }))
      .toHaveAttribute("href", "/assets/meadow.example/sources");
    expect(within(row).getByRole("link", { name: /config|deploy|before/i }))
      .toHaveAttribute("href", "/assets/meadow.example#timeline");

    // Areas has reported, so its Overview; Meadow Board has not, so its Data sources.
    const grouped = openRow(/Two products have no nightly reports/);
    expect(within(grouped).getByRole("link", { name: "Areas" }))
      .toHaveAttribute("href", "/assets/acorn.example");
    expect(within(grouped).getByRole("link", { name: "Meadow Board" }))
      .toHaveAttribute("href", "/assets/meadow.example/sources");
  });

  it("states the empty portfolio once and omits filters with nothing to filter", () => {
    const { container } = renderAlerts([]);

    expect(container.querySelector('[data-finish-line="quiet"]')).toBeNull();
    expect(container.querySelector('[data-alert-filters]')).toBeNull();
    expect(container.querySelector("[data-kpi]")).toBeNull();
  });

  it("distinguishes an old first detection from a recent confirmation without nesting controls", () => {
    const { container } = renderAlerts([alert({
      firstFiredAt: "2026-07-01T09:00:00.000Z",
      verification: {
        state: "confirmed", lastConfirmedAt: "2026-08-01T09:00:00.000Z",
        lastEvaluatedAt: "2026-08-01T09:00:00.000Z", source: "Nightly report", reason: "report-still-flags",
      },
    })]);
    const row = within(board()).getByText("Signups well below normal").closest("li")!;
    expect(row).toHaveTextContent("Confirmed 3h ago");
    expect(row).toHaveTextContent("first detected");
    expect(row.querySelector("button button")).toBeNull();
    expect(container.querySelectorAll('[role="tooltip"]')).toHaveLength(0);
  });

  /** Everything checkable is one press away in the Evidence panel: the rule's
   * numbers, then the checks, said once. */
  it("opens onto one Evidence panel holding the numbers and the checks, said once", () => {
    renderAlerts([alert({
      firstFiredAt: "2026-07-01T09:00:00.000Z",
      ruleId: "flow-poisson-low",
      metric: "signups",
      message: "22 in last24h (avg7d 39.3, P(<=22)~=0.0020)",
      ruleInputs: { metric: "signups", observed: 22, baselinePerDay: 39.3, pLowerTail: 0.002, alpha: 0.01 },
      verification: {
        state: "unverified", lastConfirmedAt: "2026-07-20T09:00:00.000Z",
        lastEvaluatedAt: "2026-07-20T09:00:00.000Z", source: "Central metric rule", reason: "confirmation-stale",
      },
    })]);
    const row = openRow(/Signups well below normal/);
    const body = row.querySelector("[data-list-row-body]") as HTMLElement;
    expect(body.textContent).not.toContain("Last known");
    expect(within(body).queryByRole("button", { name: "Alert verification details" })).toBeNull();
    fireEvent.click(within(body).getByRole("button", { name: /^Why this fired/ }));
    const panel = screen.getByRole("dialog");
    expect(panel).toHaveTextContent(/First detected\s*·/);
    expect(panel).toHaveTextContent(/Last confirmed\s*·/);
    expect(panel).toHaveTextContent("Central metric rule");
    expect(panel).toHaveTextContent("Last check is past its freshness window");
    expect(panel.querySelector("p")).toBeNull();
    expect(panel.textContent).not.toContain("avg7d");
    expect(body.textContent).not.toContain("avg7d");
  });

  it("keeps unverified and legacy alerts visible as last known, not newly confirmed", () => {
    renderAlerts([alert(), alert({
      id: 2, message: "Old check needs verification",
      verification: {
        state: "unverified", lastConfirmedAt: "2026-07-01T09:00:00.000Z",
        lastEvaluatedAt: "2026-07-01T09:00:00.000Z", source: "Daily hygiene check", reason: "confirmation-stale",
      },
    })]);
    for (const headline of ["Signups well below normal", "Old check needs verification"]) {
      const row = screen.getByText(headline).closest("li")!;
      expect(row).toHaveTextContent("Last known");
      expect(row).not.toHaveTextContent("Confirmed");
    }
    expect(screen.queryByText("All clear")).toBeNull();
  });

  it("keeps each grouped asset's verification separate from the group's last-known summary", () => {
    const confirmed = {
      state: "confirmed" as const, lastConfirmedAt: "2026-08-01T09:00:00.000Z",
      lastEvaluatedAt: "2026-08-01T09:00:00.000Z", source: "Report status", reason: "source-confirms" as const,
    };
    renderAlerts([alert({
      ruleId: "ingest-freshness", ruleInputs: { rule: "ingest-freshness", state: "never-reported" },
      occurrences: 2,
      verification: { ...confirmed, state: "unverified", lastConfirmedAt: null, reason: "mixed-states" },
      members: [
        { id: 7, asset: "ferns.example", assetDisplayName: "Fern Index", firedAt: "2026-07-05T09:00:00.000Z", verification: confirmed },
        { id: 8, asset: "acorn.example", assetDisplayName: "Areas", firedAt: "2026-07-06T09:00:00.000Z" },
      ],
    })]);
    const row = within(board()).getByText("Two products have no nightly reports").closest("li")!;
    expect(row).toHaveTextContent("Last known");
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    expect(row.querySelector('[data-attention-group-member="ferns.example"]')).toHaveTextContent("Confirmed 3h ago");
    expect(row.querySelector('[data-attention-group-member="acorn.example"]')).toHaveTextContent("Last known");
    expect(row.querySelector("button button")).toBeNull();
  });

  /** Each count carries the shape of its own share: "9 open" is a shrug when
   * it is nine warnings and an emergency when it is nine errors. */
  describe("the answer says how bad tonight is", () => {
    it("uses an informational mark for informational alerts", () => {
      const { container } = renderAlerts([alert({ severity: "info" })]);
      const summary = container.querySelector<HTMLElement>('[data-alerts-answer]')!;
      expect(summary).toHaveAttribute('data-alerts-answer', 'info');
      expect(within(summary).getByRole('img', { name: 'Info' })).toBeInTheDocument();
      expect(within(summary).queryByRole('img', { name: 'Warn' })).toBeNull();
    });

    it("says how many are open and how bad, in a sentence", () => {
      const lines = (severities: ("error" | "warn" | "info")[]) => {
        const { container, unmount } = renderAlerts(severities.map((severity, index) => alert({ id: index + 1, severity })));
        const line = answer(container);
        unmount();
        return line;
      };
      expect(lines(["warn"])).toBe("1 open alert, a warning");
      expect(lines(["error"])).toBe("1 open alert, an error");
      expect(lines(["info"])).toBe("1 open alert, informational");
      expect(lines(["info", "info"])).toBe("2 open alerts, both informational");
      expect(lines(Array(10).fill("info"))).toBe("10 open alerts, all informational");
      expect(lines(["warn", "info"])).toBe("2 open alerts, 1 warning, 1 informational");
      expect(lines(["error", "warn", "info"])).toBe("3 open alerts, 1 error, 1 warning, 1 informational");
      expect(lines(["warn", "warn"])).toBe("2 open alerts, both warnings");
      expect(lines(["error", "error", "error"])).toBe("3 open alerts, all errors");
      expect(lines(["error", "error", "warn"])).toBe("3 open alerts, 2 errors, 1 warning");
    });

    it("keeps the overall count when filtered and provides a direct review link on the full list", () => {
      const both = [
        alert({ id: 1, severity: "error" }),
        alert({ id: 2, severity: "warn", asset: "acorn.example", assetDisplayName: "Areas" }),
      ];
      const filtered = renderAlerts(both, "/alerts?asset=meadow.example");
      expect(answer(filtered.container)).toBe("2 open alerts, 1 error, 1 warning");
      expect(screen.getByText("1 of 2 open")).toBeInTheDocument();
      expect(within(board()).getByRole("heading", { level: 3, name: "Meadow Board 1 error" })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Review alert" })).toBeNull();
      filtered.unmount();

      renderAlerts(both);
      expect(screen.getByRole("link", { name: "Review alert" })).toHaveAttribute("href", "/alerts#alert-1");
    });

    it("leads with the same problem the board under it starts with", () => {
      const { container } = renderAlerts([
        alert({ id: 1, severity: "error", firstFiredAt: "2026-07-31T12:00:00.000Z", message: "Older error" }),
        alert({ id: 2, severity: "error", asset: "acorn.example", assetDisplayName: "Areas", message: "Newer error" }),
      ]);
      expect(board().querySelector("[data-alert-row]")).toHaveAttribute("data-alert-row", "2");
      expect(screen.getByRole("link", { name: "Review alert" })).toHaveAttribute("href", "/alerts#alert-2");
      expect(container.querySelector("[data-surface-hero]")).toHaveTextContent("Areas · Newer error");
    });

    it("names the oldest open alert's age beside the answer", () => {
      const { container } = renderAlerts([
        alert({ id: 1, firstFiredAt: "2026-07-31T12:00:00.000Z" }),
        alert({ id: 2, firstFiredAt: "2026-07-04T12:00:00.000Z" }),
      ]);
      expect(figure(container, "alerts-oldest")).toBe("28d");
    });

    it("counts what settled this week, and marks the figure a floor when the page cannot reach back", () => {
      history.data = {
        rows: [
          settledRow(1, "2026-07-30T12:00:00.000Z"),
          settledRow(2, "2026-07-01T12:00:00.000Z"),
        ],
        total: 2,
        offset: 0,
        limit: 100,
        hasMore: false,
        generatedAt: "2026-08-01T12:00:00.000Z",
      };
      const exact = renderAlerts([alert()]);
      // The page holds every settled row there is, so the count is a count
      // rather than a floor.
      expect(figure(exact.container, "alerts-settled")).toBe("1");
      exact.unmount();

      history.data = {
        rows: [settledRow(1, "2026-07-30T12:00:00.000Z")],
        total: 400,
        offset: 0,
        limit: 100,
        hasMore: true,
        generatedAt: "2026-08-01T12:00:00.000Z",
      };
      const floor = renderAlerts([alert()]);
      expect(figure(floor.container, "alerts-settled")).toBe("1+");
    });

    it("counts repeated alerts settled together as one problem in the summary and timeline", () => {
      const rows = Array.from({ length: 30 }, (_, i) => {
        const row = settledRow(i + 1, "2026-07-30T12:00:00.000Z");
        row.flag.ruleId = "asset-declared";
        row.flag.metric = "apiRequests";
        return row;
      });
      history.data = { rows, total: 30, offset: 0, limit: 100, hasMore: false, generatedAt: "2026-08-01T12:00:00.000Z" };
      const { container } = renderAlerts([alert()]);
      expect(figure(container, "alerts-settled")).toBe("1");
      expect(container.querySelectorAll('[data-alert-week] [data-span^="settled:"]')).toHaveLength(1);
    });
  });

  it("keeps severity and recurrence on a single alert without repeating the count in its product heading", () => {
    renderAlerts([
      alert({ id: 1, severity: "error", occurrences: 4, firstFiredAt: "2026-07-30T12:00:00.000Z" }),
    ]);

    expect(within(board()).getByRole("heading", { level: 3, name: "Meadow Board" })).toBeInTheDocument();
    const row = screen.getByRole("button", { name: /Signups well below normal/ });
    expect(row.textContent).toContain("4× in 2d");
    // The shape carries the severity and its word is read aloud, so the
    // colour is never alone.
    expect(row.querySelector('[data-alert-mark="error"].text-error svg')).not.toBeNull();
    expect(row.textContent).toMatch(/^Error: /);
  });

  it.each(["/alerts", "/alerts/history"])("excludes archived assets from the selector at %s", url => {
    const data = payload([alert()]);
    state.data = { ...data, assets: data.assets.map((row, index) => index === 0 ? { ...row, status: "retired" } : row) };
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={[url]}><Routes><Route path="/alerts/:tab?" element={<AlertsRoute />} /></Routes></MemoryRouter></QueryClientProvider>);
    expect(screen.getByLabelText("Product")).toHaveAttribute("id", url === "/alerts/history" ? "alert-history-asset" : "alerts-asset");
    expect(within(screen.getByLabelText("Product")).queryByRole("option", { name: "Meadow Board" })).toBeNull();
    expect(within(screen.getByLabelText("Product")).getByRole("option", { name: "Areas" })).toBeInTheDocument();
  });

  it("offers every asset in the store as a filter, not only the ones alerting", () => {
    renderAlerts([alert()]);

    const select = screen.getByLabelText("Product");
    const options = within(select).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["All products", "Meadow Board", "Areas"]);
  });

  it("offers no asset filter with one asset to pick, unless a link already narrows", () => {
    const oneSite = (url: string) => {
      const data = payload([alert()], []);
      state.data = { ...data, assets: data.assets.slice(0, 1) };
      return render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={[url]}>
            <AlertsRoute />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    };

    const plain = oneSite("/alerts");
    expect(screen.queryByLabelText("Product")).toBeNull();
    expect(screen.queryByText("All products")).toBeNull();
    plain.unmount();

    oneSite("/alerts?asset=meadow.example");
    expect(screen.getByLabelText("Product")).toHaveValue("meadow.example");
  });

  /** The list is one board: a section per site, worst first, the week's
   * timeline above it, each reading drawn against its rule's normal. */
  describe("the board and the week drawn above it", () => {
    it("groups the open alerts by asset, the asset of the worst alert first", () => {
      renderAlerts([
        alert({ id: 1, message: "Signups well below normal" }),
        alert({ id: 2, asset: "acorn.example", assetDisplayName: "Areas", severity: "error", message: "Clicks fell off a cliff" }),
        alert({ id: 3, message: "Plans saved well below normal", firstFiredAt: "2026-07-31T12:00:00.000Z" }),
      ]);
      const sections = [...board().querySelectorAll<HTMLElement>("[data-alert-site]")];
      expect(sections.map((section) => section.getAttribute("data-alert-site"))).toEqual(["acorn.example", "meadow.example"]);
      expect(sections[0]).toHaveTextContent("Areas 1 error");
      expect(sections[1]).toHaveTextContent("Meadow Board 2 warnings");
      // Newest first inside a site.
      expect([...sections[1]!.querySelectorAll("[data-alert-row]")].map((row) => row.getAttribute("data-alert-row"))).toEqual(["1", "3"]);
      // The site's name opens the site.
      expect(within(sections[0]!).getByRole("link", { name: "Areas" })).toHaveAttribute("href", "/assets/acorn.example");
    });

    it("folds what has been open for over a week under its own heading, named but not drawn", () => {
      renderAlerts([
        alert({ id: 1, message: "Signups well below normal" }),
        alert({ id: 2, message: "Sitemap is missing", firstFiredAt: "2026-06-01T09:00:00.000Z" }),
      ]);
      const fold = board().querySelector<HTMLElement>("[data-alert-long-standing]")!;
      expect(fold).toHaveTextContent("Open for over a week · 1");
      expect(fold).toHaveTextContent("Sitemap is missing on Meadow Board");
      expect(fold.querySelector("[data-alert-row]")).toBeNull();
      // Its verbs are one press away, never gone.
      expect(screen.getAllByRole("button", { name: "Resolve alert" })).toHaveLength(1);

      unfoldLongStanding();
      expect(fold.querySelector('[data-alert-row="2"]')).toHaveTextContent("Meadow Board · Sitemap is missing");
      expect(screen.getAllByRole("button", { name: "Resolve alert" })).toHaveLength(2);
    });

    it("shows the long-standing rows under their heading when nothing fresher is open", () => {
      renderAlerts([alert({ id: 2, message: "Sitemap is missing", firstFiredAt: "2026-06-01T09:00:00.000Z" })]);
      const fold = board().querySelector<HTMLElement>("[data-alert-long-standing]")!;
      expect(within(fold).getByRole("heading", { name: "Open for over a week · 1" })).toBeInTheDocument();
      expect(within(fold).queryByRole("button", { name: /Open for over a week/ })).toBeNull();
      expect(fold.querySelector('[data-alert-row="2"]')).not.toBeNull();
      // No site group above names the age column, so this one does.
      expect(within(fold).getByText("First detected")).toBeInTheDocument();
    });

    it("names the reading column over opened old alerts when no fresher site has a reading", () => {
      renderAlerts([
        alert({ id: 1, message: "Clicks fell off a cliff" }),
        alert({
          id: 2, firstFiredAt: "2026-06-01T09:00:00.000Z", ruleId: "flow-poisson-low", metric: "plansSaved",
          ruleInputs: { metric: "plansSaved", observed: 19, baselinePerDay: 58.2, alpha: 0.01, pLowerTail: 4.1e-6 },
        }),
      ]);
      const fold = board().querySelector<HTMLElement>("[data-alert-long-standing]")!;
      expect(within(board()).getAllByText("First detected")).toHaveLength(1);
      expect(within(board()).queryByText("Reading against usual")).toBeNull();
      unfoldLongStanding();
      expect(within(fold).getByText("Reading against usual")).toBeInTheDocument();
      // The age column is already named at the top.
      expect(within(fold).queryByText("First detected")).toBeNull();
    });

    it("draws a reading against the normal its rule computed, and nothing for a rule that kept none", () => {
      renderAlerts([
        alert({
          id: 1,
          ruleId: "flow-poisson-low",
          metric: "plansSaved",
          ruleInputs: { metric: "plansSaved", observed: 19, baselinePerDay: 58.2, alpha: 0.01, pLowerTail: 4.1e-6 },
        }),
        alert({ id: 2, message: "Clicks fell off a cliff" }),
      ]);
      const drawn = board().querySelector('[data-alert-row="1"] [data-normal-band]')!;
      expect(drawn).toHaveAttribute("data-verdict", "below");
      expect(within(drawn as HTMLElement).getByRole("img")).toHaveAccessibleName("Plans saved in 24 hours: 19 in 24h, below normal; usual 41 to 77 in 24h");
      expect(board().querySelector('[data-alert-row="2"] [data-normal-band]')).toBeNull();
    });

    it("dates the nights behind an opened row, on the strip and in its name", () => {
      const inputs = (observed: number) => ({ metric: "signups", observed, baselinePerDay: 39.3, alpha: 0.01 });
      renderAlerts([alert({
        ruleId: "flow-poisson-low",
        metric: "signups",
        ruleInputs: inputs(22),
        readings: [
          { at: "2026-08-01T06:00:00.000Z", message: null, ruleInputs: inputs(22) },
          { at: "2026-07-31T06:00:00.000Z", message: null, ruleInputs: inputs(25) },
          { at: "2026-07-30T06:00:00.000Z", message: null, ruleInputs: inputs(18) },
        ],
      })]);
      const row = openRow(/Signups well below normal/);
      const nights = row.querySelector<HTMLElement>("[data-alert-nights]")!;
      expect(nights).toHaveTextContent(/^Jul 30.*Aug 1$/);
      expect(within(nights).getByRole("img")).toHaveAccessibleName(/^Signups in 24 hours, each night it was read, Jul 30 to Aug 1;/);
    });

    it("draws the week: every open alert a bar from its onset to now that opens its row", () => {
      const { container } = renderAlerts([
        alert({ id: 1, message: "Signups well below normal" }),
        alert({ id: 2, asset: "acorn.example", assetDisplayName: "Areas", severity: "error", message: "Clicks fell off a cliff" }),
      ], "/alerts?severity=error");
      const week = container.querySelector<HTMLElement>("[data-alert-week]")!;
      // The portfolio's week, whatever the filters narrow above it.
      expect(week.querySelector('[data-lane="acorn.example"] [data-state="open"]')).not.toBeNull();
      expect(week.querySelector('[data-lane="meadow.example"] [data-state="open"]')).not.toBeNull();
      // A bar keeps the narrowing when its row survives it, and drops it when not.
      expect(week.querySelector('[data-span="open:2:acorn.example"] a')).toHaveAttribute("href", "/alerts?severity=error#alert-2");
      expect(week.querySelector('[data-span="open:1:meadow.example"] a')).toHaveAttribute("href", "/alerts#alert-1");
    });

    it("opens the row a link names, even one folded as long-standing", () => {
      renderAlerts([
        alert({ id: 1, message: "Signups well below normal" }),
        alert({ id: 2, message: "Sitemap is missing", firstFiredAt: "2026-06-01T09:00:00.000Z" }),
      ], "/alerts#alert-2");
      const row = board().querySelector<HTMLElement>('[data-alert-row="2"]')!;
      expect(row.querySelector("button[aria-expanded]")).toHaveAttribute("aria-expanded", "true");
      expect(row.querySelector("button[aria-expanded]")).toHaveFocus();
      expect(within(row).getByRole("button", { name: "Mark alert read" })).toBeInTheDocument();
      expect(within(board()).getByRole("button", { name: /Signups well below normal/ })).toHaveAttribute("aria-expanded", "false");
    });

    it("closes this week's settled alerts on the week, and draws no week with nothing in it", () => {
      history.data = {
        rows: [settledRow(1, "2026-07-30T12:00:00.000Z"), settledRow(2, "2026-07-01T12:00:00.000Z")],
        total: 2, offset: 0, limit: 100, hasMore: false, generatedAt: "2026-08-01T12:00:00.000Z",
      };
      const { container, unmount } = renderAlerts([]);
      expect(container.querySelector("[data-alert-week] [data-span=\"settled:1\"]")).toHaveAttribute("data-state", "closed");
      expect(container.querySelector("[data-alert-week] [data-span=\"settled:2\"]")).toBeNull();
      unmount();

      history.data = undefined;
      expect(renderAlerts([]).container.querySelector("[data-alert-week]")).toBeNull();
    });
  });

  /** A snooze that produced no visible row would be a mute with a friendlier
   * name, so the page carries the ledger of what was silenced. */
  describe("Snoozed — the honest half of a snooze", () => {
    function snoozed(overrides: Partial<SnoozedItem> = {}): SnoozedItem {
      return {
        ...alert({ id: 9, message: "Signups well below normal" }),
        snoozeUntil: "2026-08-04T12:00:00.000Z",
        ...overrides,
      };
    }

    it("lists a parked condition with its count, its date and an Unsnooze", () => {
      const { container } = renderAlerts([], "/alerts", [snoozed()]);
      const section = container.querySelector("[data-snoozed-alerts]")!;

      expect(section.textContent).toContain("Snoozed");
      expect(section.textContent).toContain("1 parked");
      expect(section.textContent).toContain("Meadow Board");
      expect(section.textContent).toContain("Signups well below normal");
      expect(section.querySelector('[data-snooze-state="active"]')).not.toBeNull();
      expect(section.textContent).toContain("Aug 4, 2026");
      expect(section.textContent).toContain("Last known");
      expect(section.textContent).toContain("first detected");
      expect(section.querySelector("button button")).toBeNull();

      // Unsnooze is the one verb this row has, inside the row.
      expect(screen.queryByRole("button", { name: "Unsnooze alert" })).toBeNull();
      const row = openRow(/Signups well below normal/);
      expect(
        within(row).getByRole("button", { name: "Unsnooze alert" }),
      ).toBeInTheDocument();
      expect(within(row).queryByRole("button", { name: "Alert verification details" })).toBeNull();
    });

    it("stays out of the open count and the severity split", () => {
      const { container } = renderAlerts([], "/alerts", [
        snoozed({ severity: "error" }),
      ]);
      // The answer counts what needs attention; a parked row must not be in it.
      expect(answer(container)).toBe("No open alerts");
    });

    /** Snooze is offered on every open row of the asset page, info and
     * milestone included, so this ledger must carry them too. */
    it("lists a parked info row the open list above it could never carry", () => {
      const { container } = renderAlerts([], "/alerts", [
        snoozed({
          id: 11,
          severity: "info",
          kind: "milestone",
          message: "1,000th signup",
        }),
      ]);
      const section = container.querySelector("[data-snoozed-alerts]")!;
      expect(section.textContent).toContain("1,000th signup");

      // A parked row wears the parked mark whatever its severity, and says so
      // to a screen reader.
      const row = within(section as HTMLElement).getByRole("button", {
        name: /1,000th signup/,
      });
      expect(row.querySelector('[data-alert-mark="parked"]')).not.toBeNull();
      expect(row).toHaveAccessibleName(/^Snoozed:/);

      expect(answer(container)).toBe("No open alerts");
    });

    it("is absent entirely when nothing is parked", () => {
      const { container } = renderAlerts([alert()]);
      expect(container.querySelector("[data-snoozed-alerts]")).toBeNull();
    });

    it("survives a filter that hides every open row — a ledger a dropdown can shorten is one that can hide the row it was set to hide", () => {
      const { container } = renderAlerts([alert()], "/alerts?severity=error", [
        snoozed(),
      ]);
      expect(screen.getByText("No open alerts match these filters")).toBeInTheDocument();
      expect(container.querySelector("[data-snoozed-alerts]")).not.toBeNull();
    });
  });
});
