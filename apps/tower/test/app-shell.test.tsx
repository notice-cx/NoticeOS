import { act, fireEvent, render, screen, waitFor, within } from "./render";
import { MemoryRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetCard, WallPayload } from "@shared/wall";

// The sidebar reads the wall the way the palette does. Mocked rather than
// served through a real QueryClient: every assertion is about what the nav
// draws from a payload, and the `undefined` state is one of them.
const state = vi.hoisted(() => ({
  assets: undefined as AssetCard[] | undefined,
  credentials: undefined as unknown,
  wall: {} as Partial<WallPayload>,
}));

const paletteLoad = vi.hoisted(() => {
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<void>(resolve => { finish = resolve; });
  return { start, started, finish, pending };
});
vi.mock("@/components/CommandPalette", async () => {
  paletteLoad.start();
  await paletteLoad.pending;
  return {
    CommandPalette: ({ open }: { open: boolean }) => open
      ? <div role="dialog" aria-label="Search pages and products" /> : null,
  };
});

// Tasks is listed once a task source is connected. Mocked for the same reason
// `useWall` is.
vi.mock("@/hooks/useTaskSource", () => import("./task-source-mock"));
vi.mock("@/hooks/useIntegrationHealth", () => import("./integration-health-mock"));

vi.mock("@/hooks/useWall", () => ({
  useWall: () => ({
    data:
      state.assets === undefined
        ? undefined
        : ({ ...state.wall, assets: state.assets } as unknown as WallPayload),
    isPending: state.assets === undefined,
    isError: false,
  }),
}));

// The Integrations entry wears a dot when a credential is about to expire, so
// the sidebar reads the provider payload too. Mocked for the same reason.
vi.mock("@/hooks/useIntegrationProviders", () => ({
  INTEGRATION_PROVIDERS_KEY: ["integration-providers"],
  useIntegrationProviders: () => ({
    data: state.credentials,
    isPending: state.credentials === undefined,
    isError: false,
  }),
}));

import { AppShell, NAV_ASSETS_KEY, NAV_ITEMS, Sidebar } from "@/components/AppShell";
import { PageHeader } from "@/components/PageHeader";
import { AliasRedirect } from "@/routes/AliasRedirect";
import { PropertyRedirect } from "@/routes/PropertyRedirect";
import { THEME_STORAGE_KEY } from "@/hooks/useTheme";
import { resetTaskSourceMock, taskSourceMock } from "./task-source-mock";

/** Only the fields the nav reads. */
function asset(id: string, displayName: string, extra: Partial<AssetCard> = {}): AssetCard {
  return {
    id,
    displayName,
    status: "live",
    worstSeverity: null,
    openError: 0,
    openWarn: 0,
    // What decides where a row opens (`sitePath`): a site that has reported
    // opens on its Overview.
    ...NOTHING_YET,
    firstReportAt: "2026-09-01T06:00:00.000Z",
    pulseReceivedAt: "2026-09-01T06:00:00.000Z",
    ...extra,
  } as AssetCard;
}

/** A site just added: no number of any kind yet (`siteHasFirstNumber`). */
const NOTHING_YET = { netByMonthCurrency: 'USD',
  activeUsers: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
  searchClicks: { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] },
  firstReportAt: null,
  pulseReceivedAt: null,
  booked: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
  forecast: { currency: 'USD', revenue: 0, cost: 0, net: 0 },
  netByMonth: [],
  dataSources: [],
} satisfies Partial<AssetCard>;

const ASSETS: AssetCard[] = [
  asset("meadow.example", "Meadow Board"),
  asset("northwind.example", "Northwind", { worstSeverity: "warn", openWarn: 1 }),
  asset("acorn.example", "Acorn Atlas", { status: "baselining" }),
  asset("ferns.example", "Fern Index", { worstSeverity: "info" }),
];

beforeEach(() => {
  state.assets = ASSETS;
  state.credentials = undefined;
  state.wall = {};
  resetTaskSourceMock();
  window.localStorage.clear();
});

// Every desk route renders inside the shell: where each nav item goes, which
// one is lit, how the small-screen drawer opens and closes, and that the theme
// reaches the document only while the shell is mounted, because `/wall`
// renders outside it and its tokens assume dark.

/** The shell needs somewhere to send the Outlet; the page itself is one word. */
function renderShell(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="*" element={<p>page</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

/** The sidebar alone. Rendering it directly also avoids the shell's second
 * copy (the desktop column and the small-screen top bar are both in the DOM). */
function renderSidebar(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Sidebar theme="dark" onToggleTheme={() => {}} />
    </MemoryRouter>,
  );
}

describe("the sidebar is the desk's only navigation", () => {
  it("points every item at its own route", () => {
    renderSidebar("/");

    const expected: [string, string][] = [
      ["Home", "/"],
      ["Portfolio", "/assets"],
      ["Tasks", "/tasks"],
      ["Agents", "/agents"],
      ["Alerts", "/alerts"],
      ["Workflows", "/workflows"],
      ["System health", "/health"],
      ["Integrations", "/integrations"],
      ["Settings", "/settings"],
      ["TV dashboard", "/wall"],
    ];
    for (const [label, href] of expected) {
      expect(screen.getByRole("link", { name: label })).toHaveAttribute("href", href);
    }
    // Order is spatial memory: a reshuffle moves every target under the cursor.
    expect(NAV_ITEMS.map((item) => item.label)).toEqual(
      expected.slice(0, NAV_ITEMS.length).map(([label]) => label),
    );
  });

  it("keeps every core page, including Tasks, while hub availability is unknown", () => {
    taskSourceMock.connected = null;
    renderSidebar("/");
    expect(screen.getByRole("link", { name: "Tasks" })).toHaveAttribute("href", "/tasks");
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(within(nav).getAllByRole("link").map((link) => link.textContent?.trim()).filter((name) =>
      NAV_ITEMS.some((item) => item.label === name))).toEqual(NAV_ITEMS.map((item) => item.label));
  });

  it("marks the current page, and only it", () => {
    renderSidebar("/tasks");

    expect(screen.getByRole("link", { name: "Tasks" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "Home" })).not.toHaveAttribute("aria-current");
    expect(
      document.querySelectorAll("[data-app-sidebar] a[aria-current='page']"),
    ).toHaveLength(1);
  });

  it.each(["/assets/meadow.example", "/financials?period=2026-09"])("marks Portfolio on %s", (path) => {
    renderSidebar(path);
    expect(screen.getByRole("link", { name: "Portfolio" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    // Home carries `end`: without it, `/` matches every path.
    expect(screen.getByRole("link", { name: "Home" })).not.toHaveAttribute("aria-current");
  });

  it("opens the TV from the footer", () => {
    renderSidebar("/");
    expect(screen.getByRole("link", { name: "TV dashboard" })).toHaveAttribute("href", "/wall");
  });
});

/** The asset rows currently drawn, in DOM order, from the first sidebar in the
 * document: the shell keeps two (the desk column and, while open, the drawer). */
function assetRows(scope: HTMLElement = document.body): HTMLAnchorElement[] {
  const sidebar = scope.querySelector("[data-app-sidebar]");
  return [...(sidebar?.querySelectorAll<HTMLAnchorElement>("a[data-nav-asset]") ?? [])];
}

function assetNames(scope?: HTMLElement): string[] {
  return assetRows(scope).map((row) => row.dataset.navAsset ?? "");
}

describe("the sidebar lists the assets under Portfolio", () => {
  it("draws one row per asset, pointing at its page", () => {
    renderSidebar("/");

    expect(assetNames()).toEqual(["meadow.example", "northwind.example", "acorn.example", "ferns.example"]);
    const row = assetRows()[0]!;
    expect(row).toHaveAttribute("href", "/assets/meadow.example");
    expect(within(row).getByText("Meadow Board")).toBeInTheDocument();
    expect(row.querySelector("[data-property-favicon='meadow.example']")).not.toBeNull();
  });

  it("shows the full product name without relying on hover", () => {
    state.assets = [asset("long.example", "The Very Long Name Of A Recipe And Meal Planning Asset")];
    renderSidebar("/");

    const name = within(assetRows()[0]!).getByText("The Very Long Name Of A Recipe And Meal Planning Asset");
    expect(name.className).not.toMatch(/\b(?:line-clamp-\d+|truncate)\b/);
  });

  // A titled element with no text joins the accessible name of whatever it
  // sits inside (accname step 2I), so the favicon wrapper must carry no title.
  it("names an asset row by the asset, not by its favicon", () => {
    renderSidebar("/");

    const row = screen.getByRole("link", { name: "Meadow Board" });
    expect(row).toHaveAttribute("href", "/assets/meadow.example");
    expect(screen.queryByTitle(/favicon/i)).toBeNull();
  });

  it("marks only the assets with an open warning or error", () => {
    renderSidebar("/");

    // `worstSeverity: "warn"` earns a dot; `info` and a clean asset do not.
    // The dot names its subject, open alerts, and their count.
    expect(within(assetRows()[1]!).getByRole("img", { name: "1 open warning alert" })).toBeInTheDocument();
    expect(within(assetRows()[0]!).queryByRole("img", { name: /warn|error/i })).toBeNull();
    expect(within(assetRows()[3]!).queryByRole("img", { name: /warn|error/i })).toBeNull();
  });

  it("does not present manual setup stages as navigation health", () => {
    renderSidebar("/");

    expect(
      within(assetRows()[2]!).queryByRole("img", { name: /stage/ }),
    ).toBeNull();
    // Live is the ordinary case: a mark on every row would spend the glance on
    // the assets that are fine.
    expect(within(assetRows()[0]!).queryByRole("img", { name: /stage/ })).toBeNull();
  });

  it("excludes archived assets from navigation", () => {
    state.assets = [
      asset("gone.example", "Gone", { status: "retired" }),
      asset("meadow.example", "Meadow Board"),
    ];
    renderSidebar("/");

    expect(assetNames()).toEqual(["meadow.example"]);
    expect(screen.queryByRole("link", { name: "Gone" })).toBeNull();
  });

  it("lights the row on any tab of that asset, and Assets with it", () => {
    renderSidebar("/assets/northwind.example/signals");

    expect(assetRows()[1]).toHaveAttribute("aria-current", "page");
    expect(assetRows()[0]).not.toHaveAttribute("aria-current");
    // An asset page is an asset, so the entry above lights too.
    expect(screen.getByRole("link", { name: "Portfolio" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  // Before its first number a site's Overview has nothing to show, and its
  // next action is on Data sources.
  it("opens an asset with no number yet on its Data sources, and one that has reported on its Overview", () => {
    state.assets = [asset("new.example", "New Asset", NOTHING_YET), asset("meadow.example", "Meadow Board")];
    renderSidebar("/");

    expect(assetRows()[0]).toHaveAttribute("href", "/assets/new.example/sources");
    expect(assetRows()[1]).toHaveAttribute("href", "/assets/meadow.example");
  });

  it("still lights a new asset's row on its Overview, which is not where the row opens", () => {
    state.assets = [asset("new.example", "New Asset", NOTHING_YET), asset("meadow.example", "Meadow Board")];
    renderSidebar("/assets/new.example");

    expect(assetRows()[0]).toHaveAttribute("aria-current", "page");
    expect(assetRows()[1]).not.toHaveAttribute("aria-current");
  });

  it("does not light an asset whose id merely starts with the current one's", () => {
    state.assets = [asset("meadow.example", "Meadow Board"), asset("meadow.example.org", "Meadow Board Org")];
    renderSidebar("/assets/meadow.example/growth");

    expect(assetRows()[0]).toHaveAttribute("aria-current", "page");
    expect(assetRows()[1]).not.toHaveAttribute("aria-current");
  });

  it("closes the list with Add a product, which is an address of its own", () => {
    renderSidebar("/assets/new");

    const newAsset = screen.getByRole("link", { name: "Add a product" });
    expect(newAsset).toHaveAttribute("href", "/assets/new");
    expect(newAsset).toHaveAttribute("aria-current", "page");
    // It sits below the last asset: it is what you do after reading the list.
    const list = newAsset.closest("ul")!;
    expect(list.lastElementChild).toBe(newAsset.parentElement);
  });

  it("shows only Add a product before the first asset exists", () => {
    state.assets = [];
    renderSidebar("/");

    expect(assetRows()).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Add a product" })).toBeInTheDocument();
    expect(screen.queryByText(/no assets/i)).toBeNull();
  });

  it("caps the list at twelve and points the rest at the index", () => {
    state.assets = Array.from({ length: 14 }, (_, i) => asset(`a${i}.example`, `Asset ${i}`));
    renderSidebar("/");

    expect(assetRows()).toHaveLength(12);
    expect(assetNames()[11]).toBe("a11.example");
    expect(screen.getByRole("link", { name: "All products…" })).toHaveAttribute(
      "href",
      "/assets",
    );
    expect(screen.getByRole("link", { name: "All products…" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("has no overflow row while the portfolio fits", () => {
    renderSidebar("/");
    expect(screen.queryByRole("link", { name: "All products…" })).toBeNull();
  });

  it("draws no asset row, and no placeholder name, before the first read lands", () => {
    state.assets = undefined;
    renderSidebar("/");

    expect(assetRows()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("undefined");
    expect(screen.getByRole("link", { name: "Add a product" })).toBeInTheDocument();
  });

  it("reserves the height it drew last time, so the nav below does not jump", () => {
    window.localStorage.setItem(NAV_ASSETS_KEY, JSON.stringify({ open: true, seen: 4 }));
    state.assets = undefined;
    renderSidebar("/");

    expect(
      document.querySelectorAll("[data-app-sidebar] li[aria-hidden='true']"),
    ).toHaveLength(4);
  });

  it("records the row count, and records no preference nobody expressed", () => {
    renderSidebar("/");

    // `open` is deliberately absent: the desk column's default is the
    // surface's, and writing it down would hand the drawer a choice the
    // operator never made.
    expect(JSON.parse(window.localStorage.getItem(NAV_ASSETS_KEY) ?? "{}")).toEqual({
      seen: 4,
    });
  });
});

describe("the asset list remembers whether it is open", () => {
  it("collapses on the chevron and hides every row", () => {
    renderSidebar("/");
    expect(assetRows()).toHaveLength(4);

    fireEvent.click(screen.getByRole("button", { name: "Collapse the product list" }));

    expect(assetRows()).toHaveLength(0);
    expect(screen.queryByRole("link", { name: "Add a product" })).toBeNull();
    expect(screen.getByRole("link", { name: "Portfolio" })).toHaveAttribute("href", "/assets");
    expect(
      JSON.parse(window.localStorage.getItem(NAV_ASSETS_KEY) ?? "{}").open,
    ).toBe(false);
  });

  it("starts collapsed on the next mount when that is what was stored", () => {
    window.localStorage.setItem(NAV_ASSETS_KEY, JSON.stringify({ open: false, seen: 4 }));
    renderSidebar("/");

    expect(assetRows()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Expand the product list" }));
    expect(assetRows()).toHaveLength(4);
  });

  it("ignores a stored value it cannot read, rather than failing to render", () => {
    window.localStorage.setItem(NAV_ASSETS_KEY, "{not json");
    renderSidebar("/");

    expect(assetRows()).toHaveLength(4);
  });

  it("still works when the browser refuses storage entirely", () => {
    const read = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("storage disabled");
      });
    const write = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("storage disabled");
      });

    try {
      renderSidebar("/");
      expect(assetRows()).toHaveLength(4);
      fireEvent.click(screen.getByRole("button", { name: "Collapse the product list" }));
      expect(assetRows()).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "Expand the product list" }));
      expect(assetRows()).toHaveLength(4);
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  });

  it("starts collapsed in the small-screen drawer, where the list is in the way", () => {
    renderShell("/");
    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));

    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    expect(assetRows(drawer)).toHaveLength(0);
    expect(
      within(drawer).getByRole("button", { name: "Expand the product list" }),
    ).toBeInTheDocument();
    expect(assetRows()).toHaveLength(4);
  });
});

describe("the small-screen drawer", () => {
  // jsdom's window is 1024px wide. From `md` up the shell hides the menu
  // button and leaves focus where it is, so these run on a narrower screen.
  beforeEach(() => {
    vi.stubGlobal("matchMedia", (media: string) => ({
      media, matches: false, addEventListener: () => {}, removeEventListener: () => {},
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("opens from the menu button and closes on Escape", () => {
    renderShell("/");

    expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    expect(within(drawer).getByRole("link", { name: "Portfolio" })).toHaveAttribute(
      "href",
      "/assets",
    );

    expect(within(drawer).getByRole("button", { name: "Close" })).toHaveFocus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Open navigation" })).toHaveFocus();
    expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull();
  });

  it("cancels pending Search when the drawer opens and keeps the page inert", async () => {
    renderShell("/");
    const opener = screen.getByRole("button", { name: "Open navigation" });
    const main = screen.getByRole("main");
    try {
      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      await paletteLoad.started;
      expect(main.closest("[inert]")).toBeNull();
      fireEvent.click(opener);
      expect(screen.getByRole("dialog", { name: "Navigation" })).toBeVisible();

      await act(async () => {
        paletteLoad.finish();
        await import("@/components/CommandPalette");
      });
      expect(screen.queryByRole("dialog", { name: "Search pages and products" })).toBeNull();
      expect(main.closest("[inert]")).not.toBeNull();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(opener).toHaveFocus();
      expect(main.closest("[inert]")).toBeNull();
    } finally {
      paletteLoad.finish();
    }
  });

  it("closes on the backdrop and on any navigation, so it is never a dead end", () => {
    renderShell("/");

    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    fireEvent.click(screen.getByRole("button", { name: "Close navigation" }));
    expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    const utilities = within(drawer).getByRole("navigation", { name: "Workspace" });
    fireEvent.click(within(utilities).getByRole("link", { name: "Settings" }));
    expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull();
  });
});

describe("the theme toggle", () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.classList.remove("light");
  });

  afterEach(() => {
    window.localStorage.clear();
    document.documentElement.classList.remove("light");
  });

  it("flips the document class and remembers the choice", () => {
    const view = renderShell("/");

    expect(document.documentElement.classList.contains("light")).toBe(false);

    // Two toggles are in the DOM at once by design (the desktop column and the
    // small-screen drawer's source).
    fireEvent.click(screen.getAllByRole("button", { name: "Switch to light theme" })[0]!);
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");

    fireEvent.click(screen.getAllByRole("button", { name: "Switch to dark theme" })[0]!);
    expect(document.documentElement.classList.contains("light")).toBe(false);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

    // The class comes off with the shell: `/wall` renders outside it and the
    // TV's tokens assume the dark emissive palette.
    fireEvent.click(screen.getAllByRole("button", { name: "Switch to light theme" })[0]!);
    expect(document.documentElement.classList.contains("light")).toBe(true);
    view.unmount();
    expect(document.documentElement.classList.contains("light")).toBe(false);
  });

  it("restores the stored choice on the next mount", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    renderShell("/");
    expect(document.documentElement.classList.contains("light")).toBe(true);
  });

  it("redraws an asset's icon for the new theme in the sidebar", async () => {
    const light = "https://meadow.example/icon.png";
    const dark = "https://meadow.example/icon-dark.png";
    state.assets = [asset("meadow.example", "Meadow Board", { icons: { light, dark, readAt: "2026-09-01T04:00:00.000Z", outcome: "read" } })];
    renderShell("/");
    const icon = () => assetRows()[0]!.querySelector("[data-property-favicon] img");

    expect(icon()).toHaveAttribute("src", dark);
    fireEvent.click(screen.getAllByRole("button", { name: "Switch to light theme" })[0]!);
    await waitFor(() => expect(icon()).toHaveAttribute("src", light));
    fireEvent.click(screen.getAllByRole("button", { name: "Switch to dark theme" })[0]!);
    await waitFor(() => expect(icon()).toHaveAttribute("src", dark));
  });
});

/** The one path in the app that answers by moving. */
function CurrentPath() {
  const { pathname, hash } = useLocation();
  return <span data-testid="path">{`${pathname}${hash}`}</span>;
}

describe("/properties is the older spelling of /assets", () => {
  // `/assets` is canonical; `/properties` stays an alias so no link written
  // either way can 404.
  it("redirects an asset page and keeps the deep link's hash", () => {
    render(
      <MemoryRouter initialEntries={["/properties/meadow.example#timeline"]}>
        <Routes>
          <Route path="/properties/:id" element={<PropertyRedirect />} />
          <Route path="/assets/:id" element={<CurrentPath />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </MemoryRouter>,
    );

    // An alert's change chip lands on #timeline and a matrix cell on #integrations.
    expect(screen.getByTestId("path")).toHaveTextContent("/assets/meadow.example#timeline");
  });

  it("redirects the index too", () => {
    render(
      <MemoryRouter initialEntries={["/properties"]}>
        <Routes>
          <Route path="/properties" element={<AliasRedirect to="/assets" />} />
          <Route path="/assets" element={<CurrentPath />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId("path")).toHaveTextContent("/assets");
  });
});

describe("PageHeader", () => {
  it("renders the title as the page's one h1, with its breadcrumb, meta, and actions", () => {
    render(
      <MemoryRouter>
        <PageHeader
          title="Financials"
          description="What the portfolio earned."
          breadcrumb={[{ label: "Portfolio", to: "/assets" }]}
          meta={<span>2026-08</span>}
          actions={<button type="button">Export</button>}
        >
          <p>tabs go here</p>
        </PageHeader>
      </MemoryRouter>,
    );

    expect(screen.getByRole("heading", { level: 1, name: "Financials" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Portfolio" })).toHaveAttribute(
      "href",
      "/assets",
    );
    expect(screen.getByText("What the portfolio earned.")).toBeInTheDocument();
    expect(screen.getByText("2026-08")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export" })).toBeInTheDocument();
    expect(screen.getByText("tabs go here")).toBeInTheDocument();
  });

  it("draws no breadcrumb nav when there is nowhere above the page", () => {
    render(
      <MemoryRouter>
        <PageHeader title="Home" />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  });
});

/** The provider card plus the sidebar's expiry dot is the ceiling for an
 * expiring shared credential. On a small screen the sidebar is behind a Menu
 * button, so the mark travels to the bar: same predicate, same sentence. */
describe("the small-screen bar carries the nav's own mark", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const providers = (expiresAt: string | null) => ({
    providers: [
      {
        provider: { id: "dataforseo", label: "DataForSEO" },
        credential: {
          metadata: {
            account: null,
            scopes: [],
            connectedAt: null,
            expiresAt,
            expirySource: "operator",
          },
        },
      },
    ],
  });

  it("says nothing while no credential is close", () => {
    state.credentials = providers(new Date(Date.now() + 90 * DAY).toISOString());
    const { container } = renderShell("/");
    expect(container.querySelector("[data-nav-alarm]")).toBeNull();
  });

  it("wears the same dot and the same sentence the hidden sidebar would have", () => {
    // A minute past nine whole days, so the countdown's floor reads 9 rather
    // than losing one to the clock ticking between the fixture and the render.
    state.credentials = providers(new Date(Date.now() + 9 * DAY + 60_000).toISOString());
    const { container } = renderShell("/");

    const alarm = container.querySelector("[data-nav-alarm]") as HTMLElement;
    expect(alarm.getAttribute("data-nav-alarm")).toBe("warn");
    expect(alarm.getAttribute("title")).toBe("DataForSEO — expires in 9 days");
    // The sidebar rendered beside it says exactly the same thing.
    expect(
      within(
        container.querySelector("[data-app-sidebar]") as HTMLElement,
      ).getByTitle("DataForSEO — expires in 9 days"),
    ).toBeTruthy();
  });

  it("escalates with the credential rather than inventing a scale of its own", () => {
    state.credentials = providers(new Date(Date.now() - DAY).toISOString());
    const { container } = renderShell("/");
    expect(
      container.querySelector("[data-nav-alarm]")?.getAttribute("data-nav-alarm"),
    ).toBe("error");
  });

  it("marks System health while a total is missing a source, and only then", () => {
    const marks = (container: HTMLElement) => [...container.querySelectorAll('[data-app-sidebar] a[href="/health"] .nav-credential-dot')];
    state.wall = { attention: [], operator: { unreadProjects: [], capturedAt: null } as unknown as WallPayload["operator"] };
    const whole = renderShell("/");
    expect(marks(whole.container)).toHaveLength(0);
    expect(whole.container.querySelector("[data-nav-alarm]")).toBeNull();
    whole.unmount();

    state.wall = { attention: [], operator: { unreadProjects: ["Meadow Board"], capturedAt: null } as unknown as WallPayload["operator"] };
    const short = renderShell("/");
    expect(marks(short.container)).toHaveLength(1);
    expect(marks(short.container)[0]).toHaveAttribute("title", "Meadow Board: Tasks could not be read");
    expect(short.container.querySelector("[data-nav-alarm]")).toHaveAttribute("data-nav-alarm", "warn");
    short.unmount();

    // One source can have two, so the mark counts problems.
    state.wall.portfolio = { unreadRevenue: [{ asset: "meadow.example", product: "Meadow Board", source: "mediavine-journey", provider: "mediavine",
      timeZone: "UTC", through: "2026-09-22", due: "2026-09-22", gaps: ["2026-09-10"], late: false }] } as unknown as WallPayload["portfolio"];
    expect(marks(renderShell("/").container)[0]).toHaveAttribute("title", "2 problems");
  });

  it("adds no second control — the button under it is still the whole target", () => {
    state.credentials = providers(new Date(Date.now() + 3 * DAY).toISOString());
    const { container } = renderShell("/");
    expect(container.querySelector("[data-nav-alarm]")?.className).toMatch(
      /pointer-events-none/,
    );
    expect(screen.getAllByRole("button", { name: "Open navigation" })).toHaveLength(1);
  });
  /** The wordmark is the phone's Home link; the height is claimed from the
   * row it is already centred in, so nothing moves. */
  it("gives the wordmark the height of the row it sits in", () => {
    state.credentials = providers(null);
    renderShell("/");
    const home = screen
      .getAllByRole("link", { name: "Notice" })
      .filter((link) => !link.closest("[data-app-sidebar]"));
    expect(home).toHaveLength(1);
    expect(home[0]?.className).toContain("min-h-11");
    expect(home[0]?.parentElement?.className).toContain("h-13");
  });
});

// The nav asks for a screen's file when a pointer rests on a link or the
// keyboard reaches it, through the prefetcher `App.tsx` hands the shell. It
// never asks for anything the operator has not pointed at.
describe("the nav fetches a page's code before it is clicked", () => {
  function renderWithPrefetch(path: string) {
    const onPrefetch = vi.fn();
    const { container } = render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<AppShell onPrefetch={onPrefetch} />}>
            <Route path="*" element={<p>page</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const column = container.querySelector<HTMLElement>("[data-app-sidebar]");
    if (!column) throw new Error("no sidebar");
    return { onPrefetch, nav: within(column) };
  }

  it("asks for the page a pointer rests on, and nothing else", () => {
    const { onPrefetch, nav } = renderWithPrefetch("/");
    expect(onPrefetch).not.toHaveBeenCalled();

    fireEvent.pointerEnter(nav.getByRole("link", { name: "Alerts" }));
    expect(onPrefetch).toHaveBeenCalledTimes(1);
    expect(onPrefetch).toHaveBeenLastCalledWith("/alerts");

    fireEvent.pointerEnter(nav.getByRole("link", { name: "Portfolio" }));
    expect(onPrefetch).toHaveBeenLastCalledWith("/assets");
    fireEvent.pointerEnter(nav.getByRole("link", { name: "Meadow Board" }));
    expect(onPrefetch).toHaveBeenLastCalledWith("/assets/meadow.example");
    fireEvent.pointerEnter(nav.getByRole("link", { name: "Add a product" }));
    expect(onPrefetch).toHaveBeenLastCalledWith("/assets/new");
    fireEvent.pointerEnter(nav.getByRole("link", { name: "TV dashboard" }));
    expect(onPrefetch).toHaveBeenLastCalledWith("/wall");
  });

  it("asks when the keyboard focuses a link, so Tab-then-Enter is fast too", () => {
    const { onPrefetch, nav } = renderWithPrefetch("/");
    fireEvent.focus(nav.getByRole("link", { name: "Integrations" }));
    expect(onPrefetch).toHaveBeenLastCalledWith("/integrations");
    fireEvent.focus(nav.getByRole("link", { name: "Settings" }));
    expect(onPrefetch).toHaveBeenLastCalledWith("/settings");
  });

  it("does nothing, and breaks nothing, for a sidebar with no prefetcher", () => {
    renderSidebar("/");
    expect(() =>
      fireEvent.pointerEnter(screen.getByRole("link", { name: "Alerts" })),
    ).not.toThrow();
  });
});
