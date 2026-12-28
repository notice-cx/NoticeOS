import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "./render";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertRuleStatsPayload } from "@shared/alert-rules";
import type { IntegrationsMatrix } from "@shared/integrations";
import type { InstallationFacts } from "@shared/installation";
import type { SettingsPayload } from "@shared/settings";
import type { TaskServiceStatus } from "@shared/tasks";
import { configSaveReply } from "./config-save-reply";
import * as configDeclarations from "@shared/config-registers";
import type { AssetCard, WallPayload } from "@shared/wall";
import { DEFAULT_WALL_LAYOUT, WALL_PRESETS, type WallConfig } from "@shared/wall-layout";
import { SAVED_COLUMN_LAYOUT } from "./saved-wall-layout";
import type { WorkPayload } from "@shared/work";
import type { RuleBacktest } from "@noticeos/contract";
import { storageKey } from "@/lib/browser-storage";

// Sonner is mocked because the toast is not the subject: the request the Save
// makes is.
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const state = vi.hoisted(() => ({
  settings: null as SettingsPayload | null,
  integrations: null as IntegrationsMatrix | null,
  writable: { writable: true, reason: null as string | null },
  /** The portfolio the alert-rule replay picks its asset from. Null is a page
   * that has not read the Wall yet. */
  wall: null as WallPayload | null,
  /** What each rule has cost. Null is a read that has not answered, and the
   * record block then renders nothing. */
  ruleStats: null as AlertRuleStatsPayload | null,
  ruleStatsError: false,
  /** The task board, where the hourly reconciliation's finding reaches this
   * page. Null is a board that has not answered, and the page marks nothing. */
  work: null as WorkPayload | null,
  /** The installation as its host sees it; null is a lane that has not answered. */
  installation: null as InstallationFacts | null,
  /** A case about repainting runs the real clock; every other case reads one instant. */
  liveClock: false,
  /** How many times the page itself rendered (it reads its settings once a render). */
  pageRenders: 0,
  /** Where the tasks live; undefined is a status the page has not read. */
  service: undefined as TaskServiceStatus | undefined,
}));

vi.mock("@/hooks/useTaskService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useTaskService")>();
  return { ...actual, useTaskService: () => ({ data: state.service, isPending: state.service === undefined }) };
});
vi.mock("@/hooks/useInstallation", () => ({
  useInstallation: () => ({ data: state.installation ?? undefined, isError: false, isFetching: false, error: null, refetch: () => {} }),
}));

vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => (state.pageRenders++, {
    data: state.settings,
    isPending: state.settings === null,
    isError: false,
  }),
}));

vi.mock("@/hooks/useIntegrations", () => ({
  useIntegrations: () => ({ data: state.integrations }),
}));

vi.mock("@/hooks/useConfigWritable", () => ({
  useConfigWritable: () => state.writable,
}));

vi.mock("@/hooks/useNow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useNow")>();
  return { useNow: (intervalMs?: number) => state.liveClock ? actual.useNow(intervalMs) : Date.parse("2026-09-04T12:00:00.000Z") };
});

vi.mock("@/hooks/useWall", () => ({
  useWall: () => ({ data: state.wall }),
}));

vi.mock("@/hooks/useWork", () => ({
  useWork: () => ({ data: state.work ?? undefined }),
}));

vi.mock("@/hooks/useAlertRuleStats", () => ({
  useAlertRuleStats: () => ({
    data: state.ruleStats,
    isError: state.ruleStatsError,
  }),
}));

import { SettingsRoute } from "@/routes/SettingsRoute";
import { SETTINGS_TABS, settingsPath, type SettingsTab } from "@/routes/settings/SettingsTabs";
import { resetTaskSourceMock, taskSourceMock } from "./task-source-mock";

vi.mock("@/hooks/useTaskSource", () => import("./task-source-mock"));

const READ_ONLY_REASON =
  "This deployment has no filesystem: file-owned settings are read-only here. " +
  "Start NoticeOS (pnpm os:start) to edit them, or edit the file and redeploy.";

function payload(overrides: Partial<SettingsPayload> = {}): SettingsPayload {
  return {
    generatedAt: "2026-09-04T12:00:00.000Z",
    discordRevenue: false,
    portfolioReview: { owner: "config/constants.json", assetIds: null, assets: [] },
    clock: {
      owner: "config/constants.json",
      timeZone: "America/Los_Angeles",
      chosen: true,
    },
    dashboard: {
      countdown: {
        emoji: "🚀",
        label: "Launch day",
        targetAt: "2027-01-01T00:00:00.000Z",
      },
    },
    budget: {
      owner: "config/constants.json",
      knobs: [
        {
          key: "monthly_caps.data_usd",
          pointer: "/monthly_caps/data_usd",
          label: "Monthly data cap",
          jargon: "monthly_caps.data_usd",
          value: 25,
          unit: "usd",
        },
        {
          key: "operator_rate_usd_per_min",
          pointer: "/operator_rate_usd_per_min",
          label: "Value of your time",
          jargon: "operator_rate_usd_per_min",
          value: 2,
          unit: "usd_per_min",
        },
        {
          key: "finding_floor_usd_per_month",
          pointer: "/finding_floor_usd_per_month",
          label: "Smallest finding to show",
          jargon: "finding_floor_usd_per_month",
          value: 25,
          unit: "usd",
        },
      ],
    },
    alertRules: {
      owner: "config/constants.json",
      knobs: [
        {
          key: "alpha",
          label: "Anomaly sensitivity",
          jargon: "alpha",
          value: "0.01",
          explain: "How unlikely a drop must be before an alert fires.",
          owner: "config/constants.json",
          pointer: "/flag_defaults/alpha",
          raw: 0.01,
        },
        {
          key: "max_window_days",
          label: "Longest window",
          jargon: "max_window_days",
          value: "14",
          explain: "Quieter metrics pool up to this many days",
          owner: "config/constants.json",
          pointer: "/flag_defaults/max_window_days",
          raw: 14,
        },
      ],
    },
    collection: {
      knobs: [
        { key: "panel-refresh-window", value: 35 },
        { key: "panel-freshness-bar", value: 7 },
      ],
      pullOwner: "config/pull.json",
      schedules: null,
      pullAssets: [
        { asset: "meadow.example", url: "https://meadow.example/api/internal/metrics", enabled: true },
        { asset: "northwind.example", url: "https://northwind.example/api/admin/overview", enabled: false },
      ],
    },
    sources: {
      owner: "config/integrations.json",
      rows: [
        { id: "ga4", label: "Google Analytics 4", scope: "property", layer: "provider", credential: "shared" },
        {
          id: "operator-notify",
          label: "Operator notifications",
          scope: "portfolio",
          layer: "os",
          credential: "per-property",
        },
      ],
    },
    entities: {
      owner: "config/entities.json",
      rows: [
        {
          slug: "example-ventures",
          name: "Example Ventures LLC",
          form: "LLC",
          jurisdiction: "US-DE",
          assets: ["meadow.example"],
        },
      ],
    },
    taskHub: {
      owner: "config/beads.json",
      spokes: [
        { asset: "root-os", prefix: "ro", database: "ro", repo: "." },
        { asset: "meadow.example", prefix: "md", database: "md", repo: "../meadow.example" },
      ],
      local: true,
    },
    ...overrides,
  };
}

/** The assets the OS knows, as the integrations matrix reports them: the only
 * source of "which asset ids exist" this page has. */
function assetRefs(...ids: string[]) {
  return ids.map((id) => ({ id, displayName: id, isOs: false }));
}

function matrix(
  spentUsd: number,
  period = "2026-09",
  assets: ReturnType<typeof assetRefs> = [],
  /** Data sources some asset has no entry for. Empty is the healthy state. */
  undeclared: { laneId: string; label: string; assets: string[] }[] = [],
): IntegrationsMatrix {
  return {
    generatedAt: "2026-09-04T12:00:00.000Z",
    owner: "config/integrations.json",
    catalog: [],
    derivedLanes: [],
    assets,
    undeclared,
    cells: {},
    summary: {
      counts: { live: 0, degraded: 0, "needs-setup": 0, skipped: 0, "not-applicable": 0 },
      total: 0,
      needsAttention: 0,
    },
    sharedCredential: { lanes: 0, propertySetups: 0 },
    dataSpend: { period, spentUsd, capUsd: 25, byAsset: [] },
  } as unknown as IntegrationsMatrix;
}

interface Call {
  url: string;
  method: string;
  body: unknown;
}

/** The write lane returns the same acknowledgement as the store-backed route. */
function stubFetch(reply?: { status: number; body: unknown }): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({
        url: String(input),
        method,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(JSON.stringify(reply ? reply.body : configSaveReply(init)), {
        status: reply?.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return calls;
}

let initialSection = "clock";

function LocationState() {
  const { pathname, hash } = useLocation();
  return <output data-testid="settings-location">{pathname}{hash}</output>;
}

/** The tab bar, and the href of every tab on it. */
function tabList() {
  return screen.getByRole("tablist", { name: "Settings sections" });
}
function tabHrefs() {
  return within(tabList()).getAllByRole("tab").map((tab) => tab.getAttribute("href"));
}
function selectedTabHref() {
  return within(tabList()).getAllByRole("tab").find((tab) => tab.getAttribute("aria-selected") === "true")?.getAttribute("href");
}

function pickSection(id: SettingsTab) {
  const tab = within(tabList()).getAllByRole("tab").find((tab) => tab.getAttribute("href") === settingsPath(id));
  expect(tab, id).toBeDefined();
  fireEvent.click(tab!);
}

/** A tab opens at its own URL; anything else (`clock`, `budget`, a section's
 * old name) is a hash on `/settings`, as a link from before the tabs reads. */
function addressOf(section: string): string {
  if (section.startsWith("/")) return section;
  return (SETTINGS_TABS as readonly string[]).includes(section)
    ? settingsPath(section as SettingsTab)
    : `/settings${section ? `#${section}` : ""}`;
}

/** `client` is the desk's query cache, for a case about what it already holds. */
function renderPage(section = initialSection, client = new QueryClient({ defaultOptions: { queries: { retry: false } } }), controls?: ReactNode) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[addressOf(section)]}>
        <Routes>
          <Route path="/settings/:tab?" element={<SettingsRoute />} />
          <Route path="*" element={null} />
        </Routes>
        <LocationState />
        {controls}
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  initialSection = "clock";
  state.settings = payload();
  state.integrations = matrix(11.4);
  state.writable = { writable: true, reason: null };
  state.wall = null;
  state.ruleStats = null;
  state.ruleStatsError = false;
  state.work = null;
  state.installation = null;
  state.liveClock = false;
  state.pageRenders = 0;
  toasts.success.mockReset();
  toasts.error.mockReset();
});

afterEach(() => {
  window.localStorage.removeItem(storageKey("view"));
  vi.unstubAllGlobals();
});

describe("/settings", () => {
  it("repaints only its clock and countdown each second, not the page", async () => {
    vi.useFakeTimers();
    try {
      state.liveClock = true;
      for (const section of ["clock", "tv-dashboard"]) {
        const { unmount } = renderPage(section);
        const settled = state.pageRenders;
        // A second at a time, so each tick is its own update, as in a browser.
        for (let second = 0; second < 60; second++) await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        expect(state.pageRenders - settled, section).toBeLessThanOrEqual(2);
        unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows where the installation lives, who can reach it, its version and the command that updates it", () => {
    stubFetch();
    const facts: InstallationFacts = { folder: "/srv/noticeos", tower: { address: "0.0.0.0", port: 5180 }, postgresPort: 5432,
      launcher: "/srv/noticeos/noticeos", commit: "a".repeat(40), live: false, published: "b".repeat(40) };
    state.installation = facts;
    const { container, unmount } = renderPage("installation");
    const section = within(container.querySelector("#installation") as HTMLElement);
    expect(section.getByText("/srv/noticeos")).toBeVisible();
    expect(section.getByText("0.0.0.0:5180")).toBeVisible();
    expect(section.getByText("Every device on your network.")).toBeVisible();
    expect(section.getByText("Postgres 5432")).toBeVisible();
    // The line under the tabs names a fixed version, so the panel does not repeat it.
    expect(section.queryByText("Checkout commit")).toBeNull();
    expect(container.querySelector("#installation")).not.toHaveTextContent("aaaaaaa");
    expect(section.getByText("Newer version published")).toBeVisible();
    expect(container.querySelector('[data-installation-command="update"]')).toHaveTextContent("/srv/noticeos/noticeos update");
    expect(container.querySelector('[data-installation-command="status"]')).toHaveTextContent("/srv/noticeos/noticeos status");
    expect(section.getByText("no good copy yet")).toBeVisible();
    unmount();

    // From a checkout, current, with the stack not yet told its folder.
    state.installation = { ...facts, folder: null, tower: { address: "127.0.0.1", port: 5173 }, launcher: null, published: facts.commit };
    const checkout = renderPage("installation");
    const own = within(checkout.container.querySelector("#installation") as HTMLElement);
    expect(own.getByText("Current")).toBeVisible();
    expect(own.getByText("This machine only.")).toBeVisible();
    expect(checkout.container.querySelector('[data-installation-command="apply"]')).toHaveTextContent("pnpm os:apply");
    expect(checkout.container.querySelector('[data-installation-command="status"]')).toHaveTextContent("pnpm os:status");
    expect(checkout.container.querySelector('[data-installation-command="update"]')).toBeNull();
    checkout.unmount();

    state.installation = { ...facts, live: true, published: null };
    const live = renderPage("installation");
    const source = within(live.container.querySelector("#installation") as HTMLElement);
    expect(source.getByText("Live source")).toBeVisible();
    expect(source.getByText("a".repeat(12))).toBeVisible();
  });

  it.each([
    ["2026-09-03T04:00:00.000Z", "0 4 * * *", true, "Missed", "text-warn"],
    ["2026-09-02T04:00:00.000Z", "0 4 * * *", true, "Failed", "text-error"],
    ["2026-08-30T04:00:00.000Z", "0 4 * * 0", true, null, null],
    ["2026-08-30T04:00:00.000Z", "0 4 * * *", false, "Off", null],
  ])("uses backup schedule health in Installation after %s", (good, cron, enabled, label, tone) => {
    stubFetch();
    state.installation = { folder: null, tower: null, postgresPort: null, launcher: null, commit: null, live: false, published: null };
    state.wall = { ...wall([]), system: {
      assetId: null, hasPulse: false, spendTodayUsd: 0, dailyCapUsd: 1,
      ingest: { fresh: 0, stale: 0, notExpected: 0, expected: 0 },
      scheduledLanes: [], backupLastGoodAt: good, backupSchedule: { enabled, cron },
    } };
    const { container } = renderPage("installation");
    const section = within(container.querySelector("#installation") as HTMLElement);
    const chip = container.querySelector('[data-status-for="installation:backup"]');
    if (tone) {
      expect(chip).toHaveTextContent(label!);
      expect(chip).toHaveClass(tone);
    } else {
      expect(chip).toBeNull();
      if (label) expect(section.getByText(label)).toBeVisible();
    }
    // A weekly backup must not inherit a separate daily-age warning.
    expect(container.querySelector('[data-age-glyph="stale"]')).toBeNull();
  });

  it.each([
    ["retention", "Backup cleanup failed", /^last good copy \S+ ago$/],
    ["offsite", "Offsite copy failed", /^last good copy \S+ ago, only on this machine$/],
  ] as const)("ages the last good backup by a run that failed at %s after saving it", (stage, label, copy) => {
    stubFetch();
    state.installation = { folder: null, tower: null, postgresPort: null, launcher: null, commit: null, live: false, published: null };
    const night = "2026-09-03T04:00:00.000Z", backupFailure = { stage, cause: "stage_failed" };
    state.wall = { ...wall([]), system: {
      assetId: null, hasPulse: false, spendTodayUsd: 0, dailyCapUsd: 1,
      ingest: { fresh: 0, stale: 0, notExpected: 0, expected: 0 },
      scheduledLanes: [{ job: "backup", outcome: "failed", startedAt: night, lastRanAt: null, failedRuns: 1, failingSince: night, backupFailure }],
      backupLastGoodAt: night, backupLastGoodFailure: backupFailure, backupSchedule: { enabled: true, cron: "0 4 * * 4" },
    } };
    const { container } = renderPage("installation");
    expect(container.querySelector('[data-status-for="installation:backup"]')).toHaveTextContent(label);
    expect(within(container.querySelector("#installation") as HTMLElement).getByText(copy)).toBeVisible();
  });

  it("is sectioned by the desk's tabs, one tab and one URL per section, with no second navigator", () => {
    stubFetch();
    const { container } = renderPage();

    // The page's only navigation is the tab bar: no in-page list of links
    // beside the content duplicating the app's own sidebar.
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
    expect(tabHrefs()).toEqual([
      "/settings",
      "/settings/ai",
      "/settings/alert-rules",
      "/settings/notifications",
      "/settings/data-collection",
      "/settings/tv-dashboard",
      "/settings/ownership",
      "/settings/task-projects",
      "/settings/installation",
    ]);

    for (const id of ["general", "ai", "alert-rules", "notifications", "data-collection", "tv-dashboard", "ownership", "task-projects"] as const) {
      pickSection(id);
      expect(container.querySelector(`#${id}`), `tab #${id} is missing`).not.toBeNull();
      expect(container.querySelectorAll("[data-settings-tab]")).toHaveLength(1);
      expect(screen.getByTestId("settings-location")).toHaveTextContent(new RegExp(`^${settingsPath(id)}$`));
      expect(selectedTabHref()).toBe(settingsPath(id));
      // The panel names the tab that shows it.
      const panel = screen.getByRole("tabpanel");
      expect(panel).toHaveAttribute("aria-labelledby", `settings-tab-${id}`);
      expect(document.getElementById(`settings-tab-${id}`)).toHaveAttribute("aria-selected", "true");
    }
  });

  it("saves and undoes Discord daily revenue notifications from Settings", async () => {
    const calls = stubFetch();
    renderPage("/settings/notifications");
    const panel = screen.getByRole("tabpanel");
    const toggle = within(panel).getByRole("group", { name: "Daily revenue" });
    const on = within(toggle).getByRole("button", { name: "On" });
    const off = within(toggle).getByRole("button", { name: "Off" });
    const writes = () => calls.filter(call => call.method === "PUT");
    expect(off).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(on);
    await waitFor(() => expect(within(panel).getByRole("status")).toHaveTextContent("Saved"));
    expect(writes()[0]).toMatchObject({ url: "/api/config", body: {
      ops: [{ file: "config/constants.json", pointer: "/discord_mediavine_revenue", expect: false, value: true }],
    } });
    expect(on).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(panel).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toMatchObject({ body: { ops: [
      { pointer: "/discord_mediavine_revenue", expect: true, value: false },
    ] } });
    await waitFor(() => expect(within(panel).getByRole("button", { name: "Off" })).toHaveAttribute("aria-pressed", "true"));
  });

  it("uses the same visible settings and addresses in the compact selector", () => {
    stubFetch();
    renderPage();
    const picker = screen.getByRole("combobox", { name: "Settings section" });
    expect(within(picker).getAllByRole("option").map(o => o.getAttribute("value"))).toEqual(tabHrefs());
    fireEvent.change(picker, { target: { value: "/settings/notifications" } });
    expect(selectedTabHref()).toBe("/settings/notifications");
  });

  it("moves between tabs from the keyboard: arrows move focus, Enter opens", () => {
    stubFetch();
    const { container } = renderPage();
    const tabs = within(tabList()).getAllByRole("tab");
    expect(tabs[0]).toHaveAttribute("tabindex", "0");
    expect(tabs.slice(1).every(tab => tab.getAttribute("tabindex") === "-1")).toBe(true);
    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(tabs[1]);
    fireEvent.keyDown(tabs[1]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[1]);
    fireEvent.keyDown(tabs[1]!, { key: "End" });
    expect(document.activeElement).toBe(tabs[tabs.length - 1]);
    fireEvent.keyDown(tabs[tabs.length - 1]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(tabs[0]!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tabs[tabs.length - 1]);
    fireEvent.keyDown(tabs[tabs.length - 1]!, { key: " " });
    expect(screen.getByTestId("settings-location")).toHaveTextContent(/^\/settings\/installation$/);
    expect(container.querySelector("#installation")).not.toBeNull();
  });

  // Links filed before the tabs (a task's FIX line, a bookmark, an older
  // build's link) keep landing on the section they named.
  it.each([
    ["general", "/settings"],
    ["alert-rules", "/settings/alert-rules"],
    ["data-collection", "/settings/data-collection"],
    ["scheduled-jobs", "/settings/data-collection"],
    ["tv-dashboard", "/settings/tv-dashboard"],
    ["entities", "/settings/ownership"],
    ["task-hub", "/settings/task-projects"],
    ["installation", "/settings/installation"],
    ["clock", "/settings#clock"],
    ["budget", "/settings#budget"],
  ])("sends the old address /settings#%s to %s", (hash, landed) => {
    stubFetch();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[`/settings#${hash}`]}>
          <Routes>
            <Route path="/settings/:tab?" element={<SettingsRoute />} />
          </Routes>
          <LocationState />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("settings-location").textContent).toBe(landed);
    expect(selectedTabHref()).toBe(landed.split("#")[0]);
  });

  it("sends a row's hash to the tab that draws it, and a mistyped or hidden tab to General", () => {
    stubFetch();
    const row = renderPage("/settings/alert-rules#budget");
    expect(screen.getByTestId("settings-location").textContent).toBe("/settings#budget");
    row.unmount();
    const mistyped = renderPage("/settings/retired-tab?x=1");
    expect(screen.getByTestId("settings-location").textContent).toBe("/settings");
    expect(mistyped.container.querySelector("#general")).not.toBeNull();
    mistyped.unmount();
    // Members is a hosted workspace owner's tab; this installation is not one.
    renderPage("/settings/members");
    expect(screen.getByTestId("settings-location").textContent).toBe("/settings");
    expect(tabHrefs()).not.toContain("/settings/members");
  });

  // General holds the clock and the budget, and the #budget anchor
  // Integrations' DataForSEO card links to lands on it.

  it("always lists core Task projects, including an unconfigured hub", () => {
    stubFetch();
    try {
      taskSourceMock.connected = null;
      state.settings = payload({ taskHub: { owner: "config/beads.json", spokes: [], local: false } });
      const fresh = renderPage("general");
      expect(tabHrefs()).toEqual(["/settings", "/settings/ai", "/settings/alert-rules", "/settings/notifications", "/settings/data-collection", "/settings/tv-dashboard", "/settings/ownership", "/settings/task-projects", "/settings/installation"]);
      fresh.unmount();
      const connecting = renderPage("task-projects");
      expect(connecting.container.querySelector("#task-projects")).not.toBeNull();
      expect(tabHrefs()).toContain("/settings/task-projects");
      connecting.unmount();
      state.settings = payload();
      renderPage("general");
      expect(tabHrefs()).toContain("/settings/task-projects");
    } finally {
      resetTaskSourceMock();
    }
  });

  // The zone a person most likely means is the one this device runs in.
  it("offers this device's zone first in the time zone list", () => {
    stubFetch();
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      ...new Intl.DateTimeFormat("en-US").resolvedOptions(), timeZone: "Europe/Warsaw",
    });
    // The device zone is re-read at most once a minute: step past the read an
    // earlier case left behind.
    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 3_600_000);
    try {
      renderPage("general");
      const select = screen.getByRole("combobox", { name: /^Time zone/u }) as HTMLSelectElement;
      expect(select.options[0]!.value).toBe("Europe/Warsaw");
      expect(select.options[0]!.textContent).toMatch(/this device$/u);
      expect([...select.options].filter((option) => option.value === "Europe/Warsaw")).toHaveLength(1);
      expect(select).toHaveValue("America/Los_Angeles");
    } finally {
      zone.mockRestore();
      clock.mockRestore();
    }
  });

  it("opens a bookmarked tab directly and falls back safely for an unknown hash", () => {
    stubFetch();
    const first = renderPage("task-projects");
    expect(first.container.querySelector("#task-projects")).not.toBeNull();
    expect(first.container.querySelector("#general")).toBeNull();
    first.unmount();
    const unknown = renderPage("retired-section");
    expect(unknown.container.querySelector("#general")).not.toBeNull();
  });

  it("shows what the timezone decides — yesterday's revenue date and the current month — as values", async () => {
    const calls = stubFetch();
    const { container } = renderPage();
    const value = (label: string) =>
      container.querySelector(`[data-zone-value="${label}"]`)?.textContent;

    expect(value("Yesterday's revenue")).toBe("Sep 3, 2026");
    expect(value("Current month")).toBe("September 2026");
    expect(value("Now")).toMatch(/PT$/u);
    fireEvent.change(screen.getByRole("combobox", { name: /^Time zone/u }), {
      target: { value: "Pacific/Kiritimati" },
    });
    await waitFor(() => expect(value("Yesterday's revenue")).toBe("Sep 4, 2026"));
    // Finish this pick's save before the next test replaces its transport.
    await waitFor(() => expect(within(container.querySelector("#clock") as HTMLElement).getByRole("status")).toHaveTextContent("Saved"));
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    expect(calls.find((call) => call.method === "PUT")!.body).toMatchObject({
      ops: [{ pointer: "/os_time_zone", expect: "America/Los_Angeles", value: "Pacific/Kiritimati" }],
    });
    expect(screen.queryByRole("button", { name: "About time & timezone" })).toBeNull();
  });

  it("saves the timezone the moment it is picked, with Saved and Undo beside it", async () => {
    const calls = stubFetch();
    renderPage();
    const clock = document.querySelector("#clock") as HTMLElement;
    expect(within(clock).queryByRole("button", { name: "Save" })).toBeNull();

    fireEvent.change(within(clock).getByLabelText(/^Time zone/u), {
      target: { value: "Europe/Warsaw" },
    });

    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    const puts = () => calls.filter((c) => c.method === "PUT");
    expect(puts()[0]!.url).toBe("/api/config");
    expect(puts()[0]!.body).toMatchObject({
      ops: [
        {
          kind: "file-json-set",
          file: "config/constants.json",
          pointer: "/os_time_zone",
          expect: "America/Los_Angeles",
          value: "Europe/Warsaw",
        },
      ],
    });
    await waitFor(() => expect(within(clock).getByRole("status")).toHaveTextContent("Saved"));
    const status = within(clock).getByRole("status");
    expect(toasts.success).not.toHaveBeenCalled();

    fireEvent.click(within(status).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts()[1]!.body).toMatchObject({
      ops: [{ pointer: "/os_time_zone", expect: "Europe/Warsaw", value: "America/Los_Angeles" }],
    });
    await waitFor(() =>
      expect(within(clock).getByLabelText(/^Time zone/u)).toHaveValue("America/Los_Angeles"),
    );
    expect(within(clock).queryByRole("status")).toBeNull();
  });

  it("offers only known timezones instead of inviting a spelling error", () => {
    const calls = stubFetch();
    renderPage();

    const field = screen.getByRole("combobox", { name: /^Time zone/u });
    expect(within(field).queryByRole("option", { name: /Atlantis/ })).toBeNull();
    expect(within(field).getByRole("option", { name: "Europe / Warsaw" })).toHaveValue("Europe/Warsaw");
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("puts a refused pick back on the saved timezone, preview included", async () => {
    const calls = stubFetch({ status: 409, body: { error: "expect_mismatch" } });
    const { container } = renderPage();
    fireEvent.change(screen.getByRole("combobox", { name: /^Time zone/u }), {
      target: { value: "Europe/Warsaw" },
    });
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: /^Time zone/u })).toHaveValue("America/Los_Angeles"),
    );
    expect(container.querySelector("[data-zone-clock='America/Los_Angeles']")).not.toBeNull();
    const refused = within(container.querySelector("#clock") as HTMLElement).getByRole("alert");
    expect(refused).toHaveTextContent("Not saved");
    expect(refused).toHaveTextContent("Changed elsewhere");
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("names a zone the runtime cannot resolve and shows the UTC fallback", () => {
    state.settings = payload({
      clock: { owner: "config/constants.json", timeZone: "Atlantis/Lost_City", chosen: true },
    });
    stubFetch();
    const { container } = renderPage();
    const preview = container.querySelector("[data-zone-clock='unresolved']") as HTMLElement;
    expect(preview).toHaveTextContent("Unknown zone · UTC used");
    expect(preview.querySelector('[data-zone-value="Now"]')?.textContent).toMatch(/UTC$/u);
  });

  it("keeps the TV section for the layout when no countdown is configured", () => {
    state.settings = payload({ dashboard: {} });
    stubFetch();
    const { container } = renderPage("tv-dashboard");

    expect(container.querySelector("#tv-dashboard")).not.toBeNull();
    expect(screen.getByRole("link", { name: "View TV dashboard" })).toHaveAttribute("href", "/wall");
    expect(screen.getByRole("combobox", { name: "What the TV shows" })).toHaveValue("everything");
    expect(selectedTabHref()).toBe("/settings/tv-dashboard");

    expect(screen.queryByText("Launch day")).toBeNull();
    expect(screen.queryByLabelText("Countdown emoji")).toBeNull();
    expect(container.querySelector("[data-countdown-layout]")).toBeNull();
    expect(screen.getByRole("button", { name: "Set a countdown" })).toBeTruthy();

    expect(container.querySelector("#budget")).toBeNull();
    expect(container.querySelector("#clock")).toBeNull();
  });

  it("saves a TV layout as it is picked, guards a second choice by the first, and undoes the last", async () => {
    const stored = { layout: SAVED_COLUMN_LAYOUT, history: [] };
    state.settings = payload({ dashboard: { wall: stored } });
    const calls = stubFetch();
    renderPage("tv-dashboard");
    const choice = screen.getByRole("combobox", { name: "What the TV shows" });
    const puts = () => calls.filter((call) => call.method === "PUT").map((call) => call.body as { slug: string; ops: { expect: unknown; value: WallConfig }[] });
    expect(choice).toHaveValue("own");

    fireEvent.change(choice, { target: { value: "product" } });
    await waitFor(() => expect(choice).toHaveValue("product"));
    expect(puts()[0]).toMatchObject({
      slug: "wall-layout",
      ops: [{ kind: "file-json-set", file: "config/tower.json", pointer: "/wall", expect: stored, value: { layout: WALL_PRESETS.product, history: [{ layout: SAVED_COLUMN_LAYOUT }] } }],
    });
    expect(document.querySelector("[data-wall-layout-widgets]")).toHaveTextContent("Top strip · Revenue · Visitors by channel · Portfolio · Work");

    // The page's own read has not caught up, so the guard is what was just saved.
    fireEvent.change(choice, { target: { value: "own" } });
    await waitFor(() => expect(choice).toHaveValue("own"));
    expect(puts()[1]!.ops[0]!.expect).toEqual(puts()[0]!.ops[0]!.value);
    expect(puts()[1]!.ops[0]!.value.layout).toEqual(SAVED_COLUMN_LAYOUT);

    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(choice).toHaveValue("product"));
    expect(puts()[2]!.ops[0]).toMatchObject({ expect: puts()[1]!.ops[0]!.value, value: puts()[0]!.ops[0]!.value });
  });

  it("turns the TV's weather off and on, naming the services the TV asks", async () => {
    const stored = { layout: SAVED_COLUMN_LAYOUT, history: [] };
    state.settings = payload({ dashboard: { wall: stored } });
    const calls = stubFetch();
    const { container } = renderPage("tv-dashboard");
    const weather = screen.getByRole("switch", { name: "Weather" });
    expect(weather).toBeChecked();
    expect(weather).toHaveTextContent("On");
    expect(container.querySelector("[data-wall-weather-sources]")).toHaveTextContent(/freeipapi\.com.*open-meteo\.com/);

    fireEvent.click(weather);
    await waitFor(() => expect(weather).not.toBeChecked());
    expect(weather).toHaveTextContent("Off");
    const off = { layout: { ...SAVED_COLUMN_LAYOUT, weather: { enabled: false, unit: "fahrenheit", location: { mode: "automatic" } } }, history: [] };
    expect(calls.find((call) => call.method === "PUT")!.body).toMatchObject({ ops: [{ pointer: "/wall", expect: stored, value: off }] });
    expect(container.querySelector('[data-status-for="field:portfolio:TV weather"]')).toHaveTextContent("Saved");
    expect(container.querySelector('[data-status-for="field:portfolio:TV layout"]')).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(weather).toBeChecked());
  });

  it("names only the forecast service when the TV's city is saved", () => {
    const layout = { ...SAVED_COLUMN_LAYOUT, weather: { enabled: true, unit: "celsius", location: { mode: "fixed", name: "Example City", latitude: 12.5, longitude: -45.5 } } };
    state.settings = payload({ dashboard: { wall: { layout, history: [] } as never } });
    stubFetch();
    const { container } = renderPage("tv-dashboard");
    expect(container.querySelector("[data-wall-weather-sources]")).toHaveTextContent("When on, the TV asks open-meteo.com for the forecast in Example City.");
  });

  it("says a saved TV layout is invalid until any choice replaces it, the default included", async () => {
    const stored = { layout: { version: 1, rows: [] }, history: [] };
    state.settings = payload({ dashboard: { refused: { wall: { saved: stored, reason: "A layout needs at least one row." } } } });
    const calls = stubFetch();
    const { container } = renderPage("tv-dashboard");
    const chip = () => container.querySelector('[data-status-for="wall:layout"]');
    expect(chip()).toHaveTextContent("Saved layout is invalid");
    expect(chip()).toHaveAttribute("title", "A layout needs at least one row.");
    const choice = screen.getByRole("combobox", { name: "What the TV shows" });
    expect(choice).toHaveDisplayValue("Choose a layout");

    fireEvent.change(choice, { target: { value: "everything" } });
    await waitFor(() => expect(chip()).toBeNull());
    expect(choice).toHaveValue("everything");
    expect(calls.find((call) => call.method === "PUT")!.body).toMatchObject({ ops: [{ pointer: "/wall", expect: stored, value: { layout: DEFAULT_WALL_LAYOUT, history: [] } }] });
  });

  it("locks the TV layout while saves are paused", () => {
    state.writable = { writable: false, reason: "The store is read-only." };
    stubFetch();
    const { container } = renderPage("tv-dashboard");
    expect(screen.getByRole("combobox", { name: /What the TV shows/ })).toBeDisabled();
    expect(container.querySelector("[data-wall-layout-locked]")).not.toBeNull();
    expect(screen.getByRole("link", { name: "View TV dashboard" })).toBeVisible();
  });

  it("draws the Assets card: every asset in your order with its switches, as Arrange does", () => {
    state.settings = payload({ dashboard: {} });
    state.wall = {
      ...wall([
        assetCard({ id: "meadow.example", displayName: "Meadow Board", status: "live" }),
        assetCard({ id: "northwind.example", displayName: "Northwind", status: "retired" }),
      ]),
      dashboard: { sites: { "meadow.example": { tv: false } } },
    } as WallPayload;
    stubFetch();
    const { container } = renderPage("tv-dashboard");
    const card = container.querySelector<HTMLElement>("[data-settings-sites]")!;
    expect([...card.querySelectorAll("[data-site-arrange-row]")].map((row) => row.getAttribute("data-site-arrange-row")))
      .toEqual(["meadow.example", "northwind.example"]);
    expect(within(card).getByRole("switch", { name: "TV for Meadow Board" })).toHaveAttribute("aria-checked", "false");
    expect(within(card).getByRole("switch", { name: "Home and Portfolio for Meadow Board" })).toHaveAttribute("aria-checked", "true");
    expect(within(card).getByRole("switch", { name: "Home and Portfolio for Northwind" })).toHaveAttribute("aria-checked", "false");
    // The page says once that saves are paused; the card does not repeat it.
    expect(card.querySelector("[data-site-arrange-locked]")).toBeNull();
  });

  it("makes the first countdown here, as ONE insert of the whole landmark", async () => {
    // A set never creates a key, so the first countdown is an insert. It is
    // one op because the emoji, the words and the moment are one landmark.
    state.settings = payload({ dashboard: {} });
    const calls = stubFetch();
    renderPage("tv-dashboard");

    fireEvent.click(screen.getByRole("button", { name: "Set a countdown" }));
    fireEvent.change(screen.getByLabelText("Countdown emoji"), { target: { value: "🌁" } });
    fireEvent.change(screen.getByLabelText("Countdown label"), { target: { value: "SF MOVE" } });
    fireEvent.change(screen.getByLabelText("Target date and time"), {
      target: { value: "2027-03-01T09:00" },
    });
    fireEvent.click(
      within(document.querySelector("#tv-dashboard") as HTMLElement).getByRole("button", {
        name: "Save",
      }),
    );

    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.url).toBe("/api/config");
    expect(put.body).toMatchObject({
      slug: "countdown",
      ops: [
        {
          kind: "file-json-insert",
          file: "config/tower.json",
          pointer: "/countdown",
          value: {
            emoji: "🌁",
            label: "SF MOVE",
            targetAt: new Date("2027-03-01T09:00").toISOString(),
          },
        },
      ],
    });
    expect((put.body as { ops: unknown[] }).ops).toHaveLength(1);
  });

  // A saved countdown the Tower refused is not "No countdown set": the store
  // holds one, so a first-countdown insert would be refused.
  it("names a saved countdown the Tower refused and saves over it, guarded by the value as stored", async () => {
    const stored = { emoji: "", label: "Launch day", targetAt: "2027-01-01T00:00:00.000Z" };
    state.settings = payload({
      dashboard: { refused: { countdown: { saved: stored, reason: "config/tower.json countdown.emoji must contain one emoji" } } },
    });
    const calls = stubFetch();
    const { container } = renderPage("tv-dashboard");

    expect(screen.queryByRole("button", { name: "Set a countdown" })).toBeNull();
    const chip = container.querySelector('[data-settings-countdown-refused] [data-status-for="wall:countdown"]');
    expect(chip?.textContent).toBe("Saved countdown is invalid");
    expect((screen.getByLabelText("Countdown label") as HTMLInputElement).value).toBe("Launch day");
    fireEvent.change(screen.getByLabelText("Countdown emoji"), { target: { value: "🚀" } });
    fireEvent.click(
      within(document.querySelector("#tv-dashboard") as HTMLElement).getByRole("button", { name: "Save" }),
    );

    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toMatchObject({
      slug: "countdown",
      ops: [{
        kind: "file-json-set",
        file: "config/tower.json",
        pointer: "/countdown",
        expect: stored,
        value: { emoji: "🚀", label: "Launch day", targetAt: stored.targetAt },
      }],
    });
  });

  it("takes the countdown away again, guarded by the three values on screen", async () => {
    const calls = stubFetch();
    renderPage("tv-dashboard");

    fireEvent.click(
      within(document.querySelector("#tv-dashboard") as HTMLElement).getByRole("button", {
        name: /Configure|Edit/u,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove countdown" }));

    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toMatchObject({
      slug: "countdown",
      ops: [
        {
          kind: "file-json-delete",
          file: "config/tower.json",
          pointer: "/countdown",
          expect: {
            emoji: "🚀",
            label: "Launch day",
            targetAt: "2027-01-01T00:00:00.000Z",
          },
        },
      ],
    });
  });

  it("shows each section's contents: countdown, rules, cadence, sources, spokes", () => {
    stubFetch();
    renderPage("tv-dashboard");

    expect(screen.getByText("Launch day")).toBeTruthy();
    pickSection("alert-rules");
    expect(screen.getByText("Anomaly sensitivity")).toBeTruthy();
    expect(screen.queryByText("How unlikely a drop must be before an alert fires.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "About anomaly sensitivity" }));
    expect(
      screen.getByText("How unlikely a drop must be before an alert fires."),
    ).toBeVisible();
    // Collection: every declared cadence knob as a field, and a state chip per
    // pull lane. The pull registry is the half that stays read-only.
    pickSection("data-collection");
    expect(screen.queryByRole("spinbutton", { name: /Counter read interval/ })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Nightly reports · how often" })).toHaveValue("daily");
    expect(screen.getByRole("spinbutton", { name: /Search history to read/ })).toHaveValue(35);
    expect(within(document.querySelector('[data-pull-asset="meadow.example"]') as HTMLElement).getByText("Enabled")).toBeTruthy();
    expect(within(document.querySelector('[data-pull-asset="northwind.example"]') as HTMLElement).getByText("Paused")).toBeTruthy();
    pickSection("task-projects");
    const project = document.querySelector('[data-collection-row="meadow.example"]') as HTMLElement;
    expect(within(project).getByLabelText("Task prefix")).toHaveValue("md");
    expect(within(project).queryByLabelText("Repo")).toBeNull();
  });

  it("saves a budget change as the exact file op the write lane expects", async () => {
    const calls = stubFetch();
    renderPage("budget");

    const field = screen.getByRole("spinbutton", { name: /Monthly data cap/ });
    fireEvent.change(field, { target: { value: "40" } });
    fireEvent.click(
      within(field.parentElement as HTMLElement).getByRole("button", { name: "Save" }),
    );

    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.url).toBe("/api/config");
    expect(put.body).toMatchObject({
      ops: [
        {
          kind: "file-json-set",
          file: "config/constants.json",
          pointer: "/monthly_caps/data_usd",
          // `expect` is the value the field was rendered from: the guard that
          // makes a concurrent edit a refusal rather than a silent overwrite.
          expect: 25,
          value: 40,
        },
      ],
    });
    const status = await within(field.parentElement as HTMLElement).findByRole("status");
    expect(status).toHaveTextContent("Saved");
    expect(within(status).getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("saves the smallest finding to show as this workspace's own setting", async () => {
    const calls = stubFetch();
    renderPage("budget");

    const field = screen.getByRole("spinbutton", { name: /Smallest finding to show/ });
    expect(field).toHaveValue(25);
    fireEvent.change(field, { target: { value: "40" } });
    fireEvent.click(
      within(field.parentElement as HTMLElement).getByRole("button", { name: "Save" }),
    );

    await waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toMatchObject({
      ops: [{ kind: "file-json-set", file: "config/constants.json", pointer: "/finding_floor_usd_per_month", expect: 25, value: 40 }],
    }));
  });

  it("draws data spend against the cap, and shows no cap it cannot meter", () => {
    stubFetch();
    renderPage("budget");

    const dataMeter = document.querySelector('[data-budget-meter="data"]')!;
    expect(within(dataMeter as HTMLElement).getByText("$11.40 of $25")).toBeTruthy();
    const bar = within(dataMeter as HTMLElement).getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("11");
    expect(bar.getAttribute("aria-valuemax")).toBe("25");
    expect(within(dataMeter as HTMLElement).queryByText("Held pending price")).toBeNull();

    // Budget holds only caps that have a meter.
    expect(document.querySelector('[data-budget-meter="inference"]')).toBeNull();
    expect(screen.queryByText("not instrumented")).toBeNull();
    expect(screen.queryByText("Monthly inference cap")).toBeNull();
  });

  it("shows held and available budget separately from confirmed spend", () => {
    const recorded = matrix(11.4);
    state.integrations = { ...recorded,
      dataSpend: { ...recorded.dataSpend, budget: { heldUsd: 0.75, availableUsd: 12.85 } } };
    stubFetch();
    renderPage("budget");

    const meter = within(document.querySelector<HTMLElement>('[data-budget-meter="data"]')!);
    expect(meter.getByText("$11.40 of $25")).toBeVisible();
    expect(meter.getByText("$0.75")).toBeVisible();
    expect(meter.getByText("$12.85")).toBeVisible();
    expect(meter.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "12");
  });

  it("says the spend is unread rather than zero when the matrix has not answered", () => {
    state.integrations = null;
    stubFetch();
    renderPage("budget");

    const dataMeter = document.querySelector('[data-budget-meter="data"]')!;
    expect(within(dataMeter as HTMLElement).getByText("not read yet")).toBeTruthy();
    expect(dataMeter.textContent).not.toContain("$0.00 of");
  });

  it("disables every editable field with the reason on a build that cannot write", () => {
    state.writable = { writable: false, reason: READ_ONLY_REASON };
    stubFetch();
    renderPage("budget");

    const paused = document.querySelector("[data-saves-paused]") as HTMLElement;
    expect(paused).toHaveTextContent("Saves paused");
    expect(paused).toHaveTextContent(READ_ONLY_REASON);
    expect(
      (screen.getByRole("spinbutton", { name: /Monthly data cap/ }) as HTMLInputElement).disabled,
    ).toBe(true);
    for (const section of ["general", "alert-rules", "data-collection", "tv-dashboard", "ownership", "task-projects"] as const) {
      pickSection(section);
      expect(pausedStatements(), `#${section} says it once`).toBe(1);
    }
    pickSection("alert-rules");
    expect(
      (screen.getByRole("spinbutton", { name: /Anomaly sensitivity/ }) as HTMLInputElement)
        .disabled,
    ).toBe(true);
    for (const save of screen.getAllByRole("button", { name: "Save" })) {
      expect((save as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("says so plainly when a project map or a pull registry is empty", () => {
    state.settings = payload({
      collection: {
        knobs: [],
        pullOwner: "config/pull.json",
        schedules: null,
        pullAssets: [],
      },
      taskHub: { owner: "config/beads.json", spokes: [], local: false },
    });
    stubFetch();
    renderPage("data-collection");

    expect(document.querySelector("[data-pull-none]")).toHaveTextContent("Products send their own reports");
    pickSection("task-projects");
    expect(screen.getByText("No task projects configured.")).toBeTruthy();
    expect(within(taskHub()).getByText("Read-only here")).toBeTruthy();
    expect(within(taskHub()).queryByRole("button", { name: "Add" })).toBeNull();
  });
});

// The task-hub project map: a project can be mapped from the page, and the
// rules that make a map usable are refused before a request is made.

function taskHub(): HTMLElement {
  return document.querySelector("#task-projects") as HTMLElement;
}

function projectRow(asset: string): HTMLElement {
  return document.querySelector(`[data-collection-row="${asset}"]`) as HTMLElement;
}

function addForm(): HTMLElement {
  return document.querySelector("[data-collection-add]") as HTMLElement;
}

function fillProject(fields: { asset: string; prefix: string }) {
  fireEvent.change(within(addForm()).getByLabelText("Asset"), { target: { value: fields.asset } });
  fireEvent.change(within(addForm()).getByLabelText("Task prefix"), {
    target: { value: fields.prefix },
  });
}

describe("/settings — the task-hub project map", () => {
  beforeEach(() => { initialSection = "task-projects"; });
  it("names each project's asset by its on-screen name, with the asset's id kept in the Asset cell", () => {
    state.integrations = matrix(11.4, "2026-09", [{ id: "root-os", displayName: "System", isOs: true },
      { id: "meadow.example", displayName: "Meadow Board", isOs: false }]);
    stubFetch();
    renderPage();
    expect(projectRow("root-os").querySelector("[data-task-project-site]")).toHaveTextContent("System");
    expect(within(projectRow("root-os")).getByLabelText("Asset")).toHaveValue("root-os");
    expect(projectRow("meadow.example").querySelector("[data-task-project-site]")).toHaveTextContent("Meadow Board");
  });

  it("draws each project's asset icon for the theme, from the card in the Wall read the desk holds", () => {
    state.integrations = matrix(11.4, "2026-09", [{ id: "meadow.example", displayName: "Meadow Board", isOs: false }]);
    const calls = stubFetch();
    const light = "https://www.meadow.example/brand/icon-32.png";
    const dark = "https://www.meadow.example/brand/icon-32-dark.png";
    const desk = () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(["wall"], wall([assetCard({ id: "meadow.example", icons: { light, dark, readAt: null, outcome: null } })]));
      return client;
    };
    const icon = () => projectRow("meadow.example").querySelector("[data-task-project-site] [data-property-favicon] img");
    try {
      const onDark = renderPage(initialSection, desk());
      expect(icon()).toHaveAttribute("src", dark);
      onDark.unmount();
      document.documentElement.classList.add("light");
      renderPage(initialSection, desk());
      expect(icon()).toHaveAttribute("src", light);
      expect(calls.filter((call) => call.url.startsWith("/api/wall"))).toEqual([]);
    } finally {
      document.documentElement.classList.remove("light");
    }
  });

  it("keeps an asset the store does not list under its id alone", () => {
    state.integrations = matrix(11.4, "2026-09", []);
    stubFetch();
    renderPage();
    expect(projectRow("meadow.example").querySelector("[data-task-project-site]")?.textContent).toBe("");
    expect(within(projectRow("meadow.example")).getByLabelText("Asset")).toHaveValue("meadow.example");
  });

  it("names each project's asset in the read-only list too, the id beside its database", () => {
    state.integrations = matrix(11.4, "2026-09", [{ id: "meadow.example", displayName: "Meadow Board", isOs: false }]);
    state.settings = payload({ taskHub: { owner: "config/beads.json", local: false,
      spokes: [{ asset: "meadow.example", prefix: "md", database: "md", repo: "" }, { asset: "unlisted.example", prefix: "un", database: "un", repo: "" }] } });
    stubFetch();
    renderPage();
    const list = taskHub().querySelector("[data-task-projects-read-only]") as HTMLElement;
    expect(within(list).getByText("Meadow Board")).toBeTruthy();
    expect(within(list).getByText("meadow.example · Task database: md")).toBeTruthy();
    expect(within(list).getByText("unlisted.example")).toBeTruthy();
    expect(within(list).getByText("Task database: un")).toBeTruthy();
  });
  it("adds a project as one insert, and the Undo takes it out again", async () => {
    state.integrations = matrix(11.4, "2026-09", assetRefs("northwind.example", "meadow.example"));
    const calls = stubFetch();
    renderPage();

    fireEvent.click(within(taskHub()).getByRole("button", { name: "Add" }));
    expect(within(addForm()).queryByLabelText("Repository")).toBeNull();
    fillProject({ asset: "northwind.example", prefix: "nw" });
    fireEvent.click(within(addForm()).getByRole("button", { name: "Add" }));

    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    const added = { asset: "northwind.example", prefix: "nw", database: "nw" };
    expect(calls.find((c) => c.method === "PUT")!.body).toMatchObject({
      ops: [{ kind: "file-json-insert", file: "config/beads.json", pointer: "/spokes/-", value: added }],
    });

    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    const undo = toasts.success.mock.calls[0]?.[1] as { action: { onClick: () => void } };
    undo.action.onClick();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect(calls.filter((c) => c.method === "PUT")[1]!.body).toMatchObject({
      ops: [
        {
          kind: "file-json-delete",
          file: "config/beads.json",
          pointer: "/spokes/2",
          expect: added,
        },
      ],
    });
  });

  it("edits a logical database mapping while hiding the legacy repository field", async () => {
    const calls = stubFetch();
    renderPage();

    expect(within(projectRow("meadow.example")).queryByLabelText("Repo")).toBeNull();
    expect(within(taskHub()).queryByRole("button", { name: "Save" })).toBeNull();
    const field = within(projectRow("meadow.example")).getByLabelText("Database");
    fireEvent.change(field, { target: { value: "meadow" } });
    fireEvent.blur(field);

    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toMatchObject({
      ops: [
        {
          kind: "file-json-set",
          file: "config/beads.json",
          pointer: "/spokes/1/database",
          expect: "md",
          value: "meadow",
        },
      ],
    });
    const saved = await waitFor(() => {
      const found = projectRow("meadow.example").querySelector('[data-save-state="saved"]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(within(saved).getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("removes a project behind a confirm, and the Undo puts the row back", async () => {
    const calls = stubFetch();
    renderPage();

    fireEvent.click(
      within(projectRow("meadow.example")).getByRole("button", { name: "Remove meadow.example…" }),
    );
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    fireEvent.click(
      within(projectRow("meadow.example")).getByRole("button", { name: "Remove meadow.example" }),
    );

    const gone = { asset: "meadow.example", prefix: "md", database: "md", repo: "../meadow.example" };
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toMatchObject({
      ops: [
        { kind: "file-json-delete", file: "config/beads.json", pointer: "/spokes/1", expect: gone },
      ],
    });

    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    const undo = toasts.success.mock.calls[0]?.[1] as { action: { onClick: () => void } };
    undo.action.onClick();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect(calls.filter((c) => c.method === "PUT")[1]!.body).toMatchObject({
      ops: [{ kind: "file-json-insert", file: "config/beads.json", pointer: "/spokes/1", value: gone }],
    });
  });

  it("refuses a prefix another project already uses, naming the field", async () => {
    state.integrations = matrix(11.4, "2026-09", assetRefs("northwind.example", "meadow.example"));
    const calls = stubFetch();
    renderPage();

    // A second project on `md-` would make every task id ambiguous, and the
    // asset is free, so the key field cannot catch this one.
    fireEvent.click(within(taskHub()).getByRole("button", { name: "Add" }));
    fillProject({ asset: "northwind.example", prefix: "md" });
    fireEvent.click(within(addForm()).getByRole("button", { name: "Add" }));

    expect(await within(addForm()).findByRole("alert")).toHaveTextContent(
      'Task prefix "md" is already in this list',
    );
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("refuses an asset this OS does not have, and offers the ones no project has claimed", async () => {
    state.integrations = matrix(11.4, "2026-09", assetRefs("northwind.example", "meadow.example", "ferns.example"));
    const calls = stubFetch();
    renderPage();

    fireEvent.click(within(taskHub()).getByRole("button", { name: "Add" }));
    const list = addForm().querySelector("datalist") as HTMLDataListElement;
    expect([...list.querySelectorAll("option")].map((o) => o.getAttribute("value"))).toEqual([
      "northwind.example",
      "ferns.example",
    ]);

    fillProject({ asset: "typo.example", prefix: "typo" });
    fireEvent.click(within(addForm()).getByRole("button", { name: "Add" }));

    expect(await within(addForm()).findByRole("alert")).toHaveTextContent(/^asset "typo.example"/u);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("shows an installation with no task service the Ntasks connection", () => {
    state.service = { connected: false, origin: null, projects: null, required: true };
    try {
      stubFetch();
      renderPage();
      expect(document.querySelector("[data-ntasks-connection]")).toHaveAttribute("data-ntasks-connection", "not-connected");
    } finally { state.service = undefined; }
  });

  it("keeps deployed task projects readable without offering local setup controls", () => {
    state.settings!.taskHub.local = false;
    stubFetch();
    renderPage();
    const section = taskHub();
    expect(section.querySelector("[data-task-projects-read-only]")).toBeTruthy();
    expect(within(section).getByText("meadow.example")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Add" })).toBeNull();
    expect(within(section).queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(within(section).queryByRole("textbox")).toBeNull();
    expect(section.textContent).not.toContain("../meadow.example");
  });

  it("a build that cannot write shows the map without controls, and says why", async () => {
    state.writable = { writable: false, reason: READ_ONLY_REASON };
    stubFetch();
    renderPage();

    await waitFor(() => expect(document.querySelector("[data-saves-paused]")).toHaveTextContent(READ_ONLY_REASON));
    expect(pausedStatements()).toBe(1);
    expect(taskHub().querySelector("[data-collection-locked]")).not.toBeNull();
    expect(within(taskHub()).queryByRole("button", { name: "Add" })).toBeNull();
    expect(within(taskHub()).queryByLabelText("Repo")).toBeNull();
    expect(within(taskHub()).getAllByText("md").length).toBeGreaterThan(0);
    expect(within(taskHub()).queryByText("../meadow.example")).toBeNull();
  });
});

/** The replay strip is the shipped one fed by the shipped RPC, the asset it
 * replays against is the operator's choice and is named on the page, and a
 * deployment that cannot save still shows it. */
function assetCard(overrides: Partial<AssetCard>): AssetCard {
  return {
    id: "meadow.example",
    displayName: "Meadow Board",
    openError: 0,
    openWarn: 0,
    pulseReceivedAt: "2026-09-04T02:00:00.000Z",
    ...overrides,
  } as AssetCard;
}

function wall(assets: AssetCard[]): WallPayload {
  return { assets } as WallPayload;
}

function backtestBody(asset: string): RuleBacktest {
  const days = Array.from({ length: 30 }, (_, index) => ({
    date: new Date(Date.UTC(2026, 7, 6) + index * 86_400_000).toISOString().slice(0, 10),
    state: (index === 4 ? "fired" : "quiet") as "fired" | "quiet",
    firings: index === 4 ? [{ metric: "signups", severity: "warn" as const }] : [],
    stored: false,
  }));
  return {
    asset,
    ruleId: "flow-poisson-low",
    metric: null,
    config: { alpha: 0.01, maxWindowDays: 14 },
    windowDays: 30,
    firstDay: days[0]!.date,
    lastDay: days[29]!.date,
    days,
    wouldFire: 1,
    judged: 30,
    reported: 30,
    firedInStore: 0,
  };
}

/** The replay lane, plus the write lane the fields already use. Returns the
 * replay requests, which is what these tests read. */
function stubReplay(): { asset: string; ruleId: string; config: unknown }[] {
  const asked: { asset: string; ruleId: string; config: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/alerts/backtest") {
        const body = JSON.parse(String(init?.body)) as {
          asset: string;
          ruleId: string;
          config: unknown;
        };
        asked.push(body);
        return new Response(JSON.stringify(backtestBody(body.asset)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(configSaveReply(init)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  return asked;
}

describe("/settings/alert-rules — the replay the fields are edited against", () => {
  beforeEach(() => { initialSection = "alert-rules"; });
  it("draws the strip in the section, against the asset with the most open alerts", async () => {
    state.wall = wall([
      assetCard({ id: "meadow.example", displayName: "Meadow Board", openWarn: 1 }),
      assetCard({ id: "northwind.example", displayName: "Northwind", openWarn: 2, openError: 1 }),
    ]);
    const asked = stubReplay();
    const { container } = renderPage();

    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]).toMatchObject({ asset: "northwind.example", ruleId: "flow-poisson-low" });
    await waitFor(() => {
      expect(screen.getByText(/Would have fired/)).toHaveTextContent(
        "Would have fired 1 time in the last 30 days",
      );
    });
    const section = container.querySelector("#alert-rules") as HTMLElement;
    expect(section.querySelector("[data-alert-rule-preview]")).not.toBeNull();
    expect(section.querySelectorAll("[data-backtest-day]")).toHaveLength(30);
  });

  it("replays against the asset the picker names, and says which one it is", async () => {
    state.wall = wall([
      assetCard({ id: "northwind.example", displayName: "Northwind", openWarn: 2 }),
      assetCard({ id: "meadow.example", displayName: "Meadow Board" }),
    ]);
    const asked = stubReplay();
    const { container } = renderPage();

    await waitFor(() => expect(asked).toHaveLength(1));
    expect(container.querySelector("[data-replay-caption]")).toHaveTextContent(/^Northwind · last 30 days/);

    fireEvent.click(
      container.querySelector('[data-replay-asset="meadow.example"]') as HTMLElement,
    );

    await waitFor(() => {
      expect(asked[asked.length - 1]).toMatchObject({ asset: "meadow.example" });
    });
    expect(container.querySelector("[data-replay-caption]")).toHaveTextContent(
      /^Meadow Board · last 30 days/,
    );
  });

  it("names the values it replayed, and follows the field as it is typed into", async () => {
    state.wall = wall([assetCard({ id: "northwind.example", displayName: "Northwind" })]);
    const asked = stubReplay();
    const { container } = renderPage();

    await waitFor(() => expect(asked).toHaveLength(1));
    expect(container.querySelector("[data-replay-caption]")).toHaveTextContent(
      "anomaly sensitivity 0.01",
    );

    fireEvent.change(
      screen.getByRole("spinbutton", { name: /Anomaly sensitivity/ }),
      { target: { value: "0.05" } },
    );

    await waitFor(() => {
      expect(asked[asked.length - 1]).toMatchObject({
        config: { alpha: 0.05, maxWindowDays: 14 },
      });
    });
    expect(container.querySelector("[data-replay-caption]")).toHaveTextContent(
      "anomaly sensitivity 0.05 · longest window 14 days",
    );

    fireEvent.change(
      screen.getByRole("spinbutton", { name: /Longest window/ }),
      { target: { value: "7" } },
    );
    await waitFor(() => {
      expect(asked[asked.length - 1]).toMatchObject({
        config: { alpha: 0.05, maxWindowDays: 7 },
      });
    });
  });

  it("shows the saved longest window", () => {
    state.wall = wall([]);
    const { container } = renderPage();
    const scale = container.querySelector('[data-rule-scale="longest-window"]') as HTMLElement;
    expect(scale).toHaveTextContent("Of four weeks14 days");
  });

  it("refuses a longest window past four weeks before a Save sends it", async () => {
    state.wall = wall([]);
    const calls = stubFetch();
    renderPage();

    const field = screen.getByRole("spinbutton", { name: /Longest window/ });
    fireEvent.change(field, { target: { value: "29" } });
    fireEvent.click(saveBeside(field));
    expect(await screen.findByText("Must be at most 28.")).toBeVisible();
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  it("replays the other rule when the operator picks it", async () => {
    state.wall = wall([assetCard({ id: "northwind.example", displayName: "Northwind" })]);
    const asked = stubReplay();
    const { container } = renderPage();

    await waitFor(() => expect(asked).toHaveLength(1));
    fireEvent.click(
      container.querySelector('[data-replay-rule="flow-lowvol-window"]') as HTMLElement,
    );
    await waitFor(() => {
      expect(asked[asked.length - 1]).toMatchObject({ ruleId: "flow-lowvol-window" });
    });
  });

  /** The pickers are hand-rolled buttons rather than `<Button>`. jsdom has no
   * layout, so what is asserted is the class that carries the floor, and that
   * it is `max-sm:`. */
  it("gives both replay pickers the phone's thumb floor and leaves the desk alone", async () => {
    state.wall = wall([
      assetCard({ id: "northwind.example", displayName: "Northwind" }),
      assetCard({ id: "meadow.example", displayName: "Meadow Board" }),
    ]);
    stubReplay();
    const { container } = renderPage();

    await waitFor(() => {
      expect(container.querySelectorAll("[data-replay-asset]").length).toBeGreaterThan(0);
    });
    const pickers = [
      ...container.querySelectorAll("[data-replay-asset]"),
      ...container.querySelectorAll("[data-replay-rule]"),
    ];
    expect(pickers.length).toBeGreaterThanOrEqual(3);
    for (const picker of pickers) {
      expect(picker.className).toContain("max-sm:min-h-11");
      expect(picker.className).toContain("items-center");
      expect(picker.className).not.toContain(" min-h-11");
    }
  });

  it("distinguishes missing saved thresholds from a rejected draft", () => {
    state.settings = payload({ alertRules: { ...payload().alertRules, knobs: [] } });
    state.wall = wall([assetCard({ id: "northwind.example", displayName: "Northwind" })]);
    const asked = stubReplay();
    const { container } = renderPage();

    expect(container.querySelector('[data-rule-tune-preview="unavailable"]')).toBeVisible();
    expect(container.querySelector("[data-replay-caption], [data-replay-asset]")).toBeNull();
    expect(asked).toHaveLength(0);
  });

  it("still shows the preview where nothing can be saved", async () => {
    state.writable = { writable: false, reason: READ_ONLY_REASON };
    state.wall = wall([assetCard({ id: "northwind.example", displayName: "Northwind" })]);
    const asked = stubReplay();
    const { container } = renderPage();

    await waitFor(() => expect(asked).toHaveLength(1));
    // The strip is a read: a deployment with no write lane can still answer
    // "what would this do".
    const section = container.querySelector("#alert-rules") as HTMLElement;
    await waitFor(() => {
      expect(section.querySelectorAll("[data-backtest-day]")).toHaveLength(30);
    });
    for (const save of within(section).getAllByRole("button", { name: "Save" })) {
      expect(save).toBeDisabled();
    }
  });

  it("says there is nothing to replay against rather than drawing an empty strip", () => {
    state.wall = wall([assetCard({ id: "northwind.example", pulseReceivedAt: null })]);
    stubReplay();
    const { container } = renderPage();

    const section = container.querySelector("#alert-rules") as HTMLElement;
    expect(section.querySelector("[data-alert-rule-preview]")).toBeNull();
    expect(section.querySelector("[data-backtest-day]")).toBeNull();
    expect(section.querySelector("[data-alert-rule-preview-empty]")).toHaveTextContent(
      "No reports to replay yet",
    );
  });
});

// Both sections are edited through a declaration: the cadence numbers are the
// knobs in `CONFIG_KNOBS`, the catalog is the `data-source-catalog` register.

/** How many times this screen says saves are paused: the page's one state plus
 * any editor still saying it under itself (exactly 1 is the rule). */
function pausedStatements(): number {
  return (
    document.querySelectorAll("[data-saves-paused]").length +
    document.querySelectorAll("[data-knob-read-only]").length +
    document.querySelectorAll("[data-collection-read-only]").length +
    document.querySelectorAll("[data-settings-read-only]").length
  );
}

/** The last PUT the page made, once it has made one. */
async function lastPut(calls: Call[]) {
  await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
  return calls.filter((c) => c.method === "PUT").at(-1)!;
}

/** The Save that belongs to one field, rather than the first one on the page. */
function saveBeside(field: HTMLElement) {
  return within(field.parentElement as HTMLElement).getByRole("button", { name: "Save" });
}

describe("/settings — the collection cadence", () => {
  beforeEach(() => { initialSection = "data-collection"; });
  it("takes each knob unit from its declaration without changing saved values", () => {
    const original = configDeclarations.configKnob;
    const declaration = vi.spyOn(configDeclarations, "configKnob").mockImplementation((key) => {
      const knob = original(key);
      return key === "panel-refresh-window" ? { ...knob, unit: "Periods" } : knob;
    });
    try {
      const calls = stubFetch();
      renderPage();
      const history = screen.getByRole("spinbutton", { name: "Search history to read" });
      const freshness = screen.getByRole("spinbutton", { name: "Stale after" });
      expect(history).toHaveValue(35);
      expect(freshness).toHaveValue(7);
      const historyHeading = document.querySelector(`label[for="${history.id}"]`)!.parentElement!.parentElement!;
      const freshnessHeading = document.querySelector(`label[for="${freshness.id}"]`)!.parentElement!.parentElement!;
      expect(within(historyHeading).getByText("Periods")).toBeTruthy();
      expect(within(freshnessHeading).getByText("Days")).toBeTruthy();
      expect(calls.some((call) => call.method === "PUT")).toBe(false);
    } finally {
      declaration.mockRestore();
    }
  });

  it("shows the actual schedule without offering a control that only changes freshness", () => {
    // The counters row's schedule is the one control, and the cards age against it.
    state.settings = payload({
      collection: {
        knobs: [],
        pullOwner: "config/pull.json",
        schedules: null,
        pullAssets: [],
      },
    });
    const calls = stubFetch();
    renderPage();

    const schedules = document.querySelector("[data-collection-schedules]") as HTMLElement;
    expect(within(schedules).queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("spinbutton", { name: /Counter read interval/ })).toBeNull();
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });

  // The schedules no connection feeds, edited here.

  it("shows each collection no connection feeds as its own row, and no other job", () => {
    stubFetch();
    renderPage();

    const rows = [...document.querySelectorAll("[data-schedule-row]")].map((row) => row.getAttribute("data-schedule-row"));
    expect(rows).toEqual(["pull", "counters", "panel-refresh"]);
    // A collection a connection feeds is changed on that connection's Manage
    // panel on Integrations, so it has no second row here.
    for (const job of ["mediavine", "clarity", "signal-dumps", "posthog", "dataforseo"]) {
      expect(document.querySelector(`[data-schedule-row="${job}"]`)).toBeNull();
    }
    expect(document.querySelector('[data-schedule-row="backup"]')).toBeNull();
    expect(document.querySelector('[data-schedule-row="freshness"]')).toBeNull();
    expect(screen.getByRole("combobox", { name: "Nightly reports · how often" })).toHaveValue("daily");
    expect(screen.getByRole("combobox", { name: "Live traffic and counters · how often" })).toHaveValue("minutes");
  });

  it("saves a picked time as the one guarded schedules write, with Saved · Undo beside the row", async () => {
    const calls = stubFetch();
    renderPage();

    fireEvent.change(screen.getByRole("combobox", { name: "Nightly reports · time" }), {
      target: { value: "09:15" },
    });

    const put = await lastPut(calls);
    expect(put.url).toBe("/api/config");
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(put.body).toMatchObject({
      slug: "schedule-pull",
      ops: [
        {
          kind: "file-json-set",
          file: "config/constants.json",
          pointer: "/schedules",
          expectAbsent: true,
          value: { pull: { enabled: true, cron: "15 9 * * *", timezone: zone } },
        },
      ],
    });
    const row = document.querySelector('[data-schedule-row="pull"]') as HTMLElement;
    const saved = await waitFor(() => {
      const found = row.querySelector('[data-save-state="saved"]');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });

    fireEvent.click(within(saved).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect((await lastPut(calls)).body).toMatchObject({
      ops: [
        {
          kind: "file-json-delete",
          file: "config/constants.json",
          pointer: "/schedules",
          expect: { pull: { enabled: true, cron: "15 9 * * *", timezone: zone } },
        },
      ],
    });
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("guards a second row's pick by what the first just wrote, before the page's read catches up", async () => {
    const saved = { clarity: { enabled: true, cron: "30 4 * * *" } };
    state.settings = payload({
      collection: { ...payload().collection, schedules: saved },
    });
    const calls = stubFetch();
    renderPage();

    fireEvent.change(screen.getByRole("combobox", { name: "Local research summaries · how often" }), {
      target: { value: "paused" },
    });
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1));
    const first = { ...saved, "panel-refresh": { enabled: false, cron: "10 13 * * *" } };
    expect((await lastPut(calls)).body).toMatchObject({
      ops: [{ kind: "file-json-set", pointer: "/schedules", expect: saved, value: first }],
    });
    await waitFor(() =>
      expect(document.querySelector('[data-schedule-row="panel-refresh"] [data-save-state="saved"]')).not.toBeNull(),
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Nightly reports · how often" }), {
      target: { value: "paused" },
    });
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect((await lastPut(calls)).body).toMatchObject({
      ops: [{ kind: "file-json-set", pointer: "/schedules", expect: first, value: { ...first, pull: { enabled: false, cron: "30 2 * * *" } } }],
    });
  });

  it("says a refused schedule save beside its row", async () => {
    stubFetch({ status: 409, body: { error: "expect_mismatch" } });
    renderPage();

    fireEvent.change(screen.getByRole("combobox", { name: "Live traffic and counters · how often" }), {
      target: { value: "paused" },
    });

    const row = document.querySelector('[data-schedule-row="counters"]') as HTMLElement;
    expect(await within(row).findByRole("alert")).toHaveTextContent("Not saved");
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("saves the panel window at its own pointer inside the refresh block", async () => {
    const calls = stubFetch();
    renderPage();

    const field = screen.getByRole("spinbutton", { name: /Search history to read/ });
    fireEvent.change(field, { target: { value: "60" } });
    fireEvent.click(saveBeside(field));

    expect((await lastPut(calls)).body).toMatchObject({
      ops: [
        {
          kind: "file-json-set",
          file: "config/signal-panels.json",
          pointer: "/refresh/windowDays",
          expect: 35,
          value: 60,
        },
      ],
    });
  });

  it("refuses a value the declaration refuses, naming the field, without calling the lane", () => {
    const calls = stubFetch();
    renderPage();

    const field = screen.getByRole("spinbutton", { name: /Search history to read/ });
    fireEvent.change(field, { target: { value: "0" } });
    fireEvent.click(saveBeside(field));

    // The declaration's own sentence, the same one a 422 would have carried.
    expect(screen.getByText("Search history to read must be at least 1")).toBeTruthy();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("states what changing each cadence costs, beside the field", () => {
    stubFetch();
    renderPage();

    expect(document.querySelector("[data-knob-consequence]")).toBeNull();
    const historyWindow = document.querySelector('[data-collection-scale="panel-refresh-window"]')!;
    expect(historyWindow.querySelector("[data-collection-cost]")).toHaveTextContent("$0.00");
    expect(historyWindow).toHaveTextContent("5 weeks");
    const bar = document.querySelector('[data-collection-scale="panel-freshness-bar"]')!;
    const meter = within(bar as HTMLElement).getByRole("progressbar");
    expect(meter.getAttribute("aria-valuenow")).toBe("7");
    expect(meter.getAttribute("aria-valuemax")).toBe("35");
    expect(bar).toHaveTextContent("Within the history");
  });

  it("marks a freshness bar that falls outside the window", () => {
    state.settings = payload({
      collection: {
        knobs: [
          { key: "panel-refresh-window", value: 5 },
          { key: "panel-freshness-bar", value: 7 },
        ],
        pullOwner: "config/pull.json",
        schedules: null,
        pullAssets: [],
      },
    });
    stubFetch();
    renderPage();
    const bar = document.querySelector('[data-collection-scale="panel-freshness-bar"]')!;
    expect(bar).toHaveTextContent("Longer than the history");
  });

  it("renders no row for a knob the payload does not carry", () => {
    state.settings = payload({
      collection: {
        knobs: [],
        pullOwner: "config/pull.json",
        schedules: null,
        pullAssets: [],
      },
    });
    stubFetch();
    renderPage();

    expect(screen.queryByRole("spinbutton", { name: /Counter read interval/ })).toBeNull();
    expect(screen.queryByRole("spinbutton", { name: /Search history to read/ })).toBeNull();
    expect(document.querySelector('[data-collection-scale="panel-refresh-window"]')).toBeNull();
  });

  it("disables the cadence fields with the deployment's own sentence", () => {
    state.writable = { writable: false, reason: READ_ONLY_REASON };
    stubFetch();
    renderPage();

    const field = screen.getByRole("spinbutton", { name: /Search history to read/ });
    expect((field as HTMLInputElement).disabled).toBe(true);
    expect(pausedStatements()).toBe(1);
    expect(document.querySelector("[data-saves-paused]")).toHaveTextContent(READ_ONLY_REASON);
    const section = document.querySelector("#data-collection") as HTMLElement;
    expect(section.querySelectorAll("[data-knob-locked]")).toHaveLength(2);
    for (const pick of within(section.querySelector("[data-collection-schedules]") as HTMLElement).getAllByRole("combobox")) {
      expect(pick).toBeDisabled();
    }
  });
});

describe("/settings — the data-source catalog is not a setting", () => {
  it("offers no catalog table, no Add and no section for it", () => {
    stubFetch();
    const { container } = renderPage();
    expect(container.querySelector("#data-sources")).toBeNull();
    expect(tabHrefs().some((href) => href?.includes("data-sources"))).toBe(false);
    for (const section of ["general", "alert-rules", "data-collection", "tv-dashboard", "ownership", "task-projects"] as const) {
      pickSection(section);
      expect(container.querySelector("[data-collection-row='ga4']"), `#${section}`).toBeNull();
      expect(screen.queryByText("Source catalog")).toBeNull();
    }
  });

  it("sends the catalog's old address to Integrations", () => {
    stubFetch();
    renderPage("data-sources");
    expect(screen.getByTestId("settings-location")).toHaveTextContent("/integrations");
  });
});

/** The number on the page is the documented arithmetic, the two limits the
 * store imposes are stated, and a rule the store has nothing to say about
 * never gets a zero it did not measure. */
function ruleStats(
  rules: AlertRuleStatsPayload["rules"],
  windowDays = 90,
): AlertRuleStatsPayload {
  return {
    generatedAt: "2026-09-04T12:00:00.000Z",
    windowDays,
    since: "2026-06-06T12:00:00.000Z",
    rules,
  };
}

const RULE_ROW = {
  ruleId: "flow-poisson-low",
  fired: 5,
  settled: 3,
  tuned: 1,
  tunedOpen: 0,
  acknowledged: 1,
  resolved: 1,
  tunes: 0,
};

describe("/settings/alert-rules — how often each rule was answered by tuning", () => {
  beforeEach(() => { initialSection = "alert-rules"; });
  it("shows the rule, the share as a bar, and the counts the share is read from", () => {
    state.ruleStats = ruleStats([RULE_ROW]);
    stubFetch();
    const { container } = renderPage();

    const row = container.querySelector(
      "[data-alert-rule-row='flow-poisson-low']",
    ) as HTMLElement;
    expect(within(row).getByText("Drop at normal volume")).toBeTruthy();
    expect(within(row).getByTitle("flow-poisson-low")).toBeTruthy();

    // Of the three this rule produced that are finished with, the operator
    // answered one by making the rule quieter.
    expect(within(row).getByText("33%")).toBeTruthy();
    expect(within(row).getByText("1 of 3 settled")).toBeTruthy();
    expect(within(row).getByText(/5 alerts/)).toBeTruthy();
    expect(row.closest("[data-alert-rule-record]")).toHaveTextContent("last 90 days");
    expect(row).not.toHaveTextContent("90 days");

    const bar = row.querySelector("[data-segment-bar]") as HTMLElement;
    expect(bar.getAttribute("aria-label")).toBe(
      "1 of 3 settled alerts from this rule were answered by tuning it",
    );
    expect(bar.querySelector("[data-segment='tuned']")).not.toBeNull();
  });

  it("proposes quietening a rule that crosses the line, and never applies it", () => {
    state.ruleStats = ruleStats([
      { ...RULE_ROW, fired: 22, settled: 8, tuned: 5, acknowledged: 2, resolved: 1 },
    ]);
    stubFetch();
    const { container } = renderPage();

    const proposal = container.querySelector(
      "[data-tune-proposal='flow-poisson-low']",
    ) as HTMLElement;
    expect(within(proposal).getByText(/make this rule quieter/)).toBeTruthy();
    expect(proposal.textContent).toMatch(/over 40%/);
    const row = container.querySelector("[data-alert-rule-row='flow-poisson-low']") as HTMLElement;
    const line = row.querySelector("[data-tune-rate-line]") as HTMLElement;
    expect(line.style.left).toBe("40%");
    expect(row.querySelector("[data-tune-rate-counts]")?.textContent).toBe("5 of 8 settled");

    // Guardrail settings are operator-only, so the proposal's only controls
    // are two answers, neither of them a setting.
    const answers = within(proposal).getAllByRole("button");
    expect(answers).toHaveLength(2);
    expect(within(proposal).getByRole("button", { name: /File task/ })).toBeTruthy();
    expect(
      within(proposal).getByRole("button", { name: "Keep it as it is" }),
    ).toBeTruthy();
    expect(proposal.querySelector("input")).toBeNull();
  });

  /** The decline is a note against this evidence, not a record, so the
   * eleventh alert asks again. */
  it("takes 'keep it as it is' against the evidence it was shown for, not forever", () => {
    window.localStorage.clear();
    const crossing = {
      ...RULE_ROW,
      fired: 22,
      settled: 8,
      tuned: 5,
      acknowledged: 2,
      resolved: 1,
    };
    state.ruleStats = ruleStats([crossing]);
    stubFetch();
    const first = renderPage();

    fireEvent.click(
      within(
        first.container.querySelector("[data-tune-proposal]") as HTMLElement,
      ).getByRole("button", { name: "Keep it as it is" }),
    );
    expect(first.container.querySelector("[data-tune-proposal]")).toBeNull();
    first.unmount();

    state.ruleStats = ruleStats([crossing]);
    stubFetch();
    const again = renderPage();
    expect(again.container.querySelector("[data-tune-proposal]")).toBeNull();
    again.unmount();

    state.ruleStats = ruleStats([{ ...crossing, settled: 9, tuned: 6 }]);
    stubFetch();
    const later = renderPage();
    expect(later.container.querySelector("[data-tune-proposal]")).not.toBeNull();
    window.localStorage.clear();
  });

  it("says nothing about a rule whose share is over the line on too little evidence", () => {
    // 3 of 4 is 75% and the OS stays quiet: one more click either way moves
    // that share 25 points.
    state.ruleStats = ruleStats([
      { ...RULE_ROW, fired: 6, settled: 4, tuned: 3, acknowledged: 1, resolved: 0 },
    ]);
    stubFetch();
    const { container } = renderPage();

    expect(within(
      container.querySelector("[data-alert-rule-row='flow-poisson-low']") as HTMLElement,
    ).getByText("75%")).toBeTruthy();
    expect(container.querySelector("[data-tune-proposal]")).toBeNull();
  });

  it("says how many times a rule was tuned", () => {
    state.ruleStats = ruleStats([{ ...RULE_ROW, tunes: 6 }], 90);
    stubFetch();
    const { container } = renderPage();

    const row = container.querySelector(
      "[data-alert-rule-row='flow-poisson-low']",
    ) as HTMLElement;
    expect(within(row).getByText("Tuned 6 times")).toBeTruthy();
  });

  it("prints no tune count when no decision was recorded", () => {
    state.ruleStats = ruleStats([RULE_ROW]);
    stubFetch();
    const { container } = renderPage();

    const row = container.querySelector(
      "[data-alert-rule-row='flow-poisson-low']",
    ) as HTMLElement;
    expect(row.querySelector("[data-tune-rate-tunes]")).toBeNull();
    expect(row.textContent).not.toMatch(/Tuned 0 times/);
  });

  it("names tunes that are not settled yet instead of counting them as 0%", () => {
    // A tune leaves its alert open by design, and a tuned alert then snoozed
    // is parked, so that answer sits outside the rate until the alert settles.
    state.ruleStats = ruleStats([
      { ...RULE_ROW, fired: 4, settled: 1, tuned: 0, tunedOpen: 2, acknowledged: 1, resolved: 0 },
    ]);
    stubFetch();
    const { container } = renderPage();

    const row = container.querySelector(
      "[data-alert-rule-row='flow-poisson-low']",
    ) as HTMLElement;
    expect(within(row).getByText("+2 tuned, not settled")).toBeTruthy();
  });

  it("says a rule with alerts but nothing settled has no rate YET, and draws no bar", () => {
    state.ruleStats = ruleStats([
      { ...RULE_ROW, fired: 3, settled: 0, tuned: 0, tunedOpen: 0, acknowledged: 0, resolved: 0 },
    ]);
    stubFetch();
    const { container } = renderPage();

    const row = container.querySelector(
      "[data-alert-rule-row='flow-poisson-low']",
    ) as HTMLElement;
    expect(within(row).getByText(/none settled yet/)).toBeTruthy();
    // An empty track would read as a measured zero.
    expect(row.querySelector("[data-segment-bar]")).toBeNull();
  });

  it("designs the empty state: no rule has fired, so no rule has a record", () => {
    state.ruleStats = ruleStats([]);
    stubFetch();
    const { container } = renderPage();

    const section = container.querySelector("#alert-rules") as HTMLElement;
    const record = section.querySelector("[data-alert-rule-record]") as HTMLElement;
    expect(record).toHaveTextContent("last 90 days");
    expect(within(record).getByText("No rule has fired")).toBeTruthy();
    expect(section.querySelector("[data-alert-rule-row]")).toBeNull();
    expect(within(section).getAllByLabelText(/Anomaly sensitivity/).length).toBeGreaterThan(0);
  });

  it("says the record is unknown when the store did not answer, and keeps the fields", () => {
    state.ruleStatsError = true;
    stubFetch();
    const { container } = renderPage();

    const section = container.querySelector("#alert-rules") as HTMLElement;
    expect(section.querySelector('[data-alert-rule-record="unavailable"]')).toHaveTextContent(
      "Tuning history unavailable",
    );
    expect(within(section).getAllByLabelText(/Anomaly sensitivity/).length).toBeGreaterThan(0);
  });
});

// The section owns the entity; the asset's own page owns which entity owns it,
// so the assets column is not offered here (an asset typed into two rows would
// be claimed twice).

function entities(): HTMLElement {
  return document.querySelector("#ownership") as HTMLElement;
}

describe("/settings — who owns what", () => {
  beforeEach(() => { initialSection = "ownership"; });
  it("edits the entity and never its asset list", () => {
    stubFetch();
    renderPage();

    const table = entities().querySelector("[data-collection-editor='entities']") as HTMLElement;
    for (const column of ["Id", "Name", "Legal form", "Registered in"]) {
      expect(within(table).getAllByText(column).length).toBeGreaterThan(0);
    }
    expect(within(table).queryByText("Assets")).toBeNull();
  });

  it("draws the ownership map, and says which assets nobody has claimed", () => {
    state.integrations = matrix(
      11.4,
      "2026-09",
      [
        { id: "meadow.example", displayName: "Meadow Board", isOs: false },
        { id: "northwind.example", displayName: "Northwind", isOs: false },
        { id: "system.example", displayName: "System", isOs: true },
        ...assetRefs("acorn.example"),
      ],
    );
    stubFetch();
    renderPage();

    const map = entities().querySelector("[data-entity-ownership]") as HTMLElement;
    expect(within(map).getByText("Example Ventures LLC")).toBeTruthy();
    expect(within(map).getByText("Meadow Board")).toBeTruthy();
    expect(within(map).getAllByRole("link")).toHaveLength(3);

    const unclaimed = map.querySelector("[data-entity-unowned]") as HTMLElement;
    expect(unclaimed.getAttribute("data-entity-unowned")).toBe("2");
    expect(within(unclaimed).getByText("Northwind").closest("a")?.getAttribute("href")).toBe(
      "/assets/northwind.example/settings",
    );
  });

  it("says nothing about unclaimed assets until the asset list has answered", () => {
    // An empty list is "nothing answered", not an all-clear.
    state.integrations = matrix(11.4, "2026-09", []);
    stubFetch();
    renderPage();

    expect(entities().querySelector("[data-entity-unowned]")).toBeNull();
  });

  it("adds an entity as one insert, and the Undo takes it out again", async () => {
    const calls = stubFetch();
    renderPage();

    fireEvent.click(within(entities()).getByRole("button", { name: "Add" }));
    expect(addForm().querySelectorAll("input, select, textarea")).toHaveLength(4);
    expect(within(addForm()).queryByLabelText(/assets|sites/i)).toBeNull();
    fireEvent.change(within(addForm()).getByLabelText("Id"), { target: { value: "second-co" } });
    fireEvent.change(within(addForm()).getByLabelText("Name"), { target: { value: "Second Co" } });
    fireEvent.click(within(addForm()).getByRole("button", { name: "Add" }));

    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    // No `assets` key: an entity that owns nothing yet is a real state.
    const added = { slug: "second-co", name: "Second Co" };
    const body = calls.find((c) => c.method === "PUT")!.body as { ops: { value: unknown }[] };
    expect(body.ops[0]!.value).toEqual(added);
    expect(body.ops[0]!.value).not.toHaveProperty("assets");
    expect(calls.find((c) => c.method === "PUT")!.body).toMatchObject({
      ops: [
        {
          kind: "file-json-insert",
          file: "config/entities.json",
          pointer: "/entities/-",
          value: added,
        },
      ],
    });

    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    const undo = toasts.success.mock.calls[0]?.[1] as { action: { onClick: () => void } };
    undo.action.onClick();
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    expect(calls.filter((c) => c.method === "PUT")[1]!.body).toMatchObject({
      ops: [
        {
          kind: "file-json-delete",
          file: "config/entities.json",
          pointer: "/entities/1",
          expect: added,
        },
      ],
    });
  });

  it("does not offer to rename the id an entity is filed under", () => {
    stubFetch();
    renderPage();

    const row = document.querySelector("[data-collection-row='example-ventures']") as HTMLElement;
    expect(within(row).getByLabelText("Name")).toBeTruthy();
    expect(within(row).queryByLabelText("Id")).toBeNull();
    expect(row.querySelector("[data-collection-fixed='slug']")).toHaveAttribute("title", "Fixed once added");
  });
});
