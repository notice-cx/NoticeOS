// Coming back to Home, end to end: two devices of one person and a colleague
// over one server, whose saves run through the real route. A reload or refresh
// is not a visit, what was resolved elsewhere goes everywhere, and nothing a
// person sets aside changes a task or anyone else's list.

import { INTEGRATION_PROVIDERS } from "@noticeos/contract";
import { focusManager, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { HomeRoute } from "@/routes/HomeRoute";
import { RETURN_STATE_PATH } from "@shared/return-state";
import type { WorkProject } from "@shared/work";
import { handlePersonReturnState } from "../worker/person-preference-route";
import { wallMoneyResponse } from "./critical-response-fixtures";
import { memoryPreferences } from "./person-preference-memory";
import { item, payload, project } from "./tasks-next-fixtures";

const START = Date.parse("2026-12-16T15:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const workspaceId = "11111111-1111-4111-8111-111111111111";
const FOUNDER = "33333333-3333-4333-8333-333333333333";
const COLLEAGUE = "44444444-4444-4444-8444-444444444444";
const iso = (ms: number) => new Date(ms).toISOString();
const noSeries = { series: [], provisionalFrom: null, collectedAt: null, timeZoneChanges: [] };

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START); focusManager.setFocused(true); });
afterEach(() => { focusManager.setFocused(undefined); vi.useRealTimers(); localStorage.clear(); });

async function elapsed(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); await vi.dynamicImportSettled(); });
  await act(() => vi.advanceTimersByTimeAsync(10));
}
/** Every open page is looked at again, as when a person returns to it. */
async function lookAgain() {
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await elapsed(500);
}

function server() {
  const preferences = memoryPreferences();
  const ask = item({ id: "md-ask", title: "Keep the free plan?", priority: 1, createdAt: iso(START - 30 * DAY), updatedAt: iso(START - 30 * DAY), dependencies: [] });
  const state = {
    failing: new Set<string>(),
    /** Every request that was not a read. */
    writes: [] as string[],
    reads: [] as string[],
    /** When the tasks the server answers with were saved; null for just now. */
    savedAt: null as number | null,
    attention: [] as Record<string, unknown>[],
    review: null as Record<string, unknown> | null,
    projects: [
      project({ asset: "meadow.example", name: "Meadow Board", waiting: [ask, item({ id: "md-next", title: "Pick a logo", priority: 3, dependencies: [] })],
        inProgress: [item({ id: "md-work", title: "Speed up search", status: "in_progress", assignee: "agent", dependencies: [] })],
        blocked: [item({ id: "md-held", title: "Rewrite the pricing page", status: "blocked", dependencies: [{ id: "md-ask", type: "blocks", status: "open" }] })],
        counts: { open: 4, highPriority: 0, ready: 0, inProgress: 1, blocked: 1, closedRecent: 0, deferred: 0, waiting: 2 } }),
      project({ asset: "harbor.example", name: "Harbor Notes" }),
    ] as WorkProject[],
  };
  const card = (id: string, displayName: string) => ({ id, displayName, status: "live", openError: 0, openWarn: 0, work: null, dataSources: [],
    pulseReceivedAt: iso(Date.now()), firstReportAt: iso(START - 60 * DAY), activeUsers: noSeries, searchClicks: noSeries, netPeriod: "2026-12",
    booked: { currency: "USD", revenue: 0, cost: 0, net: 0 }, forecast: { currency: "USD", revenue: 0, cost: 0, net: 0 }, netByMonthCurrency: "USD", netByMonth: [], netByMonthProvisionalFrom: null,
    watches: id === "harbor.example" ? { open: 1, openChecks: [{ nextCheckDate: "2027-01-05", finalCheckDate: "2027-01-05" }], latest: null } : null,
    ...(id === "harbor.example" && state.review ? { panelReview: state.review, latestPanelDate: "2026-12-01" } : {}) });
  async function respond(person: string, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(String(input), location.origin);
    const path = url.pathname;
    const generatedAt = iso(Date.now());
    if ((init?.method ?? "GET") !== "GET") state.writes.push(`${init!.method} ${path}`); else state.reads.push(path);
    if (state.failing.has(path)) return Response.json({ error: "unavailable" }, { status: 503 });
    switch (path) {
      case "/api/wall": return Response.json(wallMoneyResponse({ generatedAt, osTimeZone: "UTC", attention: state.attention,
        assets: [card("meadow.example", "Meadow Board"), card("harbor.example", "Harbor Notes")] }));
      case "/api/work": return Response.json({ ...payload(state.projects), generatedAt, capturedAt: state.savedAt === null ? generatedAt : iso(state.savedAt) });
      case "/api/wall/feed": return Response.json({ generatedAt, since: generatedAt, items: [] });
      case "/api/integrations/health": return Response.json({ generatedAt, available: true, items: [], events: [] });
      case "/api/integrations/providers": return Response.json({ generatedAt, keyPresent: true, blockers: [], keyReason: null,
        providers: INTEGRATION_PROVIDERS.slice(0, 0) });
      case "/api/tasks/capabilities": return Response.json({ live: true });
      case RETURN_STATE_PATH: return handlePersonReturnState(new Request(url, { method: init?.method ?? "GET", body: init?.body,
        headers: { origin: url.origin, "content-type": "application/json" } }),
      { principalKind: "person", principalId: person, sessionId: person }, preferences.store);
      default: return new Response(null, { status: 404 });
    }
  }
  return { state, preferences, respond };
}
type Server = ReturnType<typeof server>;

let devices = 0;
async function open(from: Server, principalId = FOUNDER, mode: "hosted" | "standalone" = "hosted") {
  devices += 1;
  const sessionId = `22222222-2222-4222-8222-${String(devices).padStart(12, "0")}`;
  const runtime = createBrowserRuntime(mode === "hosted" ? { mode, clientGeneration: 1, workspaceId, sessionId, principalId } : { mode, clientGeneration: 1 },
    { origin: location.origin, fetch: (input, init) => from.respond(principalId, input, init), sendAnswer: async () => {} });
  const ui = render(<MemoryRouter><HomeRoute /></MemoryRouter>, { wrapper: ({ children }) =>
    <BrowserRuntimeProvider value={{ runtime, workspaceLabel: "Synthetic" }}><QueryClientProvider client={runtime.queries}>{children}</QueryClientProvider></BrowserRuntimeProvider> });
  await elapsed(200);
  const page = within(ui.container);
  return {
    page, container: ui.container,
    close: () => { ui.unmount(); runtime.retire(); },
    recap: () => ui.container.querySelector("[data-home-return]"),
    lead: () => ui.container.querySelector("#today-title")!.closest("section")!,
    press: async (name: string | RegExp) => { fireEvent.click(page.getByRole("button", { name })); await elapsed(100); },
    /** A choice in an open popover, which is drawn outside the page. */
    choose: async (name: RegExp) => { fireEvent.click(within(document.body).getByRole("button", { name })); await elapsed(100); },
  };
}
/** The founder used Home at START and is back `days` later. */
async function away(from: Server, days: number) {
  const first = await open(from);
  first.close();
  vi.setSystemTime(START + days * DAY);
}
const alert = (over: Record<string, unknown> = {}) => ({ id: 7, asset: "harbor.example", assetDisplayName: "Harbor Notes", severity: "error", kind: "anomaly",
  message: "Signups stopped", firedAt: iso(Date.now() - 2 * HOUR), firstFiredAt: iso(Date.now() - 2 * HOUR), metric: null, ruleId: "a-rule-without-words", ruleInputs: null,
  correlatedChanges: [], occurrences: 1, ...over });
const closeTask = (from: Server, id: string, title: string) => from.state.projects[1]!.recentlyClosed.push(item({ id, title, status: "closed", closedAt: iso(Date.now() - HOUR) }));

it("keeps the recap through reloads and refreshes until it is marked as read", async () => {
  const from = server();
  await away(from, 3);
  closeTask(from, "hn-done", "Fix the export");
  const saves = () => from.preferences.rows.length;
  expect(saves()).toBe(1);
  let home = await open(from);
  expect(home.recap()).toHaveTextContent("Since your last visit");
  expect(home.recap()).toHaveTextContent("1 task closed");
  await elapsed(12 * 60_000);
  await lookAgain();
  fireEvent.pointerDown(document.body);
  home.close();
  home = await open(from);
  expect(home.recap()).toHaveTextContent("Fix the export");
  expect(saves()).toBe(1);

  await home.press("Mark as read");
  expect(saves()).toBe(2);
  expect(home.recap()).not.toHaveTextContent("Fix the export");
  await home.press("Show again");
  expect(home.recap()).toHaveTextContent("Fix the export");
  home.close();
  home = await open(from);
  expect(home.recap()).toBeNull();
  home.close();
});

it("says a quiet absence in one line, and takes the person's first press as the visit", async () => {
  const from = server();
  await away(from, 14);
  const home = await open(from);
  expect(home.recap()).toHaveAttribute("data-home-return", "quiet");
  expect(home.recap()).toHaveTextContent("Tasks that closed soon after that visit may be missing.");
  expect(home.recap()).toHaveTextContent("1 product is still being measured.");
  expect(from.preferences.rows).toHaveLength(1);
  fireEvent.pointerDown(document.body);
  await elapsed(100);
  expect(from.preferences.rows).toHaveLength(2);
  expect(home.recap()).toHaveAttribute("data-home-return", "quiet");
  home.close();
  const again = await open(from);
  expect(again.recap()).toBeNull();
  again.close();
});

it("waits for newer tasks before it takes a visit or says that nothing waits", async () => {
  const from = server();
  const newest = async () => { from.state.savedAt = null; await elapsed(31_000); };
  // The server answers first with the tasks it saved before the night.
  from.state.savedAt = START - 9 * HOUR;
  let home = await open(from);
  expect(home.recap()).toBeNull();
  expect(from.preferences.rows).toHaveLength(0);
  await newest();
  expect(from.preferences.rows).toHaveLength(1);
  expect(home.recap()).toBeNull();
  home.close();

  vi.setSystemTime(START + 3 * DAY);
  from.state.savedAt = START + 2 * DAY;
  home = await open(from);
  expect(home.recap()).toHaveTextContent("No change was found since your last visit");
  expect(home.recap()).toHaveTextContent("so later changes are missing.");
  expect(home.lead()).toHaveTextContent("Keep the free plan?");
  expect(home.lead()).not.toHaveTextContent("Speed up search");
  fireEvent.pointerDown(document.body);
  await elapsed(100);
  expect(from.preferences.rows).toHaveLength(1);
  closeTask(from, "hn-done", "Fix the export");
  await newest();
  expect(home.recap()).toHaveTextContent("1 task closed");
  await home.press("Mark as read");
  home.close();

  vi.setSystemTime(START + 6 * DAY);
  from.state.savedAt = START + 5 * DAY;
  from.state.attention = [alert()];
  from.state.projects[0]!.waiting = [];
  from.state.projects[0]!.counts.waiting = 0;
  home = await open(from);
  expect(home.recap()).toHaveTextContent("Open decisionsNone in what could be read.");
  await newest();
  expect(home.recap()).toHaveTextContent("Open decisionsNo decision waits for you.");
  home.close();
});

it("drops what was resolved, and what was read or answered elsewhere, on every device", async () => {
  const from = server();
  await away(from, 3);
  from.state.attention = [alert()];
  closeTask(from, "hn-done", "Fix the export");
  const laptop = await open(from);
  const phone = await open(from);
  for (const device of [laptop, phone]) {
    expect(device.lead()).toHaveTextContent("Needs attention");
    expect(device.recap()).toHaveTextContent("New problems, still open");
  }
  from.state.attention = [];
  from.state.projects[0]!.waiting.shift();
  from.state.projects[0]!.counts.waiting = 1;
  await lookAgain();
  for (const device of [laptop, phone]) {
    expect(device.container).not.toHaveTextContent("Signups stopped");
    expect(device.recap()).not.toHaveTextContent("New problems");
    expect(device.container).not.toHaveTextContent("Keep the free plan?");
    expect(device.lead()).toHaveTextContent("Pick a logo");
  }
  await phone.press("Mark as read");
  await lookAgain();
  expect(laptop.recap()).toBeNull();
  laptop.close(); phone.close();
});

it("hides a decision for the person who set the reminder, everywhere, and for nobody else", async () => {
  const from = server();
  const laptop = await open(from);
  const phone = await open(from);
  const colleague = await open(from, COLLEAGUE);
  await laptop.press("Remind me");
  await laptop.choose(/^Tomorrow/u);
  expect(laptop.lead()).toHaveTextContent("Pick a logo");
  expect(laptop.lead()).toHaveTextContent("“Keep the free plan?” comes back to your Home Thu, Dec 17. It stays open for everyone else.");
  await lookAgain();
  expect(phone.lead()).toHaveTextContent("Pick a logo");
  expect(phone.container.querySelector('[data-queue-item="md-ask"]')).toBeNull();
  expect(phone.lead()).toHaveTextContent("Set aside (1)");
  // The colleague's list and its order are what they were, and so is the task.
  expect(colleague.lead()).toHaveTextContent("Keep the free plan?");
  expect([...colleague.container.querySelectorAll("[data-queue-item]")].map((row) => row.getAttribute("data-queue-item"))).toEqual(["md-ask", "md-next"]);
  expect(new Set(from.state.writes)).toEqual(new Set([`PUT ${RETURN_STATE_PATH}`]));

  await phone.press("Show now");
  await lookAgain();
  expect(laptop.lead()).toHaveTextContent("Keep the free plan?");
  await laptop.press("Remind me");
  await laptop.choose(/^Tomorrow/u);
  vi.setSystemTime(START + DAY + 12 * HOUR);
  await lookAgain();
  expect(laptop.lead()).toHaveTextContent("Keep the free plan?");
  expect(laptop.lead()).toHaveTextContent("You asked to see this again.");
  laptop.close(); phone.close(); colleague.close();
});

it("says why the decision is first, what waiting holds up and what goes on when it is left pending", async () => {
  const from = server();
  const home = await open(from);
  expect(home.lead()).toHaveTextContent("First because it has the highest priority. Waiting holds up 1 task: “Rewrite the pricing page”.");
  const continues = () => home.lead().querySelector<HTMLDetailsElement>("[data-what-continues]")!;
  expect(continues().open).toBe(false);
  const before = from.state.writes.length;
  await home.press("Leave pending");
  expect(home.lead()).toHaveTextContent("“Keep the free plan?” is left pending. No answer was sent.");
  expect(continues().open).toBe(true);
  expect(continues()).toHaveTextContent(/In progress, not waiting for you.*Speed up search/u);
  expect(continues()).toHaveTextContent(/Still being measured.*Harbor Notes/u);
  expect(continues()).toHaveTextContent(/Waiting for your answers.*Rewrite the pricing page/u);
  expect(from.state.writes).toHaveLength(before);
  home.close();
});

it("does not interrupt for a late review or a problem an agent is already fixing", async () => {
  const from = server();
  from.state.review = { taskId: "hn-review", panelDate: "2026-12-01", dueAt: iso(START - 2 * DAY), status: "open", closedAt: null, panel: false };
  from.state.projects[1]!.inProgress = [item({ id: "hn-fix", title: "Fix signups", status: "in_progress", assignee: "agent", dependencies: [] })];
  from.state.attention = [alert({ handoffTasks: [{ kind: "alert", key: "7", taskId: "hn-fix", status: "open", closedAt: null }] })];
  const home = await open(from);
  expect(home.lead()).toHaveTextContent("Your decision");
  expect(home.lead()).toHaveTextContent("Keep the free plan?");
  expect(home.container.querySelector("#home-problems")).toHaveTextContent("review overdue");
  // Nobody is on it any more: it needs the person now.
  from.state.projects[1]!.inProgress = [];
  await lookAgain();
  expect(home.lead()).toHaveTextContent("Needs attention");
  home.close();
});

it("says when the last visit, the tasks or a reminder could not be read or saved", async () => {
  const from = server();
  await away(from, 3);
  from.state.failing.add(RETURN_STATE_PATH);
  let home = await open(from);
  await elapsed(1_000);
  expect(home.recap()).toHaveTextContent("Your last visit couldn’t be read, so changes since then aren’t listed.");
  expect(home.page.queryByRole("button", { name: "Remind me" })).toBeNull();
  fireEvent.pointerDown(document.body);
  await elapsed(100);
  expect(from.preferences.rows).toHaveLength(1);
  home.close();

  from.state.failing.clear();
  home = await open(from);
  from.state.failing.add(RETURN_STATE_PATH);
  await home.press("Remind me");
  await home.choose(/^In 3 days/u);
  expect(within(home.lead()).getByRole("alert")).toHaveTextContent("The reminder wasn’t saved.");
  expect(home.lead()).toHaveTextContent("Keep the free plan?");
  home.close();

  from.state.failing = new Set(["/api/work"]);
  home = await open(from);
  await elapsed(5_000);
  expect(home.recap()).toHaveTextContent("No change was found since your last visit");
  expect(home.recap()).toHaveTextContent("Tasks couldn’t be read, so changes to them are missing.");
  fireEvent.pointerDown(document.body);
  await elapsed(100);
  // Unread changes are still ahead of the saved visit.
  expect(from.preferences.rows).toHaveLength(1);
  home.close();
});

it("keeps both in the browser on a standalone installation and asks the server for neither", async () => {
  const from = server();
  let home = await open(from, FOUNDER, "standalone");
  await home.press("Remind me");
  await home.choose(/^In a week/u);
  home.close();
  vi.setSystemTime(START + 3 * DAY);
  closeTask(from, "hn-done", "Fix the export");
  home = await open(from, FOUNDER, "standalone");
  expect(home.lead()).toHaveTextContent("Pick a logo");
  expect(home.recap()).toHaveTextContent("1 task closed");
  await home.press("Mark as read");
  home.close();
  home = await open(from, FOUNDER, "standalone");
  expect(home.recap()).toBeNull();
  home.close();
  expect(from.state.reads).not.toContain(RETURN_STATE_PATH);
  expect(from.state.writes).toEqual([]);
});
