// The running version, in Settings and on the Wall: what it says, that an open
// page follows an update or stops naming the old version, and that the public
// demo never asks.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as renderBare } from "@testing-library/react";
import type { ReactNode } from "react";
import { act, render, screen } from "./render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunningVersion } from "@shared/running-version";
import type { SystemBand } from "@shared/wall";
import { withAppRelease } from "@shared/app-release";
import { WallStrip } from "@/components/wall/WallStrip";
import { useRunningVersion } from "@/hooks/useRunningVersion";
import { ApiError } from "@/lib/api";
import { createAppRelease } from "@/lib/app-release";
import { BrowserRuntimeProvider } from "@/lib/browser-context";
import { createBrowserRuntime } from "@/lib/browser-runtime";
import { versionText } from "@/lib/running-version";
import { RunningVersionLine } from "@/routes/settings/RunningVersionLine";

const fetchRunningVersion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (original) => ({ ...await original<typeof import("@/lib/api")>(), fetchRunningVersion }));

// 02:30 UTC on September 5 is still September 4 in Los Angeles.
const ZONE = "America/Los_Angeles";
const OLD: RunningVersion = { commit: "a".repeat(40), committedAt: "2026-09-05T02:30:00.000Z", modified: false, since: "2026-09-05T05:15:00.000Z" };
const NEW: RunningVersion = { commit: "b".repeat(40), committedAt: "2026-09-06T18:00:00.000Z", modified: false, since: "2026-09-06T20:00:00.000Z" };

function Client({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}
/** The Wall's header beside the read its route makes. */
function Wall() {
  return <WallStrip system={{} as SystemBand} assets={[]} nowMs={Date.now()} version={versionText(useRunningVersion(), ZONE)} />;
}
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => { vi.useFakeTimers(); fetchRunningVersion.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

describe("the running version", () => {
  it("is named with its date and since when it runs, in the workspace's time zone", async () => {
    fetchRunningVersion.mockResolvedValue({ version: OLD });
    render(<Client><RunningVersionLine timeZone={ZONE} /></Client>);
    await wait(10);
    expect(screen.getByText(/^Version/)).toHaveTextContent("Version Sep 4, 2026 · aaaaaaa");
    expect(screen.getByText(/^Running here since/)).toHaveTextContent("Running here since Sep 4, 2026, 10:15 PM PDT");
  });

  it("says so when the run has no known version, a time is missing or the image had local changes", async () => {
    fetchRunningVersion.mockResolvedValue({ version: null });
    render(<Client><RunningVersionLine timeZone={ZONE} /><Wall /></Client>);
    await wait(10);
    expect(screen.getAllByText("No known version")).toHaveLength(2);
    expect(screen.queryByText(/Running here since/)).toBeNull();

    fetchRunningVersion.mockResolvedValue({ version: { ...OLD, modified: true, since: null } });
    await wait(60_000);
    for (const line of screen.getAllByText(/^Version/)) expect(line).toHaveTextContent("Version Sep 4, 2026 · aaaaaaa with local changes");
    expect(screen.queryByText(/Running here since/)).toBeNull();
  });

  it("changes on an open Wall after an update that leaves the app unchanged, and stays through the restart's failed reads", async () => {
    fetchRunningVersion.mockResolvedValue({ version: OLD });
    const { container } = render(<Client><Wall /></Client>);
    const line = () => container.querySelector("[data-strip-version]");
    expect(line()).toBeNull();
    await wait(10);
    expect(line()).toHaveTextContent("Version Sep 4, 2026 · aaaaaaa");
    fetchRunningVersion.mockRejectedValue(new Error("restarting"));
    await wait(60_000);
    expect(line()).toHaveTextContent("Version Sep 4, 2026 · aaaaaaa");
    fetchRunningVersion.mockResolvedValue({ version: NEW });
    await wait(60_000);
    expect(line()).toHaveTextContent("Version Sep 6, 2026 · bbbbbbb");
  });

  it("is not named while the server answers with an error, and comes back with the next answer", async () => {
    fetchRunningVersion.mockResolvedValue({ version: OLD });
    const { container } = render(<Client><Wall /><RunningVersionLine timeZone={ZONE} /></Client>);
    const shown = () => ["[data-strip-version]", "[data-running-version]"].map(at => container.querySelector(at)?.textContent);
    await wait(10);
    fetchRunningVersion.mockRejectedValue(new ApiError("GET /api/version failed: 503", 503));
    await wait(60_000);
    expect(shown()).toEqual(["Couldn’t read the version", "Couldn’t read the version"]);
    fetchRunningVersion.mockResolvedValue({ version: NEW });
    await wait(60_000);
    for (const text of shown()) expect(text).toContain("Version Sep 6, 2026 · bbbbbbb");
  });

  it.each([
    { after: "an update of the app", away: false, wall: "Notice updated", settings: "Notice updated. Reload this page to see the new version." },
    { after: "a proxy answered for the restarting server", away: true, wall: "Couldn’t read the version", settings: "Couldn’t read the version. Reload this page to try again." },
  ])("is no longer the old one on a page the server stopped answering, after $after", async ({ away, wall, settings }) => {
    const [opened, updated] = ["a".repeat(64), "b".repeat(64)];
    let server = { release: opened, version: OLD, away: false };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => server.away ? new Response(null, { status: 502 })
      : withAppRelease(new Request(String(input), init), async () => Response.json({ version: server.version }), server.release));
    const runtime = createBrowserRuntime({ mode: "standalone", clientGeneration: 1 },
      { origin: location.origin, fetch, appRelease: createAppRelease(fetch, opened), sendAnswer: async () => {} });
    const { container } = renderBare(
      <BrowserRuntimeProvider value={{ runtime, workspaceLabel: null }}><Client><Wall /><RunningVersionLine timeZone={ZONE} /></Client></BrowserRuntimeProvider>);
    const strip = () => container.querySelector("[data-strip-version]"), line = () => container.querySelector("[data-running-version]");
    await wait(10);
    expect(strip()).toHaveTextContent("Version Sep 4, 2026 · aaaaaaa");
    expect(line()).toHaveTextContent("Version Sep 4, 2026 · aaaaaaa");

    server = { release: updated, version: NEW, away };
    await wait(60_000);
    server.away = false;
    await wait(60_000);
    expect(strip()?.textContent).toBe(wall);
    expect(line()?.textContent).toBe(settings);
  });

  it("is never asked for by the public demo", async () => {
    const fetch = vi.fn(async () => Response.json({ version: OLD }));
    const runtime = createBrowserRuntime({ mode: "demo", clientGeneration: 1, workspaceId: "11111111-1111-4111-8111-111111111111" }, { origin: location.origin, fetch, sendAnswer: async () => {} });
    const { container } = renderBare(
      <BrowserRuntimeProvider value={{ runtime, workspaceLabel: null }}><Client><Wall /></Client></BrowserRuntimeProvider>);
    await wait(120_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(container.querySelector("[data-strip-version]")).toBeNull();
  });
});
