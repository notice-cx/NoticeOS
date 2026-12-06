import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "./render";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { integrationProvider, type CredentialSource, type IntegrationProviderId } from "@noticeos/contract";
import { legacyEnvProviders, type IntegrationProviderStatus } from "@shared/integrations-page";

// A hosted server's own Google app reaches the browser as an app summary whose
// source is the server's environment. The Google and AdSense panels then show
// the sign-in press and no client setup, and System health does not list the
// app as a legacy credential.

const state = vi.hoisted(() => ({ providers: [] as unknown[] }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/useSettings", () => ({ useSettings: () => ({ data: undefined, isPending: true, isError: false }) }));
vi.mock("@/hooks/useConfigWritable", () => ({ useConfigWritable: () => ({ writable: true, reason: null }) }));
vi.mock("@/hooks/useIntegrationProviders", () => ({
  INTEGRATION_PROVIDERS_KEY: ["integration-providers"],
  useIntegrationProviders: () => ({ data: { providers: state.providers }, isPending: false, isError: false, error: null }),
}));
vi.mock("@/hooks/useIntegrationHealth", () => ({
  INTEGRATION_HEALTH_KEY: ["integration-health"],
  useIntegrationHealth: () => ({ data: undefined, isError: false, status: { items: [] } }),
}));

import { ProviderConnectPanel } from "@/routes/integrations/ProviderConnectPanel";

function status(id: IntegrationProviderId, source: CredentialSource): IntegrationProviderStatus {
  return { provider: integrationProvider(id)!, assets: [], credential: {
    provider: id, source, fields: [], assetsHeld: [], missingFields: [], auth: null, metadata: null,
    keyVersion: null, createdAt: null, updatedAt: null, lastUsedAt: null, lastOkAt: null, lastError: null,
  } };
}

function renderPanel(provider: "google" | "adsense", app: CredentialSource) {
  state.providers = [status(`${provider}-oauth-app`, app)];
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ProviderConnectPanel status={status(provider, "none")} opened="form" asset={null} canConnect items={[]} names={new Map()}
          onClose={() => {}} onChanged={async () => {}} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe.each(["google", "adsense"] as const)("the %s panel of a workspace with no app of its own", (provider) => {
  it("shows the sign-in press and no client setup when the server supplies the app", () => {
    renderPanel(provider, "env");
    expect(document.querySelector('[data-google-setup="hosted"]')).not.toBeNull();
    expect(document.querySelector("[data-google-client-file]")).toBeNull();
    expect(document.querySelector("[data-google-continue]")).not.toHaveAttribute("disabled");
  });

  it("shows the client setup, with nothing to press, when there is no app", () => {
    renderPanel(provider, "none");
    expect(document.querySelector('[data-google-setup="self-hosted"]')).not.toBeNull();
    expect(document.querySelector("[data-google-client-file]")).not.toBeNull();
    expect(document.querySelector("[data-google-continue]")).toHaveAttribute("disabled");
  });
});

it("lists environment credentials as legacy on a standalone installation only", () => {
  const providers = [status("google-oauth-app", "env"), status("adsense-oauth-app", "env"), status("google", "store")];
  expect(legacyEnvProviders({ providers }, true)).toEqual(["google-oauth-app", "adsense-oauth-app"]);
  expect(legacyEnvProviders({ providers }, false)).toEqual([]);
});
