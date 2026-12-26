import { integrationStatus } from '@shared/integration-status';
import { fireEvent, render, screen, within } from "./render";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DerivedLaneRow,
  IntegrationCatalogRow,
  IntegrationCell,
  IntegrationLayer,
  IntegrationsMatrix,
} from "@shared/integrations";
import { emptyIntegrationsHistory, summarize } from "@shared/integrations";
import type { AssetCard } from '@shared/wall';
import type { IntegrationHealthResponse } from "@shared/connection-status";
import { integrationProvider, type IntegrationHealthItem } from "@noticeos/contract";

afterEach(() => { window.localStorage.clear(); state.assets = []; state.health = undefined; });

// /health opens on what to unblock next; the matrix is the audit view
// underneath, and it reads in layers: the OS's own connection, then provider
// accounts, then each asset's own wiring. `/integrations` is its own page:
// this one observes connections, that one makes them.

const state = vi.hoisted(() => ({
  data: null as IntegrationsMatrix | null,
  assets: [] as AssetCard[],
  /** The credential summaries this page also reads, so it can say which
   * providers are still on the environment file. */
  providers: null as { providers: { provider: unknown; credential: Record<string, unknown> }[] } | null,
  health: undefined as IntegrationHealthResponse | undefined,
}));

vi.mock('@/hooks/useWorkflows', () => ({ useWorkflows: () => ({ data: undefined, isError: false }) }));
// System health names the OS's own problems from the Wall's read; these cases
// are about the workflow and connection reads, so the Wall has none.
vi.mock('@/hooks/useWall', () => ({ useWall: () => ({ data: { assets: state.assets, attention: [] }, isError: false }) }));
vi.mock('@/hooks/useGa4Realtime', () => ({ useGa4Realtime: () => ({ data: undefined, isError: false }) }));
vi.mock("@/hooks/useIntegrations", () => ({
  useIntegrations: () => ({ data: state.data, isPending: false, isError: false }),
}));
vi.mock("@/hooks/useIntegrationProviders", () => ({
  INTEGRATION_PROVIDERS_KEY: ["integration-providers"],
  useIntegrationProviders: () => ({
    data: state.providers,
    isPending: false,
    isError: false,
    error: null,
  }),
}));
vi.mock("@/hooks/useNow", () => ({
  useNow: () => Date.parse("2026-08-04T12:00:00.000Z"),
}));

import { deskRoutes } from "@/App";
import { HealthRoute } from "@/routes/HealthRoute";
import { IntegrationsRoute } from "@/routes/IntegrationsRoute";
import { componentAt } from "./route-table";

describe("the page's own address", () => {
  it("answers at /health, and no longer at /integrations", async () => {
    // Every link the Tower emitted to the matrix points at `/health`.
    expect(await componentAt(deskRoutes, "/health")).toBe(HealthRoute);
    expect(await componentAt(deskRoutes, "/integrations")).toBe(IntegrationsRoute);
  });
});

function lane(
  id: string,
  label: string,
  credential: "shared" | "per-property",
  layer: IntegrationLayer = "provider",
): IntegrationCatalogRow {
  return {
    id,
    label,
    docRef: "docs/11-integrations.md#the-catalog",
    scope: "property",
    layer,
    usage: { cost: "free" as const },
    onFailure: "keeps-last-data" as const,
    credential,
    derived: false,
  };
}

function cell(
  assetId: string,
  laneId: string,
  effective: IntegrationCell["effective"],
): IntegrationCell {
  return {
    assetId,
    laneId,
    declared: effective,
    effective,
    evidence: [],
    note: "",
    ref: null,
    since: "2026-07-06",
  };
}

function matrix(
  cells: Record<string, IntegrationCell[]>,
  derivedLanes: DerivedLaneRow[] = [],
  extra: IntegrationCatalogRow[] = [],
): IntegrationsMatrix {
  const catalog = [
    lane("gsc", "Google Search Console", "shared"),
    lane("clarity", "Microsoft Clarity", "per-property"),
    ...extra,
  ];
  return {
    generatedAt: "2026-08-04T12:00:00.000Z",
    owner: "config/integrations.json",
    history: emptyIntegrationsHistory(),
    catalog,
    undeclared: [],
    derivedLanes,
    assets: [
      { id: "meadow.example", displayName: "Meadow Board", isOs: false },
      { id: "northwind.example", displayName: "Northwind", isOs: false },
    ],
    cells,
    summary: summarize(Object.values(cells).flat()),
    sharedCredential: { lanes: 1, cells: 2 },
    dataSpend: {
      period: "2026-08",
      spentUsd: 8.4, unknownPrices: 0,
      capUsd: 25,
      unattributedUsd: 0, unattributedUnknownPrices: 0,
      byAsset: [
        { asset: "meadow.example", spentUsd: 6.2, unknownPrices: 0 },
        { asset: "northwind.example", spentUsd: 2.2, unknownPrices: 0 },
      ],
    },
  };
}

/** The page over a matrix that is only about the daily history; every other
 * slice is the standing fixture's. */
function renderHealth(over: Partial<IntegrationsMatrix>) {
  return renderRoute({ ...matrix({ "meadow.example": [] }), ...over });
}

function renderRoute(
  data: IntegrationsMatrix,
  providers: [string, string][] | null = null,
) {
  state.data = data;
  state.providers =
    providers === null
      ? null
      : {
          providers: providers.map(([id, source]) => ({
            provider: integrationProvider(id),
            credential: {
              provider: id, source, fields: source === "none" ? [] : ["KEY"], assetsHeld: [], missingFields: [], auth: null,
              metadata: null, keyVersion: 1, createdAt: null, updatedAt: null, lastUsedAt: null, lastOkAt: null, lastError: null,
            },
          })),
        };
  return render(
    <MemoryRouter>
      <HealthRoute />
    </MemoryRouter>,
  );
}

it("links measured asset health from System health while keeping source evidence accessible", () => {
  state.assets = [{ id: "meadow.example", displayName: "Meadow Board", status: "live", dataSources: [], pulseReceivedAt: null,
    activeUsers: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
    searchClicks: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
  } as unknown as AssetCard];
  const { container } = renderRoute(matrix({
    "meadow.example": [cell("meadow.example", "gsc", "needs-setup"), cell("meadow.example", "uptime", "degraded")],
  }, [], [lane("uptime", "Uptime", "per-property", "property")]));
  expect(screen.getByRole("link", { name: "Meadow Board" })).toHaveAttribute("href", "/assets/meadow.example/health");
  const audit = openPanel("audit");
  expect(audit).toHaveTextContent("Uptime");
  expect(audit).toHaveTextContent("Search Console");
  expect(container.querySelector("[data-site-health-row='meadow.example']")).toHaveAttribute("data-tech-health", "unknown");
});

it("names a late daily read that Connections counts as working, for each product it is late for", () => {
  const products = [["meadow.example", "Meadow Board"], ["northwind.example", "Northwind"]] as const;
  const read = (asset: string, capability: string, reads: "healthy" | "stale", lastSuccessAt: string): IntegrationHealthItem => ({
    id: `${asset}-${capability}`, provider: "google", capability, label: capability, asset, detail: null, report: null, reportDate: null, state: reads,
    lastAttemptAt: lastSuccessAt, lastSuccessAt, nextAttemptAt: null, failure: null, code: null, action: "Review.", coverage: "monitored",
  });
  const show = (count: number) => {
    const late = products.slice(0, count);
    state.assets = late.map(([id, displayName]) => ({ id, displayName, status: "live", noNightlyReport: true, pulseReceivedAt: null,
      dataSources: [{ id: "ga4", label: "Google Analytics", state: "live", observedAt: null }],
      activeUsers: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
      searchClicks: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
    }) as unknown as AssetCard);
    state.health = { generatedAt: "2026-08-04T12:00:00.000Z", available: true, events: [], items: late.flatMap(([id]) => [
      read(id, "ga4-daily", "stale", "2026-08-01T06:00:00.000Z"), read(id, "ga4-realtime", "healthy", "2026-08-04T11:59:00.000Z"),
    ]) };
    return renderRoute(matrix(Object.fromEntries(late.map(([id]) => [id, []]))), [["google", "store"]]);
  };
  const row = () => within(screen.getByRole("group", { name: "Sources not read" })).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")]);

  const both = show(2);
  expect(both.container.querySelector("[data-connections]")).toHaveTextContent("Needs attention · 0");
  expect(screen.getByRole("region", { name: "System status" })).toHaveTextContent(/^GA4 overdue/);
  expect(row()).toEqual([["GA4 overdue · 2 products", "/integrations?provider=google"]]);
  both.unmount();
  show(1);
  expect(row()).toEqual([["GA4 overdue · Meadow Board", "/assets/meadow.example/sources"]]);
});

/**
 * Open one of the page's collapsed panels. A panel mounts its body only when
 * open (a closed `<details>` still lays its contents out), so a case about
 * the matrix presses the header first.
 */
function openPanel(mark: string): HTMLElement {
  const panel = document.querySelector(`[data-panel="${mark}"]`);
  if (!(panel instanceof HTMLElement)) throw new Error(`no panel ${mark}`);
  if (!panel.hasAttribute("data-panel-open")) {
    fireEvent.click(panel.querySelector("button")!);
  }
  return panel;
}

describe("the Health page is layered", () => {
  const derived: DerivedLaneRow[] = [
    {
      catalog: {
        ...lane("egress", "The OS's own internet connection", "shared", "os"),
        derived: true,
        scope: "portfolio",
      },
      cells: {
        "meadow.example": {
          assetId: "meadow.example",
          laneId: "egress",
          effective: "not-applicable",
          evidence: [],
        },
        "northwind.example": {
          assetId: "northwind.example",
          laneId: "egress",
          effective: "not-applicable",
          evidence: [],
        },
      },
    },
    {
      catalog: {
        ...lane("nightly-report", "Nightly report", "per-property", "property"),
        derived: true,
        scope: "both",
      },
      cells: {
        "meadow.example": {
          assetId: "meadow.example",
          laneId: "nightly-report",
          effective: "live",
          evidence: [],
        },
        "northwind.example": {
          assetId: "northwind.example",
          laneId: "nightly-report",
          effective: "live",
          evidence: [],
        },
      },
    },
  ];

  it("groups the matrix rows os → provider → asset, widest blast radius first", () => {
    renderRoute(
      matrix(
        {
          "meadow.example": [
            cell("meadow.example", "gsc", "live"),
            cell("meadow.example", "clarity", "needs-setup"),
          ],
          "northwind.example": [
            cell("northwind.example", "gsc", "live"),
            cell("northwind.example", "clarity", "needs-setup"),
          ],
        },
        derived,
      ),
    );

    const audit = openPanel("audit");
    const headings = [...audit.querySelectorAll('table th[scope="rowgroup"]')].map(
      (th) => th.textContent ?? "",
    );
    expect(headings).toHaveLength(3);
    expect(headings[1]).toContain("Provider accounts");
    expect(headings[2]).toContain("Product connections");
    // The order is the argument: the OS first, then accounts, then wiring.
    expect(headings[0]).toBe("The OS itself");

    const groups = [...audit.querySelectorAll("table tbody")].map((body) =>
      [...body.querySelectorAll("tr td:first-child button")].map((b) => b.textContent),
    );
    expect(groups).toEqual([
      ["Internet connection"],
      ["Google Search Console", "Microsoft Clarity"],
      ["Nightly report"],
    ]);
  });
});

describe("/health — the page leads with what to unblock next", () => {
  const blocked = matrix({
    "meadow.example": [
      cell("meadow.example", "gsc", "needs-setup"),
      cell("meadow.example", "clarity", "needs-setup"),
    ],
    "northwind.example": [
      cell("northwind.example", "gsc", "needs-setup"),
      cell("northwind.example", "clarity", "degraded"),
    ],
  });

  it("counts connections in the connection vocabulary, with nothing to open to read them", () => {
    const { container, queryByRole } = renderRoute(blocked);
    const strip = container.querySelector("[data-connections] [data-kpi-strip]")!;
    expect([...strip.querySelectorAll("[data-kpi]")].map((kpi) => kpi.getAttribute("data-kpi"))).toEqual([
      "Failing", "Overdue", "Reports missing", "Working",
    ]);
    for (const retired of ["Verified working", "Not verified", "Degraded", "Not set up"]) {
      expect(container.querySelector(`[data-kpi="${retired}"]`)).toBeNull();
    }
    openPanel("spend");
    expect(queryByRole("button", { name: "About Data spend" })).toBeNull();
    expect(container.querySelector("button button, a button")).toBeNull();
  });

  it("shows a balance held for unsettled charges until settlement releases money", () => {
    const { dataSpend } = blocked;
    const { container, rerender } = renderHealth({
      dataSpend: { ...dataSpend, spentUsd: 24, budget: { heldUsd: 1, availableUsd: 0 } },
    });
    openPanel("spend");
    expect(within(container.querySelector("[data-spend-capped]")!).getByText("Budget held")).toBeVisible();

    state.data = { ...blocked, dataSpend: { ...dataSpend, spentUsd: 24.5, budget: { heldUsd: 0, availableUsd: 0.5 } } };
    rerender(<MemoryRouter><HealthRoute /></MemoryRouter>);
    expect(container.querySelector("[data-spend-capped]")).toBeNull();

    state.data = { ...blocked, dataSpend: { ...dataSpend, spentUsd: 25, budget: { heldUsd: 0, availableUsd: 0 } } };
    rerender(<MemoryRouter><HealthRoute /></MemoryRouter>);
    expect(within(container.querySelector("[data-spend-capped]")!).getByText("Cap reached")).toBeVisible();
  });

  const wiring = matrix(
    {
      "meadow.example": [
        cell("meadow.example", "gsc", "needs-setup"),
        cell("meadow.example", "clarity", "degraded"),
        cell("meadow.example", "uptime", "needs-setup"),
      ],
      "northwind.example": [
        cell("northwind.example", "gsc", "needs-setup"),
        cell("northwind.example", "clarity", "needs-setup"),
        cell("northwind.example", "uptime", "needs-setup"),
      ],
    },
    [],
    [lane("uptime", "Uptime monitoring", "shared")],
  );

  /** A source nothing on Integrations connects is no to-do while it is only
   * Not set up, and the grid draws no row for it; once a site uses it, it is
   * listed like any other. */
  it("offers no to-do and no grid row for a source nothing on Integrations connects", () => {
    const { container, getByText, queryByText } = renderRoute(wiring);
    expect(queryByText("Connect Uptime monitoring once")).toBeNull();
    expect(getByText("Nothing to set up")).toBeInTheDocument();
    // A provider's source belongs to the Connections panel alone.
    expect(queryByText("Connect Google Search Console once")).toBeNull();
    expect(queryByText(/Microsoft Clarity/, { selector: "section[aria-label='Other sources'] *" })).toBeNull();
    expect(queryByText("Finish setup on Meadow Board")).toBeNull();
    openPanel("audit");
    expect(container.querySelector("table")?.textContent).not.toContain("Uptime");
  });

  const inUse = matrix(
    {
      "meadow.example": [cell("meadow.example", "gsc", "live"), cell("meadow.example", "clarity", "live"), cell("meadow.example", "uptime", "degraded")],
      "northwind.example": [cell("northwind.example", "gsc", "live"), cell("northwind.example", "clarity", "live"), cell("northwind.example", "uptime", "needs-setup")],
    },
    [],
    [lane("uptime", "Uptime monitoring", "shared")],
  );

  it("lists a source nothing connects once an asset uses it, and opens it on where it is fixed", () => {
    const { container } = renderRoute(inUse);
    const list = container.querySelector<HTMLElement>("section[aria-label='Other sources']")!;
    const rows = list.querySelectorAll("li");
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    // The grid's own status word leads the row; for uptime, what is down: the site.
    expect(row.textContent).toContain("Product down");
    expect(row.textContent).toContain("Meadow Board");
    expect(row.textContent).not.toContain("Northwind");
    fireEvent.click(row.querySelector("button")!);
    expect(row.querySelector('a[href="/integrations"]')).not.toBeNull();
    openPanel("audit");
    expect(container.querySelector("table")?.textContent).toContain("Uptime");
  });

  /** A site the register holds no status for on a data source reads that
   * source as not applicable; each such site is one row, opening its Data sources. */
  it("names each asset that has no status for a data source, and opens its Data sources", () => {
    const { container } = renderRoute({
      ...inUse,
      undeclared: [
        { laneId: "clarity", label: "Microsoft Clarity", assets: ["northwind.example"] },
        { laneId: "posthog", label: "PostHog", assets: ["meadow.example", "northwind.example"] },
      ],
    });
    const list = container.querySelector<HTMLElement>("section[aria-label='Other sources']")!;
    const rows = [...list.querySelectorAll("li")].filter((row) => row.textContent?.includes("Set source status"));
    expect(rows).toHaveLength(2);
    const [northwind, meadow] = rows;
    expect(northwind!.textContent).toContain("Set source status on Northwind");
    expect(northwind!.textContent).toContain("Microsoft Clarity · PostHog");
    expect(meadow!.textContent).toContain("Set source status on Meadow Board");
    expect(meadow!.textContent).toContain("PostHog");
    fireEvent.click(northwind!.querySelector("button")!);
    expect(northwind!.querySelector('a[href="/assets/northwind.example/sources"]')).not.toBeNull();
  });

  it("names no asset when every asset has a status for every source", () => {
    const { container } = renderRoute({ ...inUse, undeclared: [] });
    expect(container.querySelector("section[aria-label='Other sources']")?.textContent).not.toContain("Set source status");
  });

  /** One name for the nightly report, the lexicon's, and the grid's status word. */
  it("names the nightly report once, and says a late one is overdue", () => {
    const late = "2026-08-01T06:00:00.000Z";
    const nightly: DerivedLaneRow = {
      catalog: { ...lane("nightly-report", "Daily asset report", "per-property", "property"), derived: true, scope: "both" },
      cells: {
        "meadow.example": {
          assetId: "meadow.example", laneId: "nightly-report", effective: "degraded",
          evidence: [{ polarity: "against", source: "Last nightly report accepted", detail: "due every 24h", at: late }],
        },
        "northwind.example": { assetId: "northwind.example", laneId: "nightly-report", effective: "not-applicable", evidence: [] },
      },
    };
    const { container } = renderRoute(matrix({ "meadow.example": [], "northwind.example": [] }, [nightly]));
    const list = container.querySelector<HTMLElement>("section[aria-label='Other sources']")!;
    expect([...list.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
      expect.stringContaining("Nightly report overdue"),
    ]);
    expect(container.textContent).not.toContain("source failing");
    const evidence = [...container.querySelectorAll<HTMLElement>("span[title]")]
      .find((label) => label.title.startsWith("Daily asset report ·") || label.title.startsWith("Nightly report ·"));
    expect(evidence?.textContent).toBe("Nightly report");
    openPanel("audit");
    expect(container.querySelector("table")?.textContent).toContain("Nightly report");
  });

  /** The audit measures the first screen against a block the page names. Not
   * one of these five figures has a series: the store keeps the current state
   * of every connection and no by-day record, so each declares how its total
   * divides (`data-composition`). */
  it("declares its hero: the system map, with the connections and their counts under it", () => {
    const { container } = renderRoute(blocked);

    const hero = container.querySelector("[data-surface-hero]")!;
    expect(hero).toHaveAttribute("data-system-map");
    expect(hero.querySelector("[data-flow-graph]")).not.toBeNull();
    expect(container.querySelector("[data-connections] [data-kpi-strip]")).not.toBeNull();

    openPanel("spend");
    const kpis = [...container.querySelectorAll("[data-kpi]")].filter((kpi) => !kpi.closest("[data-connections]"));
    expect(kpis.map((kpi) => kpi.getAttribute("data-kpi"))).toEqual(["Expiring", "Data spend"]);
    for (const label of ["Expiring", "Data spend"]) {
      const kpi = container.querySelector(`[data-kpi="${label}"]`)!;
      expect(kpi.querySelector("[data-composition]"), label).not.toBeNull();
    }
  });

  /** The week of scheduled runs sits under the map it explains; a read with
   * nothing in it says so rather than drawing an empty week. */
  it("draws the week of scheduled runs under the map, and names a history it could not read", () => {
    const { container } = renderRoute(blocked);
    const map = container.querySelector("[data-system-map]")!;
    const runs = container.querySelector("[data-job-runs]")!;
    expect(map.compareDocumentPosition(runs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(runs).toHaveTextContent("Scheduled jobs · last 7 days");
    expect(runs.querySelector("[data-job-runs-empty]")).toHaveTextContent("Run history could not be read");
  });

  /** The catalog's full name earns every word in the audit matrix; in a
   * five-across strip it truncates mid-word, so the strip uses the short
   * names with the full one on hover. */
  it("names each source in the strip the short way, with the full name on hover", () => {
    const { container } = renderRoute(
      matrix(
        {
          "meadow.example": [cell("meadow.example", "gsc", "live")],
          "northwind.example": [cell("northwind.example", "gsc", "live")],
        },
        [
          {
            catalog: {
              ...lane("ga4", "Google Analytics 4 (GA4 Data API)", "shared"),
              derived: true,
            },
            cells: {
              "meadow.example": {
                assetId: "meadow.example",
                laneId: "ga4",
                effective: "live",
                evidence: [
                  {
                    polarity: "supporting",
                    source: "Last collector run",
                    detail: "The run finished with rows.",
                    at: "2026-08-04T09:00:00.000Z",
                  },
                ],
              },
            },
          },
        ],
      ),
    );

    const label = container.querySelector('[title^="Google Analytics ·"]')!;
    expect(label.textContent).toBe("GA4");
  });

  it("keeps the matrix reachable, and closed", () => {
    const { container, getByText } = renderRoute(blocked);
    const closed = container.querySelector('[data-panel="audit"]')!;
    // Closed means not rendered, not merely hidden: a closed `<details>` still
    // lays its contents out.
    expect(closed.hasAttribute("data-panel-open")).toBe(false);
    expect(closed.querySelector("table")).toBeNull();
    expect(getByText("Sources by product")).toBeInTheDocument();

    const audit = openPanel("audit");
    expect(audit.textContent).toContain("Google Search Console");
    expect(audit.textContent).toContain("Meadow Board");
  });

  it("answers a clear portfolio in one line instead of a grid to read", () => {
    const { getByText } = renderRoute(
      matrix({
        "meadow.example": [
          cell("meadow.example", "gsc", "live"),
          cell("meadow.example", "clarity", "not-applicable"),
        ],
        "northwind.example": [
          cell("northwind.example", "gsc", "live"),
          cell("northwind.example", "clarity", "skipped"),
        ],
      }),
    );
    expect(getByText("Nothing to set up")).toBeInTheDocument();
    expect(openPanel("audit").querySelector("table")).not.toBeNull();
  });
});

describe("which credentials are still on the environment file", () => {
  const healthy = () =>
    matrix({
      "meadow.example": [cell("meadow.example", "gsc", "live")],
      "northwind.example": [cell("northwind.example", "gsc", "live")],
    });

  /** A `StatusBanner`: one line, above the hero, rendering nothing at all
   * when the state it reports is closed. */
  const banner = (container: HTMLElement) => [...container.querySelectorAll('[role="status"]')].find(node => node.textContent?.includes('legacy credential')) ?? null;

  it("names them in one line, with where to move them", () => {
    // A portfolio that reads entirely green here, and depends on a gitignored
    // file a fresh install would not have.
    const { container } = renderRoute(healthy(), [
      ["google", "env"],
      ["bing-webmaster", "store"],
      ["dataforseo", "env"],
    ]);
    const note = banner(container)!;
    expect(note).toHaveTextContent("2 connections use legacy credentials");
    expect(note).toHaveTextContent("google, dataforseo");
    expect(note).toHaveTextContent("manage this connection in Integrations");
    expect(note.querySelector('a[href="/integrations"]')).not.toBeNull();
  });

  it("says nothing at all when every credential is in the store", () => {
    const { container } = renderRoute(healthy(), [
      ["google", "store"],
      ["calendar", "none"],
    ]);
    expect(banner(container)).toBeNull();
  });

  it("is a note, never a lane state — the matrix keeps its five", () => {
    // A lane can be Working while its credential is Legacy env. Folding that
    // into the matrix would invent a sixth state or bury it in a cell.
    const { container } = renderRoute(healthy(), [["google", "env"]]);
    expect(openPanel("audit").textContent).not.toContain("environment file");
    expect(banner(container)).not.toBeNull();
  });
});


describe('source history shows available observations', () => {
  it('fits sparse history to its actual calendar extent and explains gaps', () => {
    const { container, getByText } = renderHealth({ history: { ...emptyIntegrationsHistory(), days: 3, sources: [{ source: 'gsc', points: [{ t: '2026-08-01', v: 24 }, { t: '2026-08-02', v: 48 }, { t: '2026-08-04', v: 12 }] }] } });
    expect(getByText('3 daily snapshots · 1 day without a recorded snapshot')).toBeInTheDocument();
    expect(getByText('View data · 4 days')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-hero-point="Stalest source"]')).toHaveLength(2);
  });
  it('draws no source-history card until it has three days to draw', () => {
    const { container } = renderHealth({ history: emptyIntegrationsHistory() });
    expect(container.querySelector('[data-source-history]')).toBeNull();
    expect(container.querySelector('[aria-label="Source history"]')).toBeNull();
  });
});

// The page's clock is 2026-08-04T12:00Z (useNow above).
describe("freshness by source", () => {
  const aged = (laneId: string, at: string | null, effective: IntegrationCell["effective"] = "live"): IntegrationCell => ({
    ...cell("meadow.example", laneId, effective),
    evidence: at ? [{ polarity: "supporting", source: "test", detail: "", at }] : [],
  });
  const recorded = (source: string, ages: Record<string, number>) =>
    ({ source, points: Object.entries(ages).map(([t, v]) => ({ t, v })) });
  const page = (cells: IntegrationCell[], sources: IntegrationsMatrix["history"]["sources"], extra: IntegrationCatalogRow[] = []) =>
    renderRoute({ ...matrix({ "meadow.example": cells }, [], extra), history: { ...emptyIntegrationsHistory(), sources } }).container;
  const chart = (container: HTMLElement, id: string) => container.querySelector<HTMLElement>(`[data-freshness-chart="${id}"]`)!;
  const axis = (container: HTMLElement, id: string) => [...chart(container, id).querySelectorAll("time")].map((time) => time.dateTime);
  const section = () => screen.getByRole("region", { name: "Freshness by source" });
  /** What the keyboard reads on each day of a source's chart, oldest first. */
  const readings = (container: HTMLElement, id: string, days: number) => {
    const plot = chart(container, id).querySelector("svg")!;
    fireEvent.focus(plot);
    fireEvent.keyDown(plot, { key: "Home" });
    return Array.from({ length: days }, () => {
      const text = within(chart(container, id)).getByRole("status").textContent!;
      fireEvent.keyDown(plot, { key: "ArrowRight" });
      return text;
    });
  };

  it("draws one chart per source on the same dates, with its name, its age now and its unrecorded days as gaps", () => {
    const container = page(
      [aged("gsc", "2026-08-02T12:00:00.000Z"), aged("clarity", "2026-08-04T09:00:00.000Z")],
      [
        recorded("gsc", { "2026-07-31": 24, "2026-08-01": 0, "2026-08-02": 12, "2026-08-04": 48 }),
        recorded("clarity", { "2026-08-02": 3, "2026-08-03": 4, "2026-08-04": 3 }),
      ],
    );
    expect(axis(container, "gsc")).toEqual(["2026-07-31", "2026-08-04"]);
    expect(axis(container, "clarity")).toEqual(axis(container, "gsc"));
    expect(section()).toHaveTextContent(/Search Console2 days ago.*Clarity3 hours ago/);

    // A measured zero is a reading; the day nobody recorded is not.
    const days = readings(container, "gsc", 5);
    expect(days.map((day) => /No recorded age/.test(day))).toEqual([false, false, false, true, false]);
    expect(days[1]).toContain("Age: 0s");
    // Two strokes: the line stops at the gap instead of crossing it.
    const line = chart(container, "gsc").querySelector("[data-chart-line]")!.getAttribute("d")!;
    expect(line.match(/M/g)).toHaveLength(2);
    expect(within(section()).getByRole("img", { name: /^Google Search Console: .*Jul 31 to Aug 4\. Newest data 2 days ago\. Oldest 2d on Aug 4\. 4 of 5 days recorded\.$/ })).toBeInTheDocument();
  });

  it("gives each source its own height, from zero to its oldest whole day and never under one", () => {
    const container = page(
      [aged("gsc", "2026-07-15T12:00:00.000Z"), aged("clarity", "2026-08-04T11:00:00.000Z")],
      [
        recorded("gsc", { "2026-08-02": 440, "2026-08-03": 464, "2026-08-04": 480.5 }),
        recorded("clarity", { "2026-08-02": 0.5, "2026-08-03": 1.5, "2026-08-04": 1 }),
      ],
    );
    expect(chart(container, "gsc").querySelector("[data-freshness-top]")).toHaveTextContent("21d");
    expect(chart(container, "clarity").querySelector("[data-freshness-top]")).toHaveTextContent("1d");
  });

  it("says how many days a source has instead of drawing two of them as a line", () => {
    const container = page(
      [aged("gsc", "2026-08-02T12:00:00.000Z"), aged("clarity", "2026-08-04T09:00:00.000Z")],
      [
        recorded("gsc", { "2026-08-02": 24, "2026-08-03": 48, "2026-08-04": 48 }),
        recorded("clarity", { "2026-08-03": 4, "2026-08-04": 3 }),
      ],
    );
    expect(chart(container, "clarity")).toBeNull();
    expect(section()).toHaveTextContent("3 hours ago2 days recorded. A chart needs 3.");
  });

  it("keeps the age of every source, and draws nothing, until any has three days", () => {
    const container = page(
      [aged("gsc", "2026-08-02T12:00:00.000Z"), aged("clarity", "2026-08-04T09:00:00.000Z")],
      [recorded("gsc", { "2026-08-03": 24, "2026-08-04": 48 })],
    );
    expect(container.querySelector("[data-freshness-chart]")).toBeNull();
    expect(section()).toHaveTextContent("A daily chart for each source starts after 3 recorded days");
    expect(section()).toHaveTextContent(/2 days ago.*3 hours ago/);
  });

  it("keeps the stalest source's line beside several sources, and drops it where one source is the whole of it", () => {
    const gsc = recorded("gsc", { "2026-08-02": 24, "2026-08-03": 48, "2026-08-04": 48 });
    const clarity = recorded("clarity", { "2026-08-02": 3, "2026-08-03": 4, "2026-08-04": 3 });
    const cells = [aged("gsc", "2026-08-02T12:00:00.000Z"), aged("clarity", "2026-08-04T09:00:00.000Z")];
    const { unmount } = renderRoute({ ...matrix({ "meadow.example": cells }), history: { ...emptyIntegrationsHistory(), sources: [gsc, clarity] } });
    expect(screen.getByRole("region", { name: "Source history" })).toBeInTheDocument();
    unmount();

    const container = page(cells.slice(0, 1), [gsc]);
    expect(screen.queryByRole("region", { name: "Source history" })).toBeNull();
    expect(chart(container, "gsc")).not.toBeNull();
  });

  it("covers the last four weeks of a longer history, unrecorded first days included", () => {
    const container = page(
      [aged("gsc", "2026-08-02T12:00:00.000Z")],
      [recorded("gsc", { "2026-06-20": 24, "2026-08-02": 24, "2026-08-03": 48, "2026-08-04": 48 })],
    );
    expect(axis(container, "gsc")).toEqual(["2026-07-08", "2026-08-04"]);
    expect(within(section()).getByRole("img", { name: /3 of 28 days recorded/ })).toBeInTheDocument();
  });

  it("runs every chart on to today when recording stopped days ago", () => {
    const container = page(
      [aged("gsc", "2026-07-31T12:00:00.000Z")],
      [recorded("gsc", { "2026-07-30": 24, "2026-07-31": 24, "2026-08-01": 24 })],
    );
    expect(axis(container, "gsc")).toEqual(["2026-07-30", "2026-08-04"]);
    expect(readings(container, "gsc", 6).slice(3).every((day) => /No recorded age/.test(day))).toBe(true);
  });

  it("keeps a used source whose current age is unknown, and leaves out one no product uses", () => {
    const ages = { "2026-08-02": 24, "2026-08-03": 48, "2026-08-04": 48 };
    const container = page([aged("gsc", null, "degraded"), aged("clarity", null, "skipped")], [recorded("gsc", ages), recorded("clarity", ages)]);
    expect(section()).toHaveTextContent("Search ConsoleUnknown");
    expect(chart(container, "clarity")).toBeNull();
  });

  it("draws every source, the ones that need attention first", () => {
    const extra = ["ga4", "posthog", "dataforseo", "uptime", "adsense"].map((id) => lane(id, id, "shared"));
    const ids = ["gsc", "clarity", ...extra.map((row) => row.id)];
    const container = page(
      ids.map((id, index) => aged(id, `2026-08-0${1 + (index % 3)}T12:00:00.000Z`, id === "uptime" ? "degraded" : "live")),
      ids.map((id) => recorded(id, { "2026-08-02": 24, "2026-08-03": 48, "2026-08-04": 48 })), extra);
    const drawn = [...container.querySelectorAll<HTMLElement>("[data-freshness-chart]")].map((one) => one.dataset.freshnessChart);
    expect([...drawn].sort()).toEqual([...ids].sort());
    expect(drawn[0]).toBe("uptime");
  });
});

vi.mock('@/hooks/useIntegrationHealth', () => ({ INTEGRATION_HEALTH_KEY: ['integration-health'], useIntegrationHealth: () => ({ data: state.health, isError: false, status: integrationStatus(state.health, false, Date.parse("2026-08-04T12:00:00.000Z")) }) }));
