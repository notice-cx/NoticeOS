// The running version, in Settings and on the Wall: what it says, that an open
// page follows an update, and that the public demo never asks.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as renderBare } from "@testing-library/react";
import type { ReactNode } from "react";
import { act, render, screen } from "./render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunningVersion } from "@shared/running-version";
import type { SystemBand } from "@shared/wall";
import { WallStrip } from "@/components/wall/WallStrip";
import { useRunningVersion } from "@/hooks/useRunningVersion";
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
  const running = useRunningVersion().data;
  return <WallStrip system={{} as SystemBand} assets={[]} nowMs={Date.now()} version={running ? versionText(running.version, ZONE) : undefined} />;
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

  it("changes on an open Wall after an update, and stays through the restart's failed reads", async () => {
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
