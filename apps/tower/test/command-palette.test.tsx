import { fireEvent, render, screen, within } from "./render";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetCard, WallPayload } from "@shared/wall";

const state = vi.hoisted(() => ({ assets: [] as AssetCard[] }));

// Tasks, and a typed task id, are offered once a task source is connected.
vi.mock("@/hooks/useTaskSource", () => import("./task-source-mock"));
vi.mock("@/hooks/useIntegrationHealth", () => import("./integration-health-mock"));

vi.mock("@/hooks/useWall", () => ({
  useWall: () => ({
    data: { assets: state.assets } as unknown as WallPayload,
    isPending: false,
    isError: false,
  }),
}));

// The Integrations entry wears a dot when a credential is about to expire, so
// the sidebar reads the provider payload too. Mocked for the same reason.
vi.mock("@/hooks/useIntegrationProviders", () => ({
  INTEGRATION_PROVIDERS_KEY: ["integration-providers"],
  useIntegrationProviders: () => ({ data: undefined, isPending: true, isError: false }),
}));

import { AppShell } from "@/components/AppShell";
import { PALETTE_RECENT_KEY } from "@/components/CommandPalette";
import { loadCommandPalette } from "./lazy-code";
import { resetTaskSourceMock, taskSourceMock } from "./task-source-mock";

// The palette's code arrives on first open. These cases are about the
// palette once it is here; the first press before that is `lazy-parts.test.tsx`'s.
beforeAll(loadCommandPalette);

// The command palette: the shortcut reaches the operator wherever they are on
// the desk, a page and an asset are both listed, Enter actually moves the
// router, and the palette exists nowhere near `/wall`.

function asset(id: string, displayName: string, worstSeverity: AssetCard["worstSeverity"] = null) {
  // `status` is here because the sidebar lists these same assets and reads
  // the lifecycle stage off every row; the store's column is NOT NULL. The
  // reported-once fields decide where a site opens (`sitePath`).
  return {
    id, displayName, worstSeverity, status: "live",
    activeUsers: { series: [{ t: "2026-09-01", v: 12 }], provisionalFrom: null, collectedAt: null },
  } as AssetCard;
}

const ASSETS = [
  asset("meadow.example", "Meadow Board", "warn"),
  asset("ferns.example", "Fern Index"),
  asset("acorn.example", "Acorn Atlas"),
];

/** The one path in the app that answers by moving. */
function CurrentPath() {
  const { pathname, search } = useLocation();
  return <><span data-testid="path">{pathname}</span><span data-testid="search">{search}</span></>;
}

/** The desk shell over a page that prints where it is. `/wall` sits outside
 * the layout route here exactly as it does in `App.tsx`. */
function renderShell(path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="*" element={<CurrentPath />} />
        </Route>
        <Route path="/wall" element={<p>the television</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

function openWithShortcut() {
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  return screen.getByRole("dialog", { name: "Search pages and products" });
}

function paletteInput() {
  return screen.getByPlaceholderText("Search pages and products…");
}

/** The rows cmdk is currently rendering, in DOM order. */
function rows(): string[] {
  return [...document.querySelectorAll("[cmdk-item]")].map((el) => el.textContent ?? "");
}

beforeEach(() => {
  state.assets = ASSETS;
  resetTaskSourceMock();
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
});

describe("opening and closing", () => {
  it("keeps personal account destinations out of a standalone search", () => {
    renderShell();
    openWithShortcut();
    fireEvent.change(paletteInput(), { target: { value: "personal details" } });
    expect(screen.queryByRole("option", { name: "Profile" })).toBeNull();
  });

  it("opens on ⌘K and on Ctrl+K, from anywhere in the shell", () => {
    renderShell("/financials");

    expect(screen.queryByRole("dialog")).toBeNull();
    openWithShortcut();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(screen.getByRole("dialog", { name: "Search pages and products" })).toBeInTheDocument();
  });

  it("ignores a bare k, so it cannot eat what the operator is typing", () => {
    renderShell();

    fireEvent.keyDown(window, { key: "k" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens from the sidebar button, so a touch operator can reach it too", () => {
    renderShell();

    // Two sidebars are in the DOM by design (the desktop column and the
    // small-screen drawer's source).
    fireEvent.click(screen.getAllByRole("button", { name: /Search/ })[0]!);
    expect(screen.getByRole("dialog", { name: "Search pages and products" })).toBeInTheDocument();
  });

  it("closes on Escape and on the backdrop", () => {
    renderShell();

    openWithShortcut();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    openWithShortcut();
    fireEvent.click(screen.getByRole("button", { name: "Close search pages and products" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("puts focus back where it came from", () => {
    renderShell();

    const trigger = screen.getAllByRole("button", { name: /Search/ })[0]!;
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    // The palette takes focus for its own field and gives it back rather than
    // dropping it on <body>, which would make the next Tab restart at the top.
    expect(document.activeElement).toBe(paletteInput());

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
  });
});

describe("what it lists", () => {
  it("excludes archived assets from both recent and searchable destinations", () => {
    window.localStorage.setItem(PALETTE_RECENT_KEY, JSON.stringify(["asset:meadow.example"]));
    state.assets = ASSETS.map(asset => asset.id === "meadow.example" ? { ...asset, status: "retired" } : asset);
    renderShell();
    openWithShortcut();
    expect(rows().some(row => row.includes("Meadow Board"))).toBe(false);
    expect(rows().some(row => row.includes("Fern Index"))).toBe(true);
    fireEvent.change(paletteInput(), { target: { value: "Meadow Board" } });
    expect(document.querySelector('[cmdk-item][data-value="asset:meadow.example"]')).toBeNull();
  });

  it("offers every page and every asset", () => {
    renderShell();
    openWithShortcut();

    const shown = rows();
    for (const page of [
      "Home",
      "Portfolio",
      "Alerts",
      "Tasks",
      "Money",
      "System health",
      "Settings",
      "TV dashboard",
    ]) {
      expect(shown.some((row) => row.includes(page))).toBe(true);
    }
    for (const { displayName, id } of ASSETS) {
      expect(shown.some((row) => row.includes(displayName) && row.includes(id))).toBe(true);
    }
  });

  it("marks an asset that has an open warning, and only that one", () => {
    renderShell();
    const dialog = openWithShortcut();

    expect(within(dialog).getAllByRole("img", { name: /Warn|Error/ })).toHaveLength(1);
  });

  // The favicon is decoration beside a name that is always there, so it
  // contributes nothing to the row's accessible name.
  it("names an asset row by the asset, not by its favicon", () => {
    renderShell();
    const dialog = openWithShortcut();

    // jsdom concatenates the text nodes with no separator, so the assertion
    // reads run together.
    expect(
      within(dialog).getByRole("option", { name: "Fern Indexferns.example" }),
    ).toBeInTheDocument();
    expect(within(dialog).queryAllByRole("option", { name: /favicon/i })).toHaveLength(0);
    expect(within(dialog).queryByTitle(/favicon/i)).toBeNull();
  });

  it("filters as the operator types", () => {
    renderShell();
    openWithShortcut();

    fireEvent.change(paletteInput(), { target: { value: "fee" } });

    const shown = rows();
    expect(shown.some((row) => row.includes("Fern Index"))).toBe(true);
    expect(shown.some((row) => row.includes("Meadow Board"))).toBe(false);
    expect(shown.some((row) => row.includes("TV dashboard"))).toBe(false);
  });

  it("finds a page by a word that is not its label", () => {
    renderShell();
    openWithShortcut();

    fireEvent.change(paletteInput(), { target: { value: "revenue" } });

    expect(rows().some((row) => row.includes("Money"))).toBe(true);
  });

  it("offers task search when no page or asset matches", () => {
    renderShell();
    openWithShortcut();

    fireEvent.change(paletteInput(), { target: { value: "zzzzzzzz" } });

    expect(screen.queryByText("No page or product matches.")).toBeNull();
    expect(screen.getByText("Search tasks for “zzzzzzzz”")).toBeInTheDocument();
  });
});

describe("navigating", () => {
  it("moves the router on Enter and closes behind itself", () => {
    renderShell();
    openWithShortcut();

    fireEvent.change(paletteInput(), { target: { value: "meadow board" } });
    fireEvent.keyDown(paletteInput(), { key: "Enter" });

    expect(screen.getByTestId("path")).toHaveTextContent("/assets/meadow.example");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("moves the router on a click", () => {
    renderShell();
    const dialog = openWithShortcut();

    fireEvent.click(within(dialog).getByText("Money"));

    expect(screen.getByTestId("path")).toHaveTextContent("/financials");
  });

  it("opens Arrange on the Assets page from Arrange the assets, found by reorder too", () => {
    renderShell();
    const dialog = openWithShortcut();

    fireEvent.change(paletteInput(), { target: { value: "reorder" } });
    fireEvent.click(within(dialog).getByText("Arrange products"));

    expect(screen.getByTestId("path")).toHaveTextContent("/assets");
    expect(screen.getByTestId("search")).toHaveTextContent("?arrange=1");
  });

  it.each(["ro-d298", "river7-z9.12.3"])("opens task %s from the keyboard", id => {
    renderShell();
    openWithShortcut();

    fireEvent.change(paletteInput(), { target: { value: id } });

    expect(rows()).toEqual([`Open task ${id}Enter`]);
    // A force-mounted row is the only thing left on screen, so the empty
    // state must not be here.
    expect(screen.queryByText("No page or product matches.")).toBeNull();

    fireEvent.keyDown(paletteInput(), { key: "Enter" });
    expect(screen.getByTestId("path")).toHaveTextContent(`/tasks/${id}`);
  });

  it("offers Tasks and task IDs even before the core hub has been read", () => {
    taskSourceMock.connected = null;
    renderShell();
    openWithShortcut();
    expect(rows()).toContain("Tasks");
    fireEvent.change(paletteInput(), { target: { value: "ro-d298" } });
    expect(rows()).toEqual(["Open task ro-d298Enter"]);
  });

  it("does not mistake an ordinary word for a task id", () => {
    renderShell();
    openWithShortcut();

    fireEvent.change(paletteInput(), { target: { value: "financials" } });
    expect(screen.queryByText(/on the work board/)).toBeNull();
  });
});

describe("recents", () => {
  it("remembers what was chosen and offers it first next time", () => {
    const view = renderShell();
    const dialog = openWithShortcut();
    fireEvent.click(within(dialog).getByText("System health"));

    expect(JSON.parse(window.localStorage.getItem(PALETTE_RECENT_KEY) ?? "[]")).toEqual([
      "page:System health",
    ]);

    openWithShortcut();
    const first = rows()[0] ?? "";
    expect(first).toContain("System health");
    expect(rows().filter((row) => row.includes("System health"))).toHaveLength(1);

    view.unmount();
  });

  it("survives a store that refuses to answer", () => {
    window.localStorage.setItem(PALETTE_RECENT_KEY, "{not json");
    renderShell();

    // A broken convenience is not an outage.
    const dialog = openWithShortcut();
    expect(within(dialog).getByText("Home")).toBeInTheDocument();
  });

  it("does not remember a task lookup, which is not a place", () => {
    renderShell();
    openWithShortcut();

    fireEvent.change(paletteInput(), { target: { value: "ro-d298" } });
    fireEvent.keyDown(paletteInput(), { key: "Enter" });

    expect(window.localStorage.getItem(PALETTE_RECENT_KEY)).toBeNull();
  });
});

describe("the television has no palette", () => {
  it("does not mount on /wall, which renders outside the shell", () => {
    renderShell("/wall");

    expect(screen.getByText("the television")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Search/ })).toBeNull();
    // No shortcut either, because the handler is mounted by the shell.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});


it("opens an encoded searched board for ordinary words without remembering the lookup", () => {
  renderShell();
  openWithShortcut();
  const query = '  Retry API: (v2) & #  ';
  fireEvent.change(paletteInput(), { target: { value: query } });
  expect(screen.queryByText(/Open task/)).toBeNull();
  fireEvent.keyDown(paletteInput(), { key: "Enter" });
  expect(screen.getByTestId("path")).toHaveTextContent(/^\/tasks$/);
  expect(new URLSearchParams(screen.getByTestId("search").textContent ?? '').get('q')).toBe(query.trim());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(window.localStorage.getItem(PALETTE_RECENT_KEY)).toBeNull();
});
