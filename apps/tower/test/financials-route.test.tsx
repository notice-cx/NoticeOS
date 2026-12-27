import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "./render";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DomainOrder,
  type DomainSchedule,
  type FinancialsPayload,
  type RecurringCost,
} from "@shared/financials";
import type { UnreadRevenue } from "@shared/revenue-coverage";

// The month is a URL, the page opens on the latest one holding rows, and the
// header says so when that is not this month.

const state = vi.hoisted(() => ({
  data: undefined as FinancialsPayload | undefined,
  /** What the read failed with, when it failed. */
  error: null as unknown,
  /** Every period the route asked the hook for, in order. */
  asked: [] as (string | null | undefined)[],
  /** The shown payload is the previous month's, kept while the asked month loads. */
  placeholder: false,
  fetching: false,
  updatedAt: Date.parse("2026-09-04T12:01:00.000Z"),
  refetch: vi.fn(async () => ({})),
  realQuery: false,
}));

// Sonner is mocked rather than mounted: the Undo is a callback, and calling it
// directly is what proves the second write's shape.
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

vi.mock("@/hooks/useFinancials", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useFinancials")>();
  return {
    useFinancials: (period?: string | null) => {
      if (state.realQuery) return actual.useFinancials(period);
      state.asked.push(period);
      return {
        data: state.data,
        isPending: false,
        isError: state.error !== null,
        error: state.error,
        isPlaceholderData: state.placeholder,
        isFetching: state.fetching,
        dataUpdatedAt: state.updatedAt,
        refetch: state.refetch,
      };
    },
  };
});

// How many sites the installation has (the sidebar's read): unknown unless a
// case says, which leaves the page to count the month's rows.
const wall = vi.hoisted(() => ({ sites: null as number | null, data: null as unknown }));
vi.mock("@/hooks/useWall", () => ({
  useWall: () => ({
    data: wall.data ?? (wall.sites === null ? undefined : { assets: Array.from({ length: wall.sites }, (_, index) => ({ id: `site-${index}` })) }),
    isPending: wall.sites === null && wall.data === null,
    isError: false,
  }),
}));

import { FinancialsPeriodError, fetchFinancials } from "@/lib/api";
import { AssetsRoute } from "@/routes/AssetsRoute";
import FinancialsRoute from "@/routes/FinancialsRoute";

function payload(overrides: Partial<FinancialsPayload> = {}): FinancialsPayload {
  return {
    generatedAt: "2026-09-04T12:00:00.000Z",
    period: "2026-08",
    periods: ["2026-06", "2026-07", "2026-08"],
    periodIsCurrent: false,
    currentPeriod: "2026-09",
    months: [
      {
        period: "2026-08",
        booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
        estimated: { currency: 'USD', revenue: 440.94, cost: 200, net: 240.94 },
        total: { currency: 'USD', revenue: 440.94, cost: 200, net: 240.94 },
      },
    ],
    properties: [
      {
        asset: "meadow.example",
        displayName: "Meadow Board",
        isOs: false,
        revenueReported: true,
        figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 },
        months: [
          { period: "2026-06", figure: { currency: 'USD', revenue: 100, cost: 3.05, net: 96.95 } },
          { period: "2026-07", figure: { currency: 'USD', revenue: 200, cost: 3.05, net: 196.95 } },
          { period: "2026-08", figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 } },
        ],
      },
    ],
    overhead: { currency: 'USD', revenue: 0, cost: 200, net: -200 },
    costLines: [
      { currency: 'USD',
        family: "inference",
        provenance: "stated",
        source: "recurring:claude-code",
        amount: 200,
        rows: 1,
      },
    ],
    domains: [],
    recurringCosts: [],
    domainOrders: [],
    empty: false,
    ...overrides,
  };
}

/** The URL the page is actually on, so a selection can be proved to be a link
 * rather than component state. */
function Location() {
  return <span data-testid="search">{useLocation().search}</span>;
}

/** The page as it renders when the read was refused: no payload, an error
 * carrying the months that do exist. */
function renderRefusal(error: unknown, entry: string) {
  state.error = error;
  return renderPage(undefined, entry);
}

/** The client the page's own writes invalidate through — held so a test can
 * watch the financials read being thrown away after a save. */
let client: QueryClient;

function renderPage(data: FinancialsPayload | undefined, entry = "/financials") {
  state.data = data;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <FinancialsRoute />
        <Location />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const picker = () => screen.getByRole("combobox", { name: "Accounting period" });

it('shows a negative estimated adjustment alongside confirmed revenue', () => {
  const { container } = renderPage(payload({ months: [{ period: '2026-08',
    booked: { currency: 'USD', revenue: 100, cost: 0, net: 100 },
    estimated: { currency: 'USD', revenue: -10, cost: 0, net: -10 },
    total: { currency: 'USD', revenue: 90, cost: 0, net: 90 },
  }] }));
  expect(container.querySelector('[data-money-confirmed]')).toHaveTextContent('$100 confirmed revenue');
  expect(container.querySelector('[data-money-confirmed]')).toHaveTextContent('-$10 estimated revenue');
  expect(container.querySelector('[data-money-net] dd')).toHaveTextContent('+$90');
});

it('shows daily portfolio coverage before asset contributions and keeps monthly costs outside its bars', () => {
  const { container } = renderPage(payload({ dailyRevenue: {
    from: '2026-08-01', to: '2026-08-31', reportedThrough: '2026-08-31',
    days: [{ date: '2026-08-31', amountMinor: 1234 }],
    sources: [{ asset: 'meadow.example', displayName: 'Meadow Board', since: '2026-04-01' }, { asset: 'northwind.example', displayName: 'Northwind', since: '2026-08-10' }],
    coverage: [{ date: '2026-08-31', reported: 1, missingAssets: ['northwind.example'] }],
  } }));
  openPanel('days');
  const daily = screen.getByRole('region', { name: 'Daily revenue' });
  expect(daily).toHaveTextContent('Aug 1, 2026 – Aug 31, 2026');
  expect(daily.querySelector('[data-legend-partial]')).toHaveTextContent('1 partial day');
  expect(daily.querySelector('[data-hero-bar][data-partial]')).not.toBeNull();
  expect(daily).not.toHaveTextContent('partial reports');
  expect(daily.querySelector('[data-hero-bar]')).toHaveAttribute('data-value', '12.34');
  expect(daily).not.toHaveTextContent('$200.00');
  const nom = daily.querySelector('[data-source-coverage-asset="northwind.example"]')!;
  expect(nom).toHaveTextContent(/Northwind\s*0\/1 days/);
  expect(nom.querySelector('.text-warn')).toHaveTextContent('0/1 days');
  expect(daily.querySelector('[data-source-coverage-asset="meadow.example"] .text-warn')).toBeNull();
  expect(within(daily).getByRole('link', { name: /Northwind/ })).toHaveAttribute('href', '/assets/northwind.example/financials');
  expect(container.querySelector('[data-panel="months"] [data-hero-chart]')).toBeNull();
});

/* A source's count runs from its first report, so a site that joined
   mid-window is measured on the days it owed, not on the whole month. */
it('counts each source against the days since it first reported', () => {
  renderPage(payload({ dailyRevenue: {
    from: '2026-09-01', to: '2026-09-03', reportedThrough: '2026-09-03',
    days: [{ date: '2026-09-01', amountMinor: 700 }, { date: '2026-09-02', amountMinor: 700 }, { date: '2026-09-03', amountMinor: 740 }],
    sources: [{ asset: 'meadow.example', displayName: 'Meadow Board', since: '2026-04-01' }, { asset: 'northwind.example', displayName: 'Northwind', since: '2026-09-02' }],
    coverage: [
      { date: '2026-09-01', reported: 1, missingAssets: [] },
      { date: '2026-09-02', reported: 1, missingAssets: ['northwind.example'] },
      { date: '2026-09-03', reported: 2, missingAssets: [] },
    ],
  } }));
  openPanel('days');
  const daily = screen.getByRole('region', { name: 'Daily revenue' });
  expect(daily.querySelector('[data-source-coverage-asset="meadow.example"]')).toHaveTextContent(/Meadow Board\s*3\/3 days/);
  expect(daily.querySelector('[data-source-coverage-asset="northwind.example"]')).toHaveTextContent(/Northwind\s*1\/2 days/);
  expect(daily.querySelector('[data-legend-partial]')).toHaveTextContent('1 partial day');
});

it('shows only the missing asset as short when two assets share a display name', () => {
  renderPage(payload({ dailyRevenue: {
    from: '2026-09-01', to: '2026-09-02', reportedThrough: '2026-09-02',
    days: [{ date: '2026-09-01', amountMinor: 1200 }, { date: '2026-09-02', amountMinor: 700 }],
    sources: [
      { asset: 'first.example', displayName: 'Blog', since: '2026-09-01' },
      { asset: 'second.example', displayName: 'Blog', since: '2026-09-01' },
    ],
    coverage: [
      { date: '2026-09-01', reported: 2, missingAssets: [] },
      { date: '2026-09-02', reported: 1, missingAssets: ['second.example'] },
    ],
  } }));
  openPanel('days');
  const daily = screen.getByRole('region', { name: 'Daily revenue' });
  const first = daily.querySelector<HTMLLIElement>('[data-source-coverage-asset="first.example"]')!;
  const second = daily.querySelector<HTMLLIElement>('[data-source-coverage-asset="second.example"]')!;
  expect(first).toHaveTextContent(/Blog\s*2\/2 days/);
  expect(first.querySelector('.text-warn')).toBeNull();
  expect(second).toHaveTextContent(/Blog\s*1\/2 days/);
  expect(second.querySelector('.text-warn')).toHaveTextContent('1/2 days');
  expect(within(second).getByRole('link', { name: /Blog/ })).toHaveAttribute('href', '/assets/second.example/financials');
  fireEvent.keyDown(within(daily).getByRole('group', { name: 'Explore Estimated ad revenue values' }), { key: 'End' });
  expect(within(daily).getByRole('status')).toHaveTextContent('Missing: Blog');
  expect(within(daily).getByRole('status')).not.toHaveTextContent('second.example');
});

/** The config write lane, stubbed. A GET is the deployment's writability
 * answer; anything else is a changeset, recorded so a case can assert the
 * exact ops it sent. */
interface LaneCall {
  method: string;
  body: { ops: unknown[]; slug?: string } | null;
}

function stubLane(
  writable: { writable: boolean; reason: string | null } = { writable: true, reason: null },
  reply: { status: number; body: unknown } = { status: 200, body: { applied: 1, archive: null, commit: null } },
  /** The assets the integration matrix answers with, the picker behind the
   * Asset column. Undefined leaves that read unanswered. */
  assets?: string[],
): LaneCall[] {
  const calls: LaneCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && String(input).includes("/api/integrations")) {
        return new Response(
          JSON.stringify({
            assets: (assets ?? []).map((id) => ({ id, displayName: id, isOs: false })),
            catalog: [],
            derivedLanes: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET") {
        return new Response(JSON.stringify(writable), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      calls.push({
        method,
        body: init?.body === undefined ? null : JSON.parse(String(init.body)),
      });
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

beforeEach(() => {
  toasts.success.mockReset();
  toasts.error.mockReset();
  state.refetch.mockReset();
});

afterEach(() => {
  window.localStorage.clear();
  state.data = undefined;
  state.error = null;
  state.asked = [];
  state.placeholder = false;
  state.fetching = false;
  state.updatedAt = Date.parse("2026-09-04T12:01:00.000Z");
  state.realQuery = false;
  client?.clear();
  wall.sites = null;
  wall.data = null;
  vi.unstubAllGlobals();
});

describe("/financials — picking a period", () => {
  it("switches Portfolio tabs by keyboard and keeps a bookmarked month in history", async () => {
    function Back() {
      const navigate = useNavigate();
      return <button onClick={() => void navigate(-1)}>Back</button>;
    }

    stubLane();
    state.data = payload({ period: "2026-07" });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/financials?period=2026-07"]}>
          <Routes>
            <Route path="/financials" element={<FinancialsRoute />} />
            <Route path="/assets" element={<AssetsRoute />} />
          </Routes>
          <Back />
          <Location />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const money = screen.getByRole("tab", { name: "Money", selected: true });
    const assets = screen.getByRole("tab", { name: "Products", selected: false });
    expect(picker()).toHaveValue("2026-07");
    expect(screen.getByRole("tabpanel", { name: "Money" })).toBeVisible();
    money.focus();
    fireEvent.keyDown(money, { key: "ArrowLeft" });
    expect(assets).toHaveFocus();
    expect(money).toHaveAttribute("aria-selected", "true");

    const reads = state.asked.length;
    fireEvent.keyDown(assets, { key: " " });
    expect(await screen.findByRole("tabpanel", { name: "Products" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Add a product" })).toBeEnabled();
    expect(screen.queryByRole("combobox", { name: "Accounting period" })).toBeNull();
    expect(state.asked).toHaveLength(reads);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("tabpanel", { name: "Money" })).toBeVisible();
    expect(screen.getByTestId("search")).toHaveTextContent("?period=2026-07");
    expect(state.asked.at(-1)).toBe("2026-07");
  });

  it("offers every month the ledger holds, named in full, newest first", () => {
    renderPage(payload());

    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["August 2026", "July 2026", "June 2026"]);
    expect(picker()).toHaveValue("2026-08");
  });

  it("asks the store for the month in the URL", () => {
    renderPage(payload({ period: "2026-07" }), "/financials?period=2026-07");

    expect(state.asked.at(-1)).toBe("2026-07");
    expect(picker()).toHaveValue("2026-07");
  });

  it("keeps the shown month whole, dimmed and marked, while the next month loads", () => {
    state.placeholder = true;
    try {
      const { container } = renderPage(payload({ period: "2026-08" }), "/financials?period=2026-07");
      expect(screen.queryByText("Loading the ledger…")).toBeNull();
      // The figures and the selector both still say August.
      expect(picker()).toHaveValue("2026-08");
      expect(container.querySelector("[data-period-loading=\"2026-07\"]")).toHaveTextContent("Loading July 2026");
      expect(container.querySelector('[aria-busy="true"] [data-money-ledger]')).not.toBeNull();
    } finally {
      state.placeholder = false;
    }
  });

  it("asks for nothing in particular when the URL names no month", () => {
    renderPage(payload());
    expect(state.asked.at(-1)).toBeNull();
  });

  // A month has to be a link: "open financials, then change the dropdown to
  // June" is not something you can send.
  it("puts a chosen month in the URL and asks the store for it", () => {
    renderPage(payload());

    fireEvent.change(picker(), { target: { value: "2026-06" } });

    expect(screen.getByTestId("search")).toHaveTextContent("?period=2026-06");
    expect(state.asked.at(-1)).toBe("2026-06");
  });
});

describe("/financials — saying which month it is showing", () => {
  it("answers the page's question instead of asking it, on every month", () => {
    const { container } = renderPage(payload());
    expect(container.querySelector("[data-money-answer] h2")).toHaveTextContent(/^August 2026$/u);
    expect(container.querySelector("[data-money-net] dd")?.textContent).toMatch(/^[+−-]?\$/u);
    expect(container.querySelector("[data-period-fallback]")).toBeNull();
  });

  it("still lets a mid-history month be chosen, and shows it in the selector", () => {
    renderPage(payload({ period: "2026-06" }), "/financials?period=2026-06");
    expect(picker()).toHaveValue("2026-06");
  });
});

describe("/financials — a month the ledger cannot answer", () => {
  const banking: NonNullable<FinancialsPayload['banking']> = {
    state: 'recorded', observedAt: '2026-11-05T12:00:00Z', snapshot: {
      currency: 'USD', windowStart: '2026-10-01T12:00:00Z', windowEnd: '2026-11-05T12:00:00Z',
      accounts: [], transactions: [],
    },
  };
  const refusal = (
    code: "period_not_found" | "period_malformed",
    status: number,
    periods = ["2026-06", "2026-07", "2026-08"],
  ) => new FinancialsPeriodError(code, status, periods);

  it('shows current bank data supplied by a direct missing-period response', () => {
    renderRefusal(new FinancialsPeriodError('period_not_found', 404, ['2026-08'], banking), '/financials?period=2020-01');
    expect(screen.getByText('Nothing recorded for January 2020')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Mercury banking' })).toHaveTextContent('No deposit accounts returned.');
  });

  it('keeps cached banking when an older server refuses the selected month without banking', () => {
    state.error = refusal('period_not_found', 404);
    renderPage(payload({ banking }), '/financials?period=2020-01');
    expect(screen.getByText('Nothing recorded for January 2020')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Mercury banking' })).toBeInTheDocument();
  });

  it("names the month it could not find instead of blaming the ledger", () => {
    const { container } = renderRefusal(
      refusal("period_not_found", 404),
      "/financials?period=2020-01",
    );

    expect(screen.getByText("Nothing recorded for January 2020")).toBeInTheDocument();
    expect(screen.queryByText("The ledger could not be read")).toBeNull();
    expect(container.querySelector("[data-period-missing]")).toHaveAttribute(
      "data-period-missing",
      "2020-01",
    );
  });

  it("offers every month the ledger holds as a link, newest first", () => {
    renderRefusal(refusal("period_not_found", 404), "/financials?period=2020-01");

    const links = screen.getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "August 2026",
      "July 2026",
      "June 2026",
    ]);
    expect(links[0]).toHaveAttribute("href", "/financials");
    expect(links[1]).toHaveAttribute("href", "/financials?period=2026-07");
  });

  it("keeps the selector, valued at the month that is not there", () => {
    renderRefusal(refusal("period_not_found", 404), "/financials?period=2020-01");

    // The selector's value is the requested month rather than a real one, so
    // picking any real month is a change the control actually fires.
    expect(picker()).toHaveValue("2020-01");
    fireEvent.change(picker(), { target: { value: "2026-07" } });
    expect(screen.getByTestId("search")).toHaveTextContent("?period=2026-07");
  });

  it("answers a value that is not a month at all the same way, quoted", () => {
    renderRefusal(refusal("period_malformed", 400), "/financials?period=last-quarter");

    expect(
      screen.getByText("Nothing recorded for “last-quarter”"),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("link")).toHaveLength(3);
    expect(picker()).toHaveValue("last-quarter");
  });

  it("answers with the first-run step when the ledger holds no month", () => {
    renderRefusal(refusal("period_not_found", 404, []), "/financials?period=2020-01");

    expect(screen.getByText("No money recorded yet")).toBeInTheDocument();
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Connect a revenue source →" })).toHaveAttribute(
      "href",
      "/integrations",
    );
    expect(screen.queryByRole("combobox", { name: "Accounting period" })).toBeNull();
  });

  /** A read that failed for any other reason is still a broken ledger. */
  it("still shows the ledger error for a failure that is not about the month", () => {
    renderRefusal(new Error("GET /api/financials failed: 500"), "/financials");

    expect(screen.getByText("The ledger could not be read")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.queryByText(/Last successful read/)).toBeNull();
    expect(screen.queryByText(/Nothing recorded for/)).toBeNull();
  });

  it("keeps the last-good figures when a later refresh fails", () => {
    state.error = new Error("GET /api/financials failed: 500");
    const { container } = renderPage(payload());

    expect(container.querySelector("[data-money-answer]")).not.toBeNull();
    expect(screen.queryByText("The ledger could not be read")).toBeNull();
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Refresh failed");
    expect(status).toHaveTextContent("Showing August 2026");
    expect(status.querySelector("time")).toHaveAttribute("datetime", "2026-09-04T12:01:00.000Z");
    expect(picker()).toHaveValue("2026-08");
  });
});

describe("Money read status", () => {
  it("does not call a pending refresh a failed refresh", () => {
    state.fetching = true;
    renderPage(payload());
    expect(screen.queryByText("Refresh failed")).toBeNull();
    expect(picker()).toHaveValue("2026-08");
  });

  it("never gives a month-switch placeholder the new month or a failed-refresh status", () => {
    state.fetching = true;
    state.placeholder = true;
    state.updatedAt = 0;
    const { container } = renderPage(payload(), "/financials?period=2026-07");
    expect(screen.queryByText("Refresh failed")).toBeNull();
    expect(screen.queryByText(/Last successful read/)).toBeNull();
    expect(picker()).toHaveValue("2026-08");
    expect(screen.getByRole("status")).toHaveTextContent("Loading July 2026");
    expect(container.querySelector('[aria-busy="true"] [data-money-ledger]')).not.toBeNull();
  });

  it("keeps missing-month recovery distinct even with cached figures", () => {
    state.error = new FinancialsPeriodError("period_not_found", 404, ["2026-07"]);
    renderPage(payload(), "/financials?period=2026-08");
    expect(screen.getByText("Nothing recorded for August 2026")).toBeInTheDocument();
    expect(screen.queryByText("Refresh failed")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("link", { name: "July 2026" })).toHaveAttribute("href", "/financials");
  });

  it("does not invent a successful timestamp when none is available", () => {
    state.error = new Error("offline");
    state.updatedAt = 0;
    renderPage(payload());
    expect(screen.getByRole("status")).toHaveTextContent("Last successful read time unavailable");
    expect(screen.getByRole("status").querySelector("time")).toBeNull();
  });

  it("guards same-turn retry clicks before the query observer rerenders", async () => {
    state.error = new Error("offline");
    let finish!: () => void;
    state.refetch.mockImplementation(() => new Promise((resolve) => { finish = () => resolve({}); }));
    renderPage(payload());
    const retry = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(state.refetch).toHaveBeenCalledExactlyOnceWith({ cancelRefetch: false });
    await act(async () => finish());
  });

  it("keeps a retry disabled while the query is fetching", () => {
    state.error = new Error("offline");
    state.fetching = true;
    renderPage(payload());
    const retry = screen.getByRole("button", { name: "Retrying…" });
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(state.refetch).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("Refresh failed");
  });

  it("drives the real query through success, pending refresh, failure, retry and recovery", async () => {
    state.realQuery = true;
    const initial = payload();
    let settleRefresh!: (response: Response) => void;
    let settleRetry!: (response: Response) => void;
    const read = vi.fn()
      .mockResolvedValueOnce(Response.json(initial))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { settleRefresh = resolve; }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { settleRetry = resolve; }));
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => String(input).startsWith("/api/financials")
      ? read(input) : Promise.resolve(Response.json({ integrations: [], icons: {} }))));
    const { container } = renderPage(undefined, "/financials?period=2026-08");
    await waitFor(() => expect(container.querySelector("[data-money-answer]")).not.toBeNull());
    const query = client.getQueryCache().find({ queryKey: ["financials", "2026-08"] })!;
    // Drive one final failure without spending the production backoff delay.
    query.setOptions({ ...query.options, retry: false });
    const successfulAt = query.state.dataUpdatedAt;
    let refreshing!: Promise<void>;
    act(() => { refreshing = client.refetchQueries({ queryKey: ["financials", "2026-08"] }); });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    const figures = container.querySelector("[data-money-answer]")!.textContent;
    expect(screen.queryByText("Refresh failed")).toBeNull();
    await act(async () => { settleRefresh(Response.json({ error: "unavailable" }, { status: 503 })); await refreshing; });
    await waitFor(() => expect(screen.getByText("Refresh failed")).toBeInTheDocument());
    expect(query.state.errorUpdatedAt).toBeGreaterThanOrEqual(successfulAt);
    expect(screen.getByRole("status").querySelector("time")).toHaveAttribute("datetime", new Date(successfulAt).toISOString());
    expect(container.querySelector("[data-money-answer]")!.textContent).toBe(figures);
    expect(picker()).toHaveValue("2026-08");
    expect(screen.getByTestId("search")).toHaveTextContent("?period=2026-08");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retrying…" })).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "Retrying…" }));
    expect(read).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("status").querySelector("time")).toHaveAttribute("datetime", new Date(successfulAt).toISOString());
    await act(async () => settleRetry(Response.json(initial)));
    await waitFor(() => expect(screen.queryByText("Refresh failed")).toBeNull());
    expect(container.querySelector("[data-money-answer]")!.textContent).toBe(figures);
    expect(picker()).toHaveValue("2026-08");
    expect(read).toHaveBeenCalledTimes(3);
  });
});

// The refusal has to reach the page carrying the months.
describe("fetchFinancials — a refusal keeps the months", () => {
  const refusalResponse = (body: unknown, status: number) =>
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body, { status })));

  it.each([[404, 'period_not_found'], [400, 'period_malformed']] as const)('retains current bank data on a %s refusal', async (status, code) => {
    const banking = { state: 'awaiting', observedAt: null, snapshot: null };
    refusalResponse({ error: code, periods: ['2026-08'], banking }, status);
    const error = await fetchFinancials('2020-01').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(FinancialsPeriodError);
    expect((error as FinancialsPeriodError).banking).toEqual(banking);
  });

  it("turns 404 period_not_found into an error carrying the periods", async () => {
    refusalResponse({ error: "period_not_found", periods: ["2026-07", "2026-08"] }, 404);

    const error = await fetchFinancials("2020-01").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(FinancialsPeriodError);
    expect((error as FinancialsPeriodError).periods).toEqual(["2026-07", "2026-08"]);
    expect((error as FinancialsPeriodError).status).toBe(404);
  });

  it("does the same for the 400 a malformed month gets", async () => {
    refusalResponse({ error: "period_malformed", periods: ["2026-08"] }, 400);

    const error = await fetchFinancials("last-quarter").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(FinancialsPeriodError);
    expect((error as FinancialsPeriodError).periods).toEqual(["2026-08"]);
  });

  it("leaves every other failure a plain error", async () => {
    refusalResponse({ error: "financials_assembly_failed" }, 500);

    const error = await fetchFinancials("2026-08").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(FinancialsPeriodError);
  });
});

describe("/financials — what the selector does not touch", () => {
  it("keeps the month-by-month table on the whole ledger", () => {
    renderPage(
      payload({
        period: "2026-08",
        months: [
          {
            period: "2026-07",
            booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
            estimated: { currency: 'USD', revenue: 200, cost: 0, net: 200 },
            total: { currency: 'USD', revenue: 200, cost: 0, net: 200 },
          },
          {
            period: "2026-08",
            booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
            estimated: { currency: 'USD', revenue: 440.94, cost: 200, net: 240.94 },
            total: { currency: 'USD', revenue: 440.94, cost: 200, net: 240.94 },
          },
        ],
      }),
    );

    // Both months, in calendar order: the trajectory is the one block about
    // the ledger rather than the chosen period.
    const months = openPanel("months");
    expect(within(months).getByText("2026-07")).toBeInTheDocument();
    expect(within(months).getByText("2026-08")).toBeInTheDocument();
  });

  it("offers no selector when there is nothing to account for", () => {
    stubLane();
    renderPage(payload({ periods: [], months: [], empty: true }));

    expect(screen.getByText("No money recorded yet")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Accounting period" })).toBeNull();
  });

  /* Revenue is connected on another page, so it is a link; costs are declared
     on this one, so the registers are open in place. */
  it("offers the revenue link and opens the cost registers on a first run", () => {
    stubLane();
    const { container } = renderPage(
      withCosts({ periods: [], months: [], properties: [], costLines: [], empty: true }),
    );

    expect(screen.getByRole("link", { name: "Connect a revenue source →" })).toHaveAttribute(
      "href",
      "/integrations",
    );
    const costs = container.querySelector('[data-panel="costs"]')!;
    expect(costs).toHaveAttribute("data-panel-open");
    expect(costs.querySelector('[data-collection-editor="recurring-costs"]')).not.toBeNull();
    expect(container.querySelector("[data-money-answer]")).toBeNull();
  });
});

// Every block answers its question with a shape before a sentence: the
// trajectory as bars around a visible zero, each asset's slice of the month's
// revenue as a proportion, and where a cost figure came from as a glyph.

describe("/financials — the first screen answers the whole question", () => {
  const threeMonths = () =>
    payload({
      months: [
        {
          period: "2026-06",
          booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
          estimated: { currency: 'USD', revenue: 0, cost: 224.42, net: -224.42 },
          total: { currency: 'USD', revenue: 0, cost: 224.42, net: -224.42 },
        },
        {
          period: "2026-07",
          booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
          estimated: { currency: 'USD', revenue: 40, cost: 190, net: -150 },
          total: { currency: 'USD', revenue: 40, cost: 190, net: -150 },
        },
        {
          period: "2026-08",
          booked: { currency: 'USD', revenue: 300, cost: 0, net: 300 },
          estimated: { currency: 'USD', revenue: 140.94, cost: 200, net: -59.06 },
          total: { currency: 'USD', revenue: 440.94, cost: 200, net: 240.94 },
        },
      ],
    });

  /** The audit measures the first screen against a block the page names, so
   * the mark is part of the contract, not styling. The months are drawn on the
   * first screen; their figures one cell at a time are a disclosure. */
  it("declares the month as its hero, draws the months, and keeps the month table in its disclosure", () => {
    const { container } = renderPage(threeMonths());

    const hero = container.querySelector("[data-surface-hero]")!;
    expect(hero).not.toBeNull();
    expect(hero).toHaveAttribute("data-money-answer");
    expect(hero.querySelector("[data-hero-chart]")).toBeNull();
    expect(container.querySelector("[data-money-months] [data-hero-chart]")).not.toBeNull();
    expect(container.querySelector('[data-panel="months"] table')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Every month/ }));
    expect(container.querySelector('[data-panel="months"] table')).not.toBeNull();
    // Each row's net to date says which months it covers.
    expect(container.querySelector('[data-panel="months"] [data-trend-dates]')).toHaveTextContent("Jun '26Aug '26");
  });

  /** One equation: revenue less cost is net, the net its answer, and how much
   * of the month's money has been confirmed under it. */
  it("draws the selected month as revenue − cost = net, with what is confirmed", () => {
    const { container } = renderPage(threeMonths());

    expect(container.querySelector("[data-kpi]")).toBeNull();
    const labels = [...container.querySelectorAll("[data-money-equation] dt")].map((node) => node.textContent);
    expect(labels).toEqual(["Revenue", "Cost", "Net"]);
    expect(container.querySelector("[data-money-revenue] dd")).toHaveTextContent("$441");
    expect(container.querySelector("[data-money-cost] dd")).toHaveTextContent("$200");
    expect(container.querySelector("[data-money-net] dd")).toHaveTextContent("+$241");
    expect(container.querySelector("[data-money-equation]")).toHaveTextContent("Revenue$441−Cost$200=Net+$241");
    const split = container.querySelector("[data-money-confirmed]");
    expect(split).toHaveTextContent("$300 confirmed revenue");
    expect(split).toHaveTextContent("$141 estimated revenue");
    expect(split).toHaveTextContent("$200 estimated cost");
  });

  it("says a cost nobody recorded is none recorded, never $0, and the net is revenue only", () => {
    const { container } = renderPage(payload({ costLines: [], months: [{ period: '2026-08',
      booked: { currency: 'USD', revenue: 90, cost: 0, net: 90 },
      estimated: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
      total: { currency: 'USD', revenue: 90, cost: 0, net: 90 },
    }] }));
    expect(container.querySelector("[data-money-cost] dd")).toHaveTextContent("none recorded");
    expect(container.querySelector("[data-money-cost] dd")).not.toHaveTextContent("$0");
    expect(container.querySelector("[data-money-net]")).toHaveTextContent("revenue only");
    expect(container.querySelector("[data-cost-composition]")).toBeNull();
  });

  it("stacks revenue sources, draws costs below zero and lets a reader hide a source", () => {
    const data = threeMonths();
    const august = data.months.at(-1)!;
    august.sourceLines = [
      { kind: "revenue", family: "ads", source: "mediavine-journey", label: "Mediavine Journey", currency: "USD", amount: 300 },
      { kind: "revenue", family: "subs", source: "stripe", label: "Stripe", currency: "USD", amount: 140.94 },
      { kind: "cost", family: "hosting", source: "Hosting", label: null, currency: "USD", amount: 200 },
    ];
    const { container } = renderPage(data);
    const chart = container.querySelector<HTMLElement>("[data-money-months] [data-hero-chart]")!;
    const bar = (name: string) => chart.querySelector(`[data-date="2026-08"][data-hero-bar="${name}"]`)!;
    const ads = bar("Mediavine Journey");
    const stripe = bar("Stripe");
    const cost = bar("Hosting");
    expect(ads.getAttribute("x")).toEqual(stripe.getAttribute("x"));
    expect(ads.getAttribute("x")).toEqual(cost.getAttribute("x"));
    expect(ads.parentElement?.getAttribute("class")).not.toEqual(stripe.parentElement?.getAttribute("class"));
    const end = (rect: Element) => Number(rect.getAttribute("y")) + Number(rect.getAttribute("height"));
    expect(end(stripe)).toBeCloseTo(Number(ads.getAttribute("y")));
    expect(end(ads)).toBeCloseTo(Number(cost.getAttribute("y")));
    expect(chart.querySelector('[data-date="2026-08"][data-hero-marker="Net"]')).toHaveAttribute("data-value", "240.94");
    expect(chart.querySelector("[data-hero-line]")).toBeNull();

    fireEvent.click(within(chart).getByRole("button", { name: "Stripe" }));
    expect(bar("Stripe")).toBeNull();
    expect(bar("Mediavine Journey")).toHaveAttribute("data-value", "300");
  });

  it("preserves cents in chart point details and data while keeping the axis compact", async () => {
    const { container } = renderPage(threeMonths());
    const chart = container.querySelector("[data-money-months] [data-hero-chart]")! as HTMLElement;
    const axisLabels = [...chart.querySelectorAll("[data-hero-gutter] > span")]
      .map((label) => label.textContent);
    expect(axisLabels).toContain("$0");
    expect(axisLabels.some(label => label?.startsWith("-$"))).toBe(true);
    expect(axisLabels.every(label => !label?.includes("."))).toBe(true);

    fireEvent.focus(within(chart).getByRole("group", {
      name: /^Explore .* values$/,
    }));
    const details = within(chart).getByRole("status");
    for (const value of ["$440.94", "-$200.00", "$240.94"]) {
      expect(within(details).getByText(value)).toBeInTheDocument();
    }
    expect(within(details).queryByText("$441")).toBeNull();

    fireEvent.click(within(chart).getByText("View data · 3 months"));
    const table = await within(chart).findByRole("table");
    const august = within(table).getByRole("rowheader", { name: "Aug '26" }).closest("tr")!;
    for (const value of ["$440.94", "-$200.00", "$240.94"]) {
      expect(within(august).getByText(value)).toBeInTheDocument();
    }
    const june = within(table).getByRole("rowheader", { name: "Jun '26" }).closest("tr")!;
    expect(within(june).getAllByRole("cell").slice(0, 3).map(cell => cell.textContent)).toEqual(["-$224.42", "$0.00", "-$224.42"]);
  });

  /** The open month is capped with a hollow point and the strip withholds the
   * month-on-month deltas, because a month four days in is always short. The
   * state is said once, as the header's "Month to date" chip. */
  it("marks the open month provisional and withholds its deltas", () => {
    const { container } = renderPage(
      payload({
        period: "2026-09",
        periods: ["2026-08", "2026-09"],
        periodIsCurrent: true,
        months: [
          {
            period: "2026-08",
            booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
            estimated: { currency: 'USD', revenue: 440.94, cost: 200, net: 240.94 },
            total: { currency: 'USD', revenue: 440.94, cost: 200, net: 240.94 },
          },
          {
            period: "2026-09",
            booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
            estimated: { currency: 'USD', revenue: 12, cost: 6, net: 6 },
            total: { currency: 'USD', revenue: 12, cost: 6, net: 6 },
          },
        ],
      }),
    );

    expect(container.querySelector("[data-money-months] [data-hero-chart]")!).toHaveTextContent("Still counting");
    fireEvent.click(screen.getByRole("button", { name: "About Month by month" }));
    expect(screen.getByRole("tooltip")).toBeVisible();
    expect(container.querySelector("[data-month-to-date]")).toHaveTextContent("Month to date");
    expect(container.querySelector("[data-money-answer] h2")).toHaveTextContent(/so far$/u);
    expect(container.querySelector("[data-money-answer]")!.textContent).not.toMatch(/%/);
    // A month to date against a whole month is always short: no site carries
    // a month-on-month change while its month is open.
    expect(container.querySelector('[data-money-change="month"]')).toBeNull();
    // Measured against August's whole total, with no change figure.
    expect(container.querySelector("[data-money-answer] [data-pace-bar]")).toHaveTextContent("Aug total $441");
    openPanel("months");
    expect(container.querySelector('[data-panel="months"] [data-month-open]')).toHaveTextContent("to date");
  });

  it("says nothing about an open month when the month shown is closed", () => {
    const { container } = renderPage(threeMonths());
    expect(container.querySelector("[data-month-to-date]")).toBeNull();
  });

  /** Everything read one cell at a time is a collapsed panel: the audit
   * measures what a reader sees. The cost lines are the equation's middle
   * term opened up, so they are drawn. */
  it("keeps the month table and the registers closed, and draws the cost lines", () => {
    const { container } = renderPage(threeMonths());

    const panels = [...container.querySelectorAll("[data-panel]")];
    expect(panels.map((panel) => panel.getAttribute("data-panel"))).toEqual([
      "coverage",
      "months",
      "notice",
      "costs",
    ]);
    // Closed means not rendered, not merely hidden: a closed `<details>` still
    // lays its contents out.
    expect(panels.every((panel) => !panel.hasAttribute("data-panel-open"))).toBe(true);
    expect(container.querySelector("[data-collection-editor]")).toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("[data-money-sites]")).not.toBeNull();
    expect(container.querySelector("[data-cost-composition]")).not.toBeNull();

    // The two registers are config files, which is what the audit's opt-out
    // declares: the chip rule is about a view surface printing an owner it
    // cannot act on, not about an editor that writes the file.
    expect(
      container.querySelector('[data-panel="costs"]')!.hasAttribute("data-config-surface"),
    ).toBe(true);
  });

  /** The month's revenue opened up by source, each family named in plain words. */
  it("draws the month's revenue by source, largest first, with each family in words", () => {
    renderPage(payload({ revenueLines: [
      { family: "subs", source: "stripe", label: "Stripe subscriptions", currency: "USD", amount: 138, rows: 1 },
      { family: "ads", source: "mediavine-journey", label: "Mediavine Journey ad revenue", currency: "USD", amount: 290.94, rows: 1 },
      { family: "affiliate", source: null, label: null, currency: "USD", amount: 12, rows: 2 },
    ] }));
    const panel = screen.getByRole("region", { name: "By source" });
    expect(panel).toHaveTextContent("$440.94 in August");
    const lines = [...panel.querySelectorAll("[data-revenue-line]")];
    expect(lines.map((line) => line.getAttribute("data-revenue-line"))).toEqual(["mediavine-journey", "stripe", ""]);
    expect(lines[0]).toHaveTextContent("Mediavine Journey ad revenue");
    expect(lines[0]).toHaveTextContent("$290.94");
    expect(lines[0]).toHaveTextContent("Ads");
    expect(lines[1]).toHaveTextContent("$138.00");
    expect(lines[1]!.querySelector("[data-revenue-family]")).toBeNull();
    // A row booked with no source is named by its family.
    expect(lines[2]).toHaveTextContent("Affiliate");
    expect(lines[2]).toHaveTextContent("×2");
  });

  it("draws no By source panel for a month with no revenue lines", () => {
    const { container } = renderPage(payload({ revenueLines: [] }));
    expect(container.querySelector("[data-revenue-composition]")).toBeNull();
    expect(screen.queryByRole("region", { name: "By source" })).toBeNull();
  });

  it("says so plainly when the ledger holds no month at all", () => {
    const { container } = renderPage(payload({ months: [], periods: [] }));

    expect(container.querySelector("[data-hero-chart]")).toBeNull();
    expect(screen.getByText("No money recorded yet")).toBeInTheDocument();
  });
});

describe("/financials — each asset's slice of the month", () => {
  it("draws every asset's revenue share beside its figure", () => {
    const { container } = renderPage(payload());

    const bar = container.querySelector("[data-revenue-share]");
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute("aria-label")).toBe(
      "Meadow Board earned 100% of the month's revenue",
    );
  });

  /** A share of nothing is not a small share. */
  it("draws no share bar when the period earned nothing", () => {
    const { container } = renderPage(
      payload({
        properties: [
          {
            asset: "meadow.example",
            displayName: "Meadow Board",
            isOs: false,
            revenueReported: true,
            figure: { currency: 'USD', revenue: 0, cost: 3.05, net: -3.05 },
            months: [{ period: "2026-08", figure: { currency: 'USD', revenue: 0, cost: 3.05, net: -3.05 } }],
          },
        ],
        overhead: { currency: 'USD', revenue: 0, cost: 200, net: -200 },
      }),
    );

    expect(container.querySelectorAll("[data-revenue-share]")).toHaveLength(0);
  });

  /** Below `sm` this table is a stack of cards and this link is the only
   * control on each. jsdom has no layout, so the shape is asserted: the box
   * grows and a negative margin of half the growth gives the cell back the
   * height it had. */
  it("gives each asset name a thumb-sized target the cards do not pay for", () => {
    const { container } = renderPage(payload());

    const link = container.querySelector(
      'a[href="/assets/meadow.example/financials"]',
    ) as HTMLElement;
    expect(link).not.toBeNull();
    expect(link.className).toContain("max-sm:min-h-11");
    expect(link.className).toContain("max-sm:inline-flex");
    expect(link.className).toContain("max-sm:-my-3");
    expect(link.className).not.toContain(" inline-flex");
  });

  /** The share bar beside it answers which asset is carrying this month; this
   * answers which one is getting better. */
  it("draws each asset's net month by month, muted and unsmoothed", () => {
    const { container } = renderPage(payload());

    const cell = container.querySelector("[data-property-trend='meadow.example']");
    expect(cell).not.toBeNull();
    const spark = cell!.querySelector("svg")!;
    expect(spark.getAttribute("aria-label")).toBe(
      "Meadow Board net by month, Jun '26 to Aug '26",
    );
    // Net's movement carries no verdict, so the line is `text-muted-foreground`
    // and never the positive/negative scale.
    expect(cell!.querySelector(".text-muted-foreground")).not.toBeNull();
    // The months it covers, printed under it.
    expect(cell!.querySelector("[data-trend-dates]")).toHaveTextContent("Jun '26Aug '26");
    // Three monthly points, drawn as they are: one move and two curved
    // segments, each ending on a month's reading.
    expect(spark.querySelector("[data-chart-line]")!.getAttribute("d")!.match(/[MC]/g)).toHaveLength(3);
  });

  /** The open month is still being counted, so the loudest ink on the line
   * must not read as settled. */
  it("caps a closed month's line solid and the open month's hollow", () => {
    const august = renderPage(payload());
    expect(
      august.container.querySelector("[data-property-trend] [data-chart-dot]")!.getAttribute("data-chart-dot"),
    ).toBe("solid");
    august.unmount();

    const open = renderPage(
      payload({
        period: "2026-09",
        periods: ["2026-06", "2026-07", "2026-08", "2026-09"],
        periodIsCurrent: true,
        months: [
          {
            period: "2026-09",
            booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
            estimated: { currency: 'USD', revenue: 60, cost: 200, net: -140 },
            total: { currency: 'USD', revenue: 60, cost: 200, net: -140 },
          },
        ],
        properties: [
          {
            asset: "meadow.example",
            displayName: "Meadow Board",
            isOs: false,
            revenueReported: true,
            figure: { currency: 'USD', revenue: 60, cost: 3.05, net: 56.95 },
            months: [
              { period: "2026-07", figure: { currency: 'USD', revenue: 200, cost: 3.05, net: 196.95 } },
              { period: "2026-08", figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 } },
              { period: "2026-09", figure: { currency: 'USD', revenue: 60, cost: 3.05, net: 56.95 } },
            ],
          },
        ],
      }),
      "/financials?period=2026-09",
    );

    expect(
      open.container.querySelector("[data-property-trend] [data-chart-dot]")!.getAttribute("data-chart-dot"),
    ).toBe("hollow");
  });

  /** Two points are a slope, not a trend. */
  it("prints a dash, with its reason, for an asset with under three months", () => {
    const { container } = renderPage(
      payload({
        properties: [
          {
            asset: "northwind.example",
            displayName: "Northwind",
            isOs: false,
            revenueReported: true,
            figure: { currency: 'USD', revenue: 0, cost: 9.14, net: -9.14 },
            months: [{ period: "2026-08", figure: { currency: 'USD', revenue: 0, cost: 9.14, net: -9.14 } }],
          },
        ],
      }),
    );

    const cell = container.querySelector("[data-property-trend]");
    expect(cell).toBeNull();
    // The reason opens from a key or a tap, not a hover-only title.
    expect(screen.getByRole("button", { name: "No trend: Needs 3 months of history" })).toHaveTextContent("—");
  });

  /** A sparkline spaces its points by position, so a series carrying only the
   * months that booked something would draw January, June and August as three
   * consecutive months. The payload carries the whole axis with a null in
   * each hole, and the line breaks over them. */
  it("breaks the line over a month the asset booked nothing in", () => {
    const { container } = renderPage(
      payload({
        properties: [
          {
            asset: "meadow.example",
            displayName: "Meadow Board",
            isOs: false,
            revenueReported: true,
            figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 },
            months: [
              { period: "2026-05", figure: { currency: 'USD', revenue: 10, cost: 0, net: 10 } },
              { period: "2026-06", figure: { currency: 'USD', revenue: 100, cost: 0, net: 100 } },
              { period: "2026-07", figure: null },
              { period: "2026-08", figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 } },
            ],
          },
        ],
      }),
    );

    const path = container
      .querySelector("[data-property-trend] svg [data-chart-line]")!
      .getAttribute("d")!;
    // Two runs, not one: a second `M` is the break.
    expect(path.match(/M/g)).toHaveLength(2);
    expect(
      container.querySelector("[data-property-trend] svg")!.getAttribute("aria-label"),
    ).toBe("Meadow Board net by month, May '26 to Aug '26");
  });

  /** The floor counts readings, not positions. */
  it("still dashes when the axis is long but holds under three readings", () => {
    const { container } = renderPage(
      payload({
        properties: [
          {
            asset: "meadow.example",
            displayName: "Meadow Board",
            isOs: false,
            revenueReported: true,
            figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 },
            months: [
              { period: "2026-05", figure: { currency: 'USD', revenue: 10, cost: 0, net: 10 } },
              { period: "2026-06", figure: null },
              { period: "2026-07", figure: null },
              { period: "2026-08", figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 } },
            ],
          },
        ],
      }),
    );

    expect(container.querySelector("[data-property-trend]")).toBeNull();
    // The reason opens from a key or a tap, not a hover-only title.
    expect(screen.getByRole("button", { name: "No trend: Needs 3 months of history" })).toHaveTextContent("—");
  });

  /** The figures in this row are August's; a line running into September
   * under them would be two periods drawn as one unit. */
  it("stops the line at the month the row's figures describe", () => {
    const { container } = renderPage(
      payload({
        period: "2026-07",
        months: [
          {
            period: "2026-07",
            booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
            estimated: { currency: 'USD', revenue: 200, cost: 200, net: 0 },
            total: { currency: 'USD', revenue: 200, cost: 200, net: 0 },
          },
        ],
        properties: [
          {
            asset: "meadow.example",
            displayName: "Meadow Board",
            isOs: false,
            revenueReported: true,
            figure: { currency: 'USD', revenue: 200, cost: 3.05, net: 196.95 },
            months: [
              { period: "2026-05", figure: { currency: 'USD', revenue: 50, cost: 0, net: 50 } },
              { period: "2026-06", figure: { currency: 'USD', revenue: 100, cost: 3.05, net: 96.95 } },
              { period: "2026-07", figure: { currency: 'USD', revenue: 200, cost: 3.05, net: 196.95 } },
              { period: "2026-08", figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 } },
            ],
          },
        ],
      }),
      "/financials?period=2026-07",
    );

    expect(
      container.querySelector("[data-property-trend] svg")!.getAttribute("aria-label"),
    ).toBe("Meadow Board net by month, May '26 to Jul '26");
  });
});

describe("/financials — where a cost figure came from", () => {
  /* The chip is the operator's own word for the kind; the source is the name
     the operator gave the subscription, not the key the row is filed under. */
  it("names each cost's kind and source in plain words, largest first, with nothing behind them", () => {
    stubLane();
    const { container } = renderPage(
      withCosts({
        costLines: [
          { currency: 'USD', family: "inference", provenance: "stated", source: "recurring:claude-code", amount: 200, rows: 1 },
          { currency: 'USD', family: "api", provenance: "metered", source: "metered:dataforseo", amount: 7.83, rows: 2 },
          { currency: 'USD', family: "infra", provenance: "amortized", source: "domains", amount: 12.7, rows: 5 },
          { currency: 'USD', family: "operator", provenance: "unclassified", source: null, amount: 2, rows: 1 },
        ],
      }),
    );
    const panel = container.querySelector<HTMLElement>("[data-cost-composition]")!;

    const types = [...panel.querySelectorAll("[data-cost-type]")].map((cell) => cell.textContent);
    expect(types).toEqual(["Subscription", "Prepaid yearly", "Usage", "No source"]);
    const sources = [...panel.querySelectorAll("[data-cost-source]")].map((cell) => cell.textContent);
    // A line with no source is named by what it is for; its chip says the rest.
    expect(sources).toEqual(["Claude Code (Max)", "Domain orders×5", "DataForSEO×2", "People's time"]);
    expect(within(panel).queryAllByRole("button")).toHaveLength(0);
    expect(panel).toHaveTextContent("$222.53 in August");
    expect(container).not.toHaveTextContent("recurring:claude-code");
  });

  it("names each cost family in words and keeps its id only in the data", () => {
    stubLane();
    const { container } = renderPage(
      withCosts({
        costLines: [
          { currency: 'USD', family: "infra", provenance: "stated", source: "recurring:hosting", amount: 591.64, rows: 5 },
          { currency: 'USD', family: "os-overhead", provenance: "stated", source: "recurring:servers", amount: 199.88, rows: 1 },
          { currency: 'USD', family: "api", provenance: "metered", source: "metered:dataforseo", amount: 7.83, rows: 2 },
          { currency: 'USD', family: "operator", provenance: "stated", source: "recurring:help", amount: 5, rows: 1 },
          { currency: 'USD', family: "inference", provenance: "stated", source: "recurring:claude-code", amount: 2, rows: 1 },
        ],
      }),
    );
    const panel = container.querySelector<HTMLElement>("[data-cost-composition]")!;

    const families = [...panel.querySelectorAll("[data-cost-family]")];
    expect(families.map((cell) => cell.textContent)).toEqual([
      "Hosting and infrastructure", "Running Notice", "Search data", "People's time", "Model usage",
    ]);
    expect(families.map((cell) => cell.getAttribute("data-cost-family"))).toEqual(["infra", "os-overhead", "api", "operator", "inference"]);
    expect([...panel.querySelectorAll("[data-cost-line-family]")].map((line) => line.getAttribute("data-cost-line-family")))
      .toEqual(["infra", "os-overhead", "api", "operator", "inference"]);
    for (const id of ["infra", "os-overhead"]) expect(panel.textContent).not.toMatch(new RegExp(`\\b${id}\\b`));
  });
});

// The Costs section is the two cost registers, editable through the same
// write lane a knob uses: one changeset per action, each carrying its exact
// inverse, and a row the schema refuses never becoming a request. The lane is
// stubbed: what is asserted is the shape of what the page asked for.

const RECURRING: RecurringCost[] = [
  {
    id: "claude-code",
    label: "Claude Code (Max)",
    asset: "root-os",
    family: "inference",
    amountUsdPerMonth: 200,
    from: "2026-06",
    note: "Portfolio overhead.",
  },
  // Closed before the shown month, so the run-rate strip can be proved to read
  // each row's term rather than merely counting rows.
  {
    id: "old-plan",
    label: "Retired plan",
    asset: "meadow.example",
    family: "infra",
    amountUsdPerMonth: 99,
    from: "2026-01",
    to: "2026-05",
  },
];

const ORDERS: DomainOrder[] = [
  {
    domain: "meadow.example",
    asset: "meadow.example",
    kind: "registration",
    paidUsd: 4.63,
    paidOn: "2026-03-18",
  },
];

const SCHEDULE: DomainSchedule[] = [
  {
    domain: "meadow.example",
    asset: "meadow.example",
    paidUsd: 4.63,
    paidOn: "2026-03-18",
    perMonth: 0.39,
    firstPeriod: "2026-03",
    lastPeriod: "2027-02",
  },
];

const withCosts = (overrides: Partial<FinancialsPayload> = {}) =>
  payload({
    recurringCosts: RECURRING,
    domainOrders: ORDERS,
    domains: SCHEDULE,
    ...overrides,
  });

/**
 * Open one of the page's collapsed panels. A panel mounts its body only when
 * open, so a case about a register, the month table or the cost breakdown has
 * to press the header first. Idempotent.
 */
function openPanel(mark: string): HTMLElement {
  const panel = document.querySelector(`[data-panel="${mark}"]`);
  if (!(panel instanceof HTMLElement)) throw new Error(`no panel ${mark}`);
  if (!panel.hasAttribute("data-panel-open")) {
    fireEvent.click(panel.querySelector("button")!);
  }
  return panel;
}

function editor(register: string): HTMLElement {
  openPanel("costs");
  const found = document.querySelector(`[data-collection-editor="${register}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no editor for ${register}`);
  return found;
}

/** The open Add form inside one register's table. */
function addForm(register: string): HTMLElement {
  const found = editor(register).querySelector("[data-collection-add]");
  if (!(found instanceof HTMLElement)) throw new Error(`no add form in ${register}`);
  return found;
}

/** Open the Add form and fill in the fields a case names, nothing else. */
function startAdd(register: string, values: Record<string, string>): HTMLElement {
  fireEvent.click(within(editor(register)).getByRole("button", { name: "Add" }));
  const form = addForm(register);
  for (const [label, value] of Object.entries(values)) {
    fireEvent.change(within(form).getByLabelText(label), { target: { value } });
  }
  return form;
}

/** A valid new subscription, so a refusal case can spoil exactly one field. */
const NEW_COST = {
  Id: "chatgpt",
  Label: "ChatGPT Team",
  Asset: "root-os",
  Family: "inference",
  "USD / month": "60",
  From: "2026-09",
};

/** One editable cell and the Save beside it. */
function cell(register: string, column: string, rowKey: string) {
  const found = editor(register).querySelector(`[data-collection-row="${rowKey}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no row ${rowKey}`);
  const control = within(found).getByLabelText(column);
  const save = within(control.parentElement as HTMLElement).getByRole("button", {
    name: "Save",
  });
  return { control, save };
}

/** The one op a change made. Every action here is a single-op changeset. */
function onlyOp(calls: LaneCall[], index = 0): Record<string, unknown> {
  const ops = calls[index]?.body?.ops ?? [];
  expect(ops).toHaveLength(1);
  return ops[0] as Record<string, unknown>;
}

describe("/financials — the Costs section writes the files it reads", () => {
  // The candidate list is the integration matrix's: the whole roster, not this
  // period's ledger split, so an asset that has booked nothing is offerable.
  it("refuses an asset id the OS does not have, and offers the ones it does", async () => {
    const calls = stubLane(undefined, undefined, [
      "root-os",
      "meadow.example",
      "northwind.example",
    ]);
    renderPage(withCosts());

    const list = await waitFor(() => {
      const found = editor("recurring-costs").querySelector("datalist");
      if (found === null) throw new Error("no picker yet");
      return found;
    });
    expect([...list.querySelectorAll("option")].map((o) => o.getAttribute("value"))).toEqual([
      "root-os",
      "meadow.example",
      "northwind.example",
    ]);

    const form = startAdd("recurring-costs", { ...NEW_COST, Asset: "meadow.exmple" });
    fireEvent.click(within(form).getByRole("button", { name: "Add" }));

    expect(await within(form).findByRole("alert")).toHaveTextContent(
      'asset "meadow.exmple" is not one of root-os, meadow.example, northwind.example',
    );
    expect(calls).toHaveLength(0);
  });

  it("adds a subscription as one append, and the Undo deletes exactly it", async () => {
    const calls = stubLane();
    renderPage(withCosts());

    const form = startAdd("recurring-costs", NEW_COST);
    fireEvent.click(within(form).getByRole("button", { name: "Add" }));

    await waitFor(() => expect(calls).toHaveLength(1));
    const row = {
      id: "chatgpt",
      label: "ChatGPT Team",
      asset: "root-os",
      family: "inference",
      amountUsdPerMonth: 60,
      from: "2026-09",
    };
    // The two optional fields left blank are dropped rather than written as
    // empty strings: an omitted `to` means "still live".
    expect(onlyOp(calls)).toEqual({
      kind: "file-json-insert",
      file: "config/recurring-costs.json",
      pointer: "/costs/-",
      value: row,
    });

    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    toasts.success.mock.calls[0]?.[1]?.action.onClick();
    await waitFor(() => expect(calls).toHaveLength(2));
    // Guarded by the row itself, so an Undo pressed after somebody else moved
    // that index is refused rather than deleting their work.
    expect(onlyOp(calls, 1)).toEqual({
      kind: "file-json-delete",
      file: "config/recurring-costs.json",
      pointer: "/costs/2",
      expect: row,
    });
  });

  // A price change is a new row, not an edit: every month already booked was
  // booked at the amount, so the cell is locked and the change is the row's To.
  it("fixes a subscription's amount once added and closes the row with its To", async () => {
    const calls = stubLane();
    renderPage(withCosts());

    const row = editor("recurring-costs").querySelector(
      "[data-collection-row='claude-code']",
    ) as HTMLElement;
    const amount = row.querySelector("[data-collection-fixed='amountUsdPerMonth']");
    expect(amount?.textContent).toContain("200");
    expect(amount?.getAttribute("title")).toBe("Fixed once added");
    expect(within(row).queryByLabelText("USD / month")).toBeNull();

    const { control, save } = cell("recurring-costs", "To", "claude-code");
    fireEvent.change(control, { target: { value: "2026-09" } });
    fireEvent.click(save);

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(onlyOp(calls)).toMatchObject({
      kind: "file-json-set",
      file: "config/recurring-costs.json",
      pointer: "/costs/0/to",
      value: "2026-09",
    });
  });

  // A domain order is a prepaid annual term, so the figure the ledger books is
  // the price over twelve: a computed column beside the editable ones.
  it("prints each order's amortized month beside the fields, with nothing to edit", () => {
    stubLane();
    renderPage(withCosts());

    const table = editor("domain-costs");
    expect(within(table).getByRole("columnheader", { name: "Per month" })).toBeTruthy();
    const cell = table.querySelector("[data-collection-derived='amortized']") as HTMLElement;
    expect(cell.textContent).toContain("$0.39");
    expect(cell.textContent).toContain("2026-03 → 2027-02");
    expect(cell.querySelector("input")).toBeNull();
    expect(cell.querySelector("button")).toBeNull();
  });

  it("removes a domain order behind a confirm, and the Undo puts the row back", async () => {
    const calls = stubLane();
    renderPage(withCosts());

    const table = editor("domain-costs");
    fireEvent.click(within(table).getByRole("button", { name: "Remove meadow.example…" }));
    fireEvent.click(within(table).getByRole("button", { name: "Remove meadow.example" }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(onlyOp(calls)).toEqual({
      kind: "file-json-delete",
      file: "config/domain-costs.json",
      pointer: "/domains/0",
      expect: ORDERS[0],
    });

    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    toasts.success.mock.calls[0]?.[1]?.action.onClick();
    await waitFor(() => expect(calls).toHaveLength(2));
    // The row comes back where it was: this table is drawn in file order, so
    // an appended undo would silently reorder the list.
    expect(onlyOp(calls, 1)).toEqual({
      kind: "file-json-insert",
      file: "config/domain-costs.json",
      pointer: "/domains/0",
      value: ORDERS[0],
    });
  });

  /** The month totals and the months behind the period picker are built from
   * these files, so the write lane throws the ledger read away once the dev
   * server has restarted around the changed file. */
  it("throws the ledger read away after a save, so the month recomputes", async () => {
    const calls = stubLane();
    renderPage(withCosts());
    const invalidated = vi.spyOn(client, "invalidateQueries");

    const { control, save } = cell("recurring-costs", "To", "claude-code");
    fireEvent.change(control, { target: { value: "2026-09" } });
    fireEvent.click(save);

    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(
      () => expect(invalidated).toHaveBeenCalledWith({ queryKey: ["financials"] }),
      { timeout: 4000 },
    );
  });
});

describe("/financials — a row the schema refuses never becomes a request", () => {
  /** Each case spoils exactly one field of an otherwise valid row, so the
   * sentence it gets back can only be about that field. */
  const refuses = async (
    register: string,
    values: Record<string, string>,
    sentence: string,
  ) => {
    const calls = stubLane();
    renderPage(withCosts());

    const form = startAdd(register, values);
    fireEvent.click(within(form).getByRole("button", { name: "Add" }));

    expect(await within(form).findByRole("alert")).toHaveTextContent(sentence);
    expect(calls).toHaveLength(0);
  };

  it("refuses a month that is not one, naming the field", async () => {
    await refuses(
      "recurring-costs",
      { ...NEW_COST, From: "2026-13" },
      "From must be a month, YYYY-MM",
    );
  });

  it("refuses a negative amount, naming the field and its floor", async () => {
    await refuses(
      "recurring-costs",
      { ...NEW_COST, "USD / month": "-5" },
      "USD / month must be at least 0",
    );
  });

  it("refuses something that is not an asset id", async () => {
    await refuses(
      "recurring-costs",
      { ...NEW_COST, Asset: "Mosaic Desk" },
      "Asset must be an asset id",
    );
  });

  /** Uniqueness is the one rule a JSON pointer cannot express, so it is
   * checked in the browser: a duplicate `id` is part of the ledger's
   * idempotency key and would re-book every month. */
  it("refuses an id already in the list, before anything is sent", async () => {
    await refuses(
      "recurring-costs",
      { ...NEW_COST, Id: "claude-code" },
      'Id "claude-code" is already in this list',
    );
  });

  it("refuses a bad month in a cell too, under the input it was typed in", async () => {
    const calls = stubLane();
    renderPage(withCosts());

    const { control, save } = cell("recurring-costs", "From", "claude-code");
    fireEvent.change(control, { target: { value: "2026-13" } });
    fireEvent.click(save);

    expect(await screen.findByText("From must be a month, YYYY-MM")).toBeInTheDocument();
    expect(control).toHaveAttribute("aria-invalid", "true");
    expect(calls).toHaveLength(0);
  });
});

describe("/financials — the Costs section on a deployment that cannot write", () => {
  it("shows both tables with every control gone, and says why once", async () => {
    stubLane({
      writable: false,
      reason: "This build has no filesystem, so file-owned settings are read-only.",
    });
    renderPage(withCosts());
    openPanel("costs");

    await waitFor(() =>
      expect(document.querySelector("[data-saves-paused]")).toHaveTextContent(
        "This build has no filesystem, so file-owned settings are read-only.",
      ),
    );
    // One copy for the whole screen: the sentence is a fact about the build,
    // not about a table.
    const paused =
      document.querySelectorAll("[data-saves-paused]").length +
      document.querySelectorAll("[data-collection-read-only]").length +
      document.querySelectorAll("[data-knob-read-only]").length;
    expect(paused).toBe(1);
    expect(document.querySelector("[data-saves-paused]")).toHaveTextContent("Saves paused");
    expect(document.querySelectorAll("[data-collection-locked]")).toHaveLength(2);

    expect(
      within(editor("recurring-costs")).getByText("Claude Code (Max)"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
  });
});

describe("/financials — what the two files declare, by asset", () => {
  it("groups the declared monthly cost by asset, each behind its own favicon", () => {
    stubLane();
    const { container } = renderPage(withCosts());
    openPanel("costs");

    const lines = [...container.querySelectorAll("[data-declared-asset]")];
    // Biggest first, and only what is live in the shown month: the retired
    // plan closed in May, so meadow.example's line is its amortizing domain alone.
    expect(lines.map((line) => line.getAttribute("data-declared-asset"))).toEqual([
      "root-os",
      "meadow.example",
    ]);
    expect(lines[0]).toHaveTextContent("$200.00");
    expect(lines[1]).toHaveTextContent("$0.39");
    expect(
      lines.map((line) =>
        line.querySelector("[data-property-favicon]")?.getAttribute("data-property-favicon"),
      ),
    ).toEqual(["root-os", "meadow.example"]);
    expect(
      lines[1]?.querySelector("[data-segment-bar]")?.getAttribute("aria-label"),
    ).toBe("Meadow Board is 0.2% of the declared monthly cost");
  });

  /** The cash already spent, and how much of the list is still being spread
   * across the shown month: two facts no row states. */
  it("states the orders' total and how many still amortize into this month", () => {
    stubLane();
    const { container } = renderPage(withCosts());
    openPanel("costs");

    const terms = container.querySelector("[data-domain-terms]")?.textContent;
    expect(terms).toBe("1 order · $4.63 paid · 1 amortizing this month");
    expect(terms).not.toContain("12 months");
  });

  /** With nothing declared for the month there is no denominator, so the
   * strip is absent rather than empty. */
  it("draws no run-rate strip when the two files declare nothing for the month", () => {
    stubLane();
    const { container } = renderPage(
      withCosts({ recurringCosts: [], domainOrders: [], domains: [] }),
    );

    expect(container.querySelector("[data-declared-run-rate]")).toBeNull();
    expect(editor("recurring-costs")).toBeInTheDocument();
    expect(editor("domain-costs")).toBeInTheDocument();
  });
});

// What the page does not know is drawn where it applies: a dash in the row,
// the Reconciled bar, and a chip on the domain order.
describe("/financials — what the page does not know, on the figure it qualifies", () => {
  it("names an asset nothing reported revenue for, never $0.00", () => {
    const { container } = renderPage(
      payload({
        properties: [
          {
            asset: "meadow.example",
            displayName: "Meadow Board",
            isOs: false,
            revenueReported: true,
            figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 },
            months: [{ period: "2026-08", figure: { currency: 'USD', revenue: 440.94, cost: 3.05, net: 437.89 } }],
          },
          {
            asset: "acorn.example",
            displayName: "acorn.example",
            isOs: false,
            revenueReported: false,
            figure: { currency: 'USD', revenue: 0, cost: 0.92, net: -0.92 },
            months: [{ period: "2026-08", figure: { currency: 'USD', revenue: 0, cost: 0.92, net: -0.92 } }],
          },
        ],
      }),
    );

    const absent = container.querySelector('[data-revenue-unreported="acorn.example"]')!;
    expect(absent).toHaveTextContent("none reported");
    expect(absent).not.toHaveTextContent("$0.00");
    expect(container.querySelector('[data-revenue-share="acorn.example"]')).toBeNull();
    // Ranked by what each earned: the site with revenue first.
    expect([...container.querySelectorAll("[data-money-site]")].map((row) => row.getAttribute("data-money-site"))).toEqual(["meadow.example", "acorn.example"]);
    expect(container.querySelector('[data-revenue-unreported="meadow.example"]')).toBeNull();
  });

  it("marks a domain term that runs out this month or next with its renewal month", () => {
    stubLane();
    const { container } = renderPage(
      withCosts({
        domainOrders: [
          ...ORDERS,
          { domain: "northwind.example", asset: "northwind.example", kind: "registration", paidUsd: 109.69, paidOn: "2025-10-09" },
        ],
        domains: [
          ...SCHEDULE,
          {
            domain: "northwind.example",
            asset: "northwind.example",
            paidUsd: 109.69,
            paidOn: "2025-10-09",
            perMonth: 9.14,
            firstPeriod: "2025-10",
            lastPeriod: "2026-09",
          },
        ],
      }),
    );
    openPanel("costs");

    // currentPeriod is 2026-09: northwind.example's term ends this month,
    // meadow.example's runs to 2027-02 and says nothing.
    expect(container.querySelector('[data-domain-renews="northwind.example"]')).toHaveTextContent(
      "Renews Oct 2026",
    );
    expect(container.querySelector('[data-domain-renews="meadow.example"]')).toBeNull();
  });
});

// The month is drawn: its days against the usual day, its revenue against last
// month's whole total (and, while open, where it is heading), which sites
// earned it, and every site ranked by what it earned with its change.
describe("/financials — the month, drawn", () => {
  const usd = (revenue: number, cost = 0) => ({ currency: 'USD', revenue, cost, net: revenue - cost });
  const none = usd(0);
  const month = (period: string, revenue: number, cost = 0) => ({ period, booked: none, estimated: usd(revenue, cost), total: usd(revenue, cost) });
  const site = (asset: string, displayName: string, revenue: number, previous: number | null, period = "2026-08") => ({
    asset, displayName, isOs: false, revenueReported: true, figure: usd(revenue),
    months: [
      ...(previous === null ? [] : [{ period: previous === 0 ? "2026-06" : (period === "2026-09" ? "2026-08" : "2026-07"), figure: usd(previous) }]),
      { period, figure: usd(revenue) },
    ],
  });

  it("draws the month's days with a hole for a day nobody reported and an outline for one a source missed", () => {
    const { container } = renderPage(payload({ dailyRevenue: {
      from: "2026-08-28", to: "2026-08-31", reportedThrough: "2026-08-31",
      days: [{ date: "2026-08-28", amountMinor: 1000 }, { date: "2026-08-30", amountMinor: 900 }, { date: "2026-08-31", amountMinor: 2100 }],
      sources: [{ asset: "meadow.example", displayName: "Meadow Board", since: "2026-04-01" }, { asset: "northwind.example", displayName: "Northwind", since: "2026-08-29" }],
      coverage: [
        { date: "2026-08-28", reported: 1, missingAssets: [] },
        { date: "2026-08-29", reported: 0, missingAssets: ["meadow.example", "northwind.example"] },
        { date: "2026-08-30", reported: 1, missingAssets: ["northwind.example"] },
        { date: "2026-08-31", reported: 2, missingAssets: [] },
      ],
    } }));
    const days = container.querySelector<HTMLElement>("[data-money-answer] [data-money-days]")!;
    expect([...days.querySelectorAll("[data-bar]")].map((bar) => bar.getAttribute("data-bar"))).toEqual(["2026-08-28", "2026-08-29", "2026-08-30", "2026-08-31"]);
    expect(days.querySelector('[data-bar="2026-08-29"]')).toHaveAttribute("data-state", "unreported");
    // A day some owed source missed is outlined, never drawn as a whole day.
    expect(days.querySelector('[data-bar="2026-08-30"]')).toHaveAttribute("data-state", "partial");
    expect(days.querySelector('[data-bar="2026-08-28"]')).not.toHaveAttribute("data-state", "partial");
    // Two complete days are not a usual day yet.
    expect(days.querySelector("[data-bar-baseline]")).toBeNull();
  });

  const unread = (asset: string, product: string, over: Partial<UnreadRevenue> = {}): UnreadRevenue => ({
    asset, product, source: "mediavine-journey", provider: "mediavine", timeZone: "UTC",
    through: "2026-08-31", due: "2026-08-31", gaps: ["2026-08-12"], late: false, ...over });

  it("states no revenue or net over a gap, and names the product and source once", () => {
    const { container } = renderPage(payload({ months: [{ ...month("2026-08", 440.94, 200), unread: [unread("meadow.example", "Meadow Board")] }] }));
    const hero = container.querySelector<HTMLElement>("[data-money-answer]")!;
    expect(hero.querySelector("[data-money-revenue] dd")).toHaveTextContent(/^—$/);
    expect(hero.querySelector("[data-money-net] dd")).toHaveTextContent(/^—$/);
    expect(hero.querySelector("[data-money-cost] dd")).toHaveTextContent("$200");
    expect(within(hero).getByRole("link", { name: /Meadow Board Mediavine missing for Aug 12$/ })).toHaveAttribute("href", "/assets/meadow.example/sources");
    expect(container.textContent).not.toContain("440.94");
    expect(container.textContent!.match(/Mediavine/g)).toHaveLength(1);
  });

  it("keeps costs and confirmed payments when the missing days could not be read, and says so once", () => {
    const unchecked: Partial<UnreadRevenue> = { through: null, gaps: [], late: true, unchecked: true };
    const total = { currency: "USD", revenue: 515.94, cost: 200, net: 315.94 };
    const { container } = renderPage(payload({ months: [{ period: "2026-08", booked: usd(75), estimated: usd(440.94, 200), total,
      unread: [unread("meadow.example", "Meadow Board", unchecked), unread("northwind.example", "Northwind", unchecked)] }] }));
    const hero = container.querySelector<HTMLElement>("[data-money-answer]")!;
    expect(hero.querySelector("[data-money-revenue] dd")).toHaveTextContent(/^—$/);
    expect(hero.querySelector("[data-money-cost] dd")).toHaveTextContent("$200");
    expect(hero.querySelector("[data-money-confirmed]")).toHaveTextContent("$75 confirmed revenue");
    expect(within(hero).getAllByText("Could not check estimated revenue for missing days")).toHaveLength(1);
    expect(container.textContent).not.toMatch(/440\.94|515\.94/);
  });

  it("states no total under the products when the one that failed has no row", () => {
    const { container } = renderPage(payload({ months: [{ ...month("2026-08", 440.94, 200), unread: [unread("northwind.example", "Northwind")] }] }));
    expect(container.querySelector('[data-money-site="northwind.example"]')).toBeNull();
    expect(container.querySelector('[data-money-site="meadow.example"]')).toHaveTextContent("$440.94");
    expect(container.querySelector('[data-money-summary="total"]')).toHaveTextContent(/^Total net—$/);
  });

  it("draws no net without one currency, even when the unread month is the only other one", () => {
    const euros = (period: string) => { const total = { currency: "EUR", revenue: 50, cost: 0, net: 50 }; return { period, booked: none, estimated: total, total }; };
    const { container } = renderPage(payload({ months: [{ ...month("2026-06", 77), unread: [unread("meadow.example", "Meadow Board", { through: "2026-06-30", due: "2026-06-30", gaps: ["2026-06-12"] })] },
      euros("2026-07"), euros("2026-08")] }));
    expect(container.querySelector("[data-money-months] [data-hero-marker]")).toBeNull();
  });

  it("states no revenue for an earlier month with a gap either, whichever month is shown", () => {
    const { container } = renderPage(payload({ months: [month("2026-06", 40), { ...month("2026-07", 77, 10),
      unread: [unread("meadow.example", "Meadow Board", { through: "2026-07-31", due: "2026-07-31", gaps: ["2026-07-12"] })] }, month("2026-08", 440.94, 200)] }));
    const hero = container.querySelector<HTMLElement>("[data-money-answer]")!;
    expect(hero.querySelector("[data-money-revenue] dd")).toHaveTextContent("$441");
    // Nothing is measured against it, and the product's line leaves it out.
    expect(hero.querySelector("[data-pace-bar]")).toBeNull();
    const product = container.querySelector('[data-money-site="meadow.example"]')!;
    expect(product).toHaveTextContent("$440.94");
    expect(product.querySelector("[data-money-change], [data-property-trend]")).toBeNull();
    const drawn = [...container.querySelectorAll("[data-money-months] [data-hero-bar], [data-money-months] [data-hero-marker]")]
      .map((mark) => `${mark.getAttribute("data-hero-bar") ?? mark.getAttribute("data-hero-marker")} ${mark.getAttribute("data-date")}`);
    expect(drawn.filter((mark) => mark.endsWith("2026-07"))).toEqual(["Cost 2026-07"]);
    expect(drawn).toEqual(expect.arrayContaining(["Revenue 2026-06", "Net 2026-06", "Revenue 2026-08", "Net 2026-08"]));
    fireEvent.click(within(container.querySelector<HTMLElement>('[data-panel="months"]')!).getByRole("button", { name: /Every month/ }));
    const july = [...container.querySelectorAll('[data-panel="months"] tbody tr')].find((row) => row.textContent!.startsWith("2026-07"))!;
    expect(july).toHaveTextContent("$10.00");
    expect(july).not.toHaveTextContent(/77|67/);
  });

  it("names the last day of a month still being published", () => {
    const { container } = renderPage(payload({ months: [{ ...month("2026-08", 440.94, 200), unread: [unread("meadow.example", "Meadow Board", { through: "2026-08-29", gaps: [], late: true })] }] }));
    const hero = container.querySelector<HTMLElement>("[data-money-answer]")!;
    expect(hero.querySelector("[data-money-revenue] dd")).toHaveTextContent("$441");
    expect(hero.querySelector("[data-revenue-coverage]")).toHaveTextContent("· through Aug 29");
    expect(hero.querySelector("[data-revenue-failed]")).toBeNull();
  });

  it("measures a closed month against last month's whole total, with nothing projected", () => {
    const { container } = renderPage(payload({ months: [month("2026-07", 40), month("2026-08", 440.94, 200)] }));
    const pace = container.querySelector("[data-money-answer] [data-pace-bar]")!;
    expect(pace).toHaveTextContent("Jul total $40");
    expect(pace.querySelector("[data-pace-projection]")).toBeNull();
  });

  it("says when last month is not in the ledger rather than measuring against an older one", () => {
    const { container } = renderPage(payload({ months: [month("2026-06", 40), month("2026-08", 440.94, 200)] }));
    expect(container.querySelector("[data-money-answer] [data-pace-bar]")).toBeNull();
  });

  it.each([0, 20])("only projects the full month when the forecast covers it ($%i booked)", (booked) => {
    const points = Array.from({ length: 30 }, (_, index) => ({ date: `2026-09-${String(index + 1).padStart(2, "0")}`, cumulativeMinor: (index + 1) * 1500, projected: index >= 21 }));
    wall.data = {
      portfolio: { netTrendCurrency: 'USD', netTrendAllCurrency: 'USD', period: "2026-09", periodIsCurrent: true, booked: none, forecast: usd(315),
        netTrend: [], netTrendAll: [], trendGranularity: "monthly", bookedDelta: null, residue: { booked: none, forecast: none }, firstRun: false, daysIn: 22 },
      assets: [{ id: "meadow.example", revenueProjection: { period: "2026-09", status: "ready", reason: null, reportedThrough: "2026-09-21",
        earnedMinor: 31_500, projectedMinor: 45_000, dailyPaceMinor: 1500, previousPeriod: "2026-08", previousMonthMinor: 40_000, changePercent: 12.5,
        historyDays: 84, holidayHistoryDays: 0, points } }],
    };
    const { container } = renderPage(payload({
      period: "2026-09", periods: ["2026-08", "2026-09"], periodIsCurrent: true,
      months: [month("2026-08", 400), { ...month("2026-09", 315, 20), booked: usd(booked), total: usd(315 + booked, 20) }],
      properties: [site("meadow.example", "Meadow Board", 315, 400, "2026-09")],
    }), "/financials?period=2026-09");
    const hero = container.querySelector<HTMLElement>("[data-money-answer]")!;
    expect(hero).toHaveAttribute("data-money-answer", "open");
    const pace = hero.querySelector("[data-pace-bar]")!;
    expect(pace).toHaveTextContent("Aug total $400");
    if (booked) {
      expect(pace.querySelector("[data-pace-projection]")).toBeNull();
      expect(hero.querySelector("[data-money-revenue]")).toHaveTextContent("$335");
    } else {
      expect(pace).toHaveTextContent("projected $450");
      expect(pace.querySelector("[data-pace-projection]")).not.toBeNull();
    }
    // The site's change is where it is heading, an estimate in neutral ink.
    const change = container.querySelector('[data-money-site="meadow.example"] [data-money-change]')!;
    expect(change).toHaveAttribute("data-money-change", "heading");
    expect(change).toHaveTextContent("13%pace vs Aug");
    expect(change.querySelector("[data-tone]")).toHaveAttribute("data-tone", "neutral");
  });

  it("splits the month by asset and ranks the rows by what each earned, each with its change on the month before", () => {
    wall.sites = 2;
    const { container } = renderPage(payload({
      months: [month("2026-07", 360), month("2026-08", 440.94, 200)],
      properties: [site("northwind.example", "Northwind", 140.94, 160), site("meadow.example", "Meadow Board", 300, 200)],
    }));
    expect(container.querySelectorAll('[data-revenue-share]')).toHaveLength(2);
    expect([...container.querySelectorAll("[data-money-site]")].map((row) => row.getAttribute("data-money-site"))).toEqual(["meadow.example", "northwind.example"]);
    const meadow = container.querySelector('[data-money-site="meadow.example"] [data-money-change]')!;
    expect(meadow).toHaveAttribute("data-money-change", "month");
    expect(meadow).toHaveTextContent("50%vs Jul");
    expect(meadow.querySelector("[data-tone]")?.getAttribute("data-tone")).toMatch(/^positive/);
    const northwind = container.querySelector('[data-money-site="northwind.example"] [data-money-change]')!;
    expect(northwind).toHaveTextContent("12%vs Jul");
    expect(northwind.querySelector("[data-tone]")?.getAttribute("data-tone")).toMatch(/^negative/);
  });
});

/** With one site, a table whose every row equals its total reads as a broken
 * report, and one site has nothing to allocate. */
describe("/financials — one asset states its money once", () => {
  const site = (asset: string, displayName: string, revenue: number) => ({
    asset, displayName, isOs: false, revenueReported: true,
    figure: { currency: 'USD', revenue, cost: 0, net: revenue },
    months: [{ period: "2026-08", figure: { currency: 'USD', revenue, cost: 0, net: revenue } }],
  });
  const none = { currency: 'USD', revenue: 0, cost: 0, net: 0 };
  const daily = {
    from: "2026-08-01", to: "2026-08-31", reportedThrough: "2026-08-31",
    days: [{ date: "2026-08-31", amountMinor: 8200 }],
    sources: [{ asset: "journey.example", displayName: "Journey Example", since: "2026-08-01" }],
    coverage: [{ date: "2026-08-31", reported: 1, missingAssets: [] }],
  };
  const month = (revenue: number) => [{ period: "2026-08", booked: none,
    estimated: { currency: 'USD', revenue, cost: 0, net: revenue }, total: { currency: 'USD', revenue, cost: 0, net: revenue } }];
  /** The rows the by-site panel adds up to, in order. */
  const summaries = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-money-summary]")].map((row) => row.getAttribute("data-money-summary"));
  const siteRows = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-money-site]")].map((row) => row.getAttribute("data-money-site"));

  it("draws no by-asset table and no overhead rows when nothing is shared", () => {
    wall.sites = 1;
    const { container } = renderPage(payload({
      months: month(82), properties: [site("journey.example", "Journey Example", 82)],
      overhead: none, costLines: [], dailyRevenue: daily,
    }));
    expect(screen.queryByRole("heading", { name: "By product" })).toBeNull();
    expect(container.querySelector("[data-money-sites]")).toBeNull();
    expect(container.textContent).not.toMatch(/Sites, direct|Overhead|Total net|allocated/);
    openPanel("days");
    const revenue = screen.getByRole("region", { name: "Daily revenue" });
    expect(revenue.querySelector("[data-source-coverage]")).toBeNull();
    expect(screen.getByRole("tabpanel", { name: "Money" })).not.toHaveTextContent(/portfolio/i);
    expect(container.querySelector("[data-money-revenue] dd")).toHaveTextContent("$82");
  });

  it("keeps the asset's row, the overhead and the total when a cost is shared, with no subtotal repeating the row", () => {
    wall.sites = 1;
    const { container } = renderPage(payload({
      months: month(82), properties: [site("journey.example", "Journey Example", 82)],
      overhead: { currency: 'USD', revenue: 0, cost: 20, net: -20 }, dailyRevenue: daily,
    }));
    expect(screen.getByRole("heading", { name: "By product" })).toBeInTheDocument();
    expect(siteRows(container)).toEqual(["journey.example"]);
    expect(summaries(container)).toEqual(["overhead", "total"]);
    expect(container.textContent).not.toContain("Products, direct");
  });

  it("keeps the whole split with two assets even when only one earned this month", () => {
    wall.sites = 2;
    const { container } = renderPage(payload({
      months: month(82), properties: [site("journey.example", "Journey Example", 82)],
      overhead: none, costLines: [], dailyRevenue: daily,
    }));
    expect(screen.getByRole("heading", { name: "By product" })).toBeInTheDocument();
    expect(summaries(container)).toEqual([]);
    openPanel("days");
    expect(container.querySelector("[data-source-coverage]")).not.toBeNull();
  });

  it("says By product includes estimates when the month's estimates are in two currencies", () => {
    wall.sites = 2;
    const unavailable = { currency: null, revenue: null, cost: null, net: null };
    const { container } = renderPage(payload({
      months: [{ period: "2026-08", booked: none, estimated: unavailable, total: unavailable }],
      properties: [site("journey.example", "Journey Example", 60), site("second.example", "Second Example", 22)],
      overhead: none,
    }));
    expect(screen.getByRole("heading", { name: "By product" })).toBeInTheDocument();
    expect(container).toHaveTextContent("Includes estimates");
  });

  it("says By product includes estimates when the month's estimates cancel to nothing", () => {
    wall.sites = 2;
    const { container } = renderPage(payload({
      months: [{ ...month(82)[0]!, estimated: none, total: { currency: 'USD', revenue: 82, cost: 0, net: 82 }, estimates: true }],
      properties: [site("journey.example", "Journey Example", 60), site("second.example", "Second Example", 22)],
      overhead: none,
    }));
    expect(container).toHaveTextContent("Includes estimates");
  });

  it("keeps both asset rows without repeating the hero's net total", () => {
    wall.sites = 2;
    const { container } = renderPage(payload({
      properties: [site("journey.example", "Journey Example", 60), site("second.example", "Second Example", 22)],
      overhead: none,
    }));
    expect(screen.getByRole("heading", { name: "By product" })).toBeInTheDocument();
    expect(siteRows(container)).toEqual(["journey.example", "second.example"]);
    expect(summaries(container)).toEqual([]);
  });
});


describe('/financials — stated currency and unavailable mixed totals', () => {
  const figure = (revenue: number, cost: number, currency = 'EUR') => ({ currency, revenue, cost, net: revenue - cost });
  it('labels a pure EUR month and each cost line without USD formatting', () => {
    const base = payload();
    const data = payload({
      months: [{ period: '2026-08', booked: figure(440.94, 200), estimated: figure(0, 0), total: figure(440.94, 200) }],
      properties: base.properties.map(property => ({ ...property, figure: figure(440.94, 3.05),
        months: property.months.map(month => ({ ...month, figure: figure(100, 3.05) })) })),
      overhead: figure(0, 200), costLines: base.costLines.map(line => ({ ...line, currency: 'EUR' })),
    });
    const { container } = renderPage(data);
    expect(container.querySelector('[data-money-net] dd')).toHaveTextContent('+€241');
    expect(container.querySelector('[data-money-revenue] dd')).toHaveTextContent('€441');
    expect(container.querySelector('[data-money-cost] dd')).toHaveTextContent('€200');
    expect(container.querySelector('[data-money-answer]')).not.toHaveTextContent('$');
    expect(container.querySelector('[data-cost-composition]')).toHaveTextContent('€200.00');
  });
  it('keeps individual asset currencies readable when the portfolio total is unavailable', () => {
    const base = payload();
    const unknown = { currency: null, revenue: null, cost: null, net: null };
    const data = payload({ months: [{ period: '2026-08', booked: unknown, estimated: unknown, total: unknown }],
      properties: [
        { ...base.properties[0]!, figure: figure(100, 0), months: [] },
        { ...base.properties[0]!, asset: 'northwind.example', displayName: 'Northwind', figure: figure(200, 0, 'USD'), months: [] },
      ], overhead: figure(0, 0, 'USD'), costLines: [],
    });
    const { container } = renderPage(data);
    expect(container.querySelector('[data-money-net] dd')).toHaveTextContent('Unavailable');
    expect(container.querySelector('[data-money-answer]')).not.toHaveTextContent('$0');
    expect(container.querySelector('[data-money-cost] dd')).not.toHaveTextContent('none recorded');
    expect(screen.getAllByText('€100.00').length).toBeGreaterThan(0);
    expect(screen.getAllByText('$200.00').length).toBeGreaterThan(0);
    expect(container.querySelector('[data-segment="reconciled"]')).toBeNull();
  });
});

describe("/financials — New price", () => {
  it("keeps the month’s reporting coverage alongside the existing price editor", async () => {
    stubLane();
    const base = withCosts();
    const site = base.properties[0]!;
    const costOnly = { ...site, asset: 'expenses.example', displayName: 'Expenses', revenueReported: false,
      figure: { currency: 'USD', revenue: 0, cost: 25, net: -25 }, months: [] };
    const { container } = renderPage({ ...base, properties: [...base.properties, costOnly] }, "/financials?period=2026-08");
    const net = container.querySelector("[data-money-net]")?.textContent;
    const coverage = container.querySelector<HTMLElement>('[data-panel="coverage"]')!;
    fireEvent.click(within(coverage).getByRole("button"));
    expect(coverage).toHaveTextContent("1 of 2 products · 1 missing");
    expect(coverage).toHaveTextContent("1 positive · 1 negative");
    const form = await openPrice();
    fillPrice(form);
    expect(picker()).toHaveValue("2026-08");
    expect(container.querySelector("[data-money-net]")?.textContent).toBe(net);
    expect(within(form).getByLabelText("USD / month")).toHaveValue(250);
  });
  async function openPrice() {
    const table = editor("recurring-costs");
    fireEvent.click(within(table).getByRole("button", { name: "New price for Claude Code (Max)" }));
    return screen.findByRole("dialog", { name: "New price · Claude Code (Max)" });
  }
  function fillPrice(form: HTMLElement, month = "2026-10") {
    fireEvent.change(within(form).getByLabelText("USD / month"), { target: { value: "250" } });
    fireEvent.change(within(form).getByLabelText("First month"), { target: { value: month } });
  }
  it("saves both operations once and offers one guarded Undo", async () => {
    const calls = stubLane(undefined, { status: 200, body: { applied: 2, archive: null, commit: null } });
    renderPage(withCosts());
    const form = await openPrice();
    fillPrice(form);
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledOnce());
    expect(calls).toHaveLength(1);
    const ops = calls[0]!.body!.ops;
    expect(ops).toEqual([
      { kind: "file-json-set", file: "config/recurring-costs.json", pointer: "/costs/0", expect: RECURRING[0], value: { ...RECURRING[0], to: "2026-09" } },
      { kind: "file-json-insert", file: "config/recurring-costs.json", pointer: "/costs/-", value: { ...RECURRING[0], id: expect.any(String), amountUsdPerMonth: 250, from: "2026-10" } },
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
    toasts.success.mock.calls[0]?.[1]?.action.onClick();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.body!.ops).toEqual([
      { kind: "file-json-delete", file: "config/recurring-costs.json", pointer: "/costs/2", expect: (ops[1] as { value: unknown }).value },
      { kind: "file-json-set", file: "config/recurring-costs.json", pointer: "/costs/0", expect: { ...RECURRING[0], to: "2026-09" }, value: RECURRING[0] },
    ]);
  });
  it("keeps both entered values after a refused save", async () => {
    const calls = stubLane(undefined, { status: 409, body: { error: "stale" } });
    renderPage(withCosts());
    const form = await openPrice();
    fillPrice(form);
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(within(form).getByLabelText("USD / month")).toHaveValue(250);
    expect(within(form).getByLabelText("First month")).toHaveValue("2026-10");
    expect(calls).toHaveLength(1);
    expect(toasts.success).not.toHaveBeenCalled();
    expect(within(form).getByRole("button", { name: "Save" })).toBeEnabled();
  });
  it("blocks duplicate submissions while a save is pending", async () => {
    const calls = stubLane(undefined, { status: 200, body: { applied: 2, archive: null, commit: null } });
    const lane = vi.mocked(fetch).getMockImplementation()!;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init?.method === "PUT") await gate;
      return lane(input, init);
    });
    renderPage(withCosts());
    const form = await openPrice();
    fillPrice(form);
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(within(form).getByRole("button", { name: "Saving…" })).toBeDisabled();
    fireEvent.submit(form.querySelector("form")!);
    await act(async () => { finish(); });
    await waitFor(() => expect(toasts.success).toHaveBeenCalledOnce());
    expect(calls).toHaveLength(1);
  });
  it("preserves entered values while saves pause and resume", async () => {
    const calls = stubLane();
    renderPage(withCosts());
    const form = await openPrice();
    fillPrice(form);
    await act(async () => { client.setQueryData(["config-writable"], { writable: false, reason: "Paused", sources: {} }); });
    await waitFor(() => expect(within(form).getByRole("button", { name: "Save" })).toBeDisabled());
    fireEvent.submit(form.querySelector("form")!);
    expect(calls).toHaveLength(0);
    await act(async () => { client.setQueryData(["config-writable"], { writable: true, reason: null, sources: {} }); });
    expect(within(form).getByLabelText("USD / month")).toHaveValue(250);
    expect(within(form).getByLabelText("First month")).toHaveValue("2026-10");
    await waitFor(() => expect(within(form).getByRole("button", { name: "Save" })).toBeEnabled());
  });
  it("keeps invalid dates local and the immutable original amount fixed", async () => {
    const calls = stubLane();
    renderPage(withCosts());
    const form = await openPrice();
    fillPrice(form, "2026-06");
    expect(within(form).getByLabelText("First month")).toBeInvalid();
    fireEvent.submit(form.querySelector("form")!);
    expect(await within(form).findByRole("alert")).toHaveTextContent("follow the current month");
    expect(calls).toHaveLength(0);
    expect(editor("recurring-costs").querySelector('[data-collection-fixed="amountUsdPerMonth"]')).not.toBeNull();
  });
});
