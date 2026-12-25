import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "./render";
import { integrationProvider, type CredentialSummary, type StripeBlockedRead } from "@noticeos/contract";
import type { SitesPayload } from "@shared/site-discovery";

const fetchProviderSites = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/api")>()), fetchProviderSites }));

import { StripeProductAssignments } from "@/routes/integrations/StripeProductAssignments";

const credential: CredentialSummary = {
  provider: "stripe", source: "store", fields: ["STRIPE_API_KEY"], assetsHeld: [], missingFields: [], auth: null, metadata: null,
  keyVersion: 1, createdAt: null, updatedAt: null, lastUsedAt: null, lastOkAt: null, lastError: null,
};

function show(blockedRead?: StripeBlockedRead) {
  const reason = blockedRead?.status === 401 || blockedRead?.status === 403 ? "refused" : "unreachable";
  const payload: SitesPayload = {
    discovery: { ok: false, provider: "stripe", checkedAt: "2026-09-23T15:00:00.000Z", reason, ...(blockedRead ? { blockedRead } : {}) },
    assets: [], spend: null,
  };
  fetchProviderSites.mockResolvedValue(payload);
  render(<QueryClientProvider client={new QueryClient()}>
    <StripeProductAssignments status={{ provider: integrationProvider("stripe")!, credential, assets: [] }} onClose={() => {}} />
  </QueryClientProvider>);
}

afterEach(() => { cleanup(); fetchProviderSites.mockReset(); });

describe("Stripe product mapping that Stripe blocks", () => {
  it.each([
    ["account", /account read \(HTTP 403\).*Read access to Accounts \(Accounts v2/],
    ["balance", /balance read \(HTTP 403\).*Read access to Balance/],
    ["products", /products read \(HTTP 403\).*Read access to Products/],
  ] as const)("names the blocked %s read, its permission and Stripe's request ID, and retries", async (read, message) => {
    show({ read, status: 403, requestId: "req_Synthetic1" });
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByText("req_Synthetic1")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await vi.waitFor(() => expect(fetchProviderSites).toHaveBeenCalledTimes(2));
  });

  it.each([
    [{ read: "balance", status: 401 }, /balance read \(HTTP 401\).*Replace the key/],
    [{ read: "products", status: 500 }, /products read failed \(HTTP 500\)/],
    [{ read: "account" }, /account read did not finish/],
    [undefined, /^Stripe products could not be loaded\.$/],
  ] as const)("asks for a permission only when Stripe refuses one: %o", async (blockedRead, message) => {
    show(blockedRead);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent("Read access");
    expect(screen.queryByText(/request ID/)).toBeNull();
  });
});
