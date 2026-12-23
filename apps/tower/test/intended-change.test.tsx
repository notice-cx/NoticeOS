import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FlagRecord } from "@shared/asset-detail";
import { AlertRow } from "@/components/AlertRow";
import { fireEvent, render, screen, waitFor } from "./render";

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));
afterEach(() => {
  vi.unstubAllGlobals();
  toasts.success.mockClear();
});

const NOW = Date.parse("2026-09-04T12:00:00.000Z");
const FIRED = "2026-09-03T04:00:00.000Z";

function show(ruleId: string, ruleInputs: Record<string, unknown>): void {
  const flag: FlagRecord = {
    id: 7, severity: "warn", kind: "anomaly", metric: "check", message: "changed", ruleId, ruleInputs,
    firedAt: FIRED, firstFiredAt: FIRED, occurrences: 1, correlatedChanges: [],
    disposition: null, dispositionAt: null, dispositionNote: null, snoozeUntil: null, ackExpiry: null, resolvedAt: null,
    liveness: { state: "live" },
  } as unknown as FlagRecord;
  const wrap = (node: ReactNode) => (
    <QueryClientProvider client={new QueryClient()}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>
  );
  render(wrap(<AlertRow flag={flag} nowMs={NOW} assetId="northwind.example" />));
}

describe("an alert about a lasting change", () => {
  it.each([
    ["hygiene-sitemap", { reason: "count-collapse", urls: 40, previous_urls: 400 }],
    ["hygiene-html-depth", { words: 300, baseline_median: 800 }],
    ["hygiene-security-headers", { missing_headers: ["content-security-policy"] }],
    ["hygiene-page-structure", { failures: ["http-404"], expected_by: "earlier-check" }],
    ["hygiene-page-structure", { failures: ["noindex"], expected_by: "earlier-check" }],
  ])("offers This was intended in place of Resolve: %s %j", (ruleId, inputs) => {
    show(ruleId, inputs);
    expect(screen.getAllByRole("button", { name: "This was intended" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Resolve alert" })).toBeNull();
  });

  it.each([
    ["hygiene-sitemap", { reason: "unreachable", http_status: 404 }],
    ["hygiene-page-structure", { failures: ["http-404"], expected_by: "sitemap" }],
    ["hygiene-page-structure", { failures: ["no-ad-script"] }],
    ["hygiene-home-unreachable", { http_status: 500 }],
  ])("keeps Resolve on a fault: %s %j", (ruleId, inputs) => {
    show(ruleId, inputs);
    expect(screen.getAllByRole("button", { name: "Resolve alert" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "This was intended" })).toBeNull();
  });

  it("resolves the alert in one press and says what checks do next", async () => {
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetcher);
    show("hygiene-sitemap", { reason: "count-collapse", urls: 40, previous_urls: 400 });
    fireEvent.click(screen.getAllByRole("button", { name: "This was intended" })[0]!);

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Change accepted. Checks now compare with this version", expect.anything()));
    expect(fetcher.mock.calls[0]![0]).toBe("/api/flags/7");
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toEqual({ action: "resolve" });
  });
});
