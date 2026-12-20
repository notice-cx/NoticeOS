// The connect panel and the Integrations row's one status: a connection is
// never shown as working ahead of the provider's answer; the answer is drawn
// (Checking → Key accepted, or the refusal in plain words); a secret is never
// shown back; and the row derives one status in a fixed order.

import { act, fireEvent, render, screen, within } from "./render";
import { describe, expect, it, vi } from "vitest";
import type { ConnectVerdict, CredentialSummary, IntegrationHealthItem, IntegrationProvider } from "@noticeos/contract";
import { integrationProvider } from "@noticeos/contract";
import { connectsInPanel, refusalLine } from "@shared/connect-panel";
import { connectionLabel, connectionStatus } from "@shared/connection-status";
import { ConnectPanel } from "@/components/ConnectPanel";
import { ApiError } from "@/lib/api";

const BING = integrationProvider("bing-webmaster")!;
const DATAFORSEO = integrationProvider("dataforseo")!;
const SECRET = "SEKRIT-panel-do-not-echo";
const AT = "2026-09-22T12:00:00.000Z";

function credential(over: Partial<CredentialSummary> = {}): CredentialSummary {
  return {
    provider: "bing-webmaster", source: "none", fields: [], assetsHeld: [], missingFields: [], auth: null,
    metadata: null, keyVersion: null, createdAt: null, updatedAt: null, lastUsedAt: null, lastOkAt: null, lastError: null,
    ...over,
  };
}
const stored = (over: Partial<CredentialSummary> = {}) =>
  credential({ source: "store", fields: ["BING_WEBMASTER_API_KEY"], keyVersion: 1, createdAt: AT, updatedAt: AT, ...over });

/** A promise the test resolves by hand, so the Checking state can be seen. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function renderPanel(provider: IntegrationProvider, onConnect: (fields: Record<string, string>) => Promise<ConnectVerdict>, over: { canConnect?: boolean; onClose?: () => void } = {}) {
  return render(<ConnectPanel provider={provider} onConnect={onConnect} onClose={over.onClose ?? (() => {})} canConnect={over.canConnect} />);
}

/** One monitored operation for Bing on one site. */
const op = (state: IntegrationHealthItem["state"], over: Partial<IntegrationHealthItem> = {}): IntegrationHealthItem => ({
  id: `${state}-${over.asset ?? "a.test"}`, provider: "bing-webmaster", capability: "bing-daily", label: "Bing daily reports",
  asset: "a.test", detail: null, report: null, reportDate: null, state, lastAttemptAt: state === "never-run" ? null : AT, lastSuccessAt: state === "healthy" ? AT : null,
  nextAttemptAt: null, failure: state === "failing" ? "access" : null, code: null, action: "Review.", coverage: "monitored", ...over,
});
const row = (summary: CredentialSummary, items: IntegrationHealthItem[]) => connectionStatus("bing-webmaster", summary, items).kind;

describe("the row's one status", () => {
  it("says Not connected until something complete is stored", () => {
    expect(row(credential(), [])).toBe("not-connected");
    expect(row(stored({ missingFields: ["BING_WEBMASTER_API_KEY"] }), [op("healthy")])).toBe("not-connected");
  });

  it("never calls a saved key accepted before the provider answered a test of it", () => {
    expect(row(stored(), [])).toBe("not-checked");
    expect(row(stored(), [op("never-run")])).toBe("collecting");
    expect(row(stored({ lastOkAt: AT, lastUsedAt: AT }), [])).toBe("key-accepted");
    expect(connectionLabel("key-accepted", "sign-in")).toBe("Signed in");
  });

  it("leads with the worst news now, then the strongest proof", () => {
    const ok = stored({ lastOkAt: AT, lastUsedAt: AT });
    expect(row(stored({ lastError: "refused", lastUsedAt: AT }), [op("healthy")])).toBe("failing");
    expect(row(ok, [op("failing")])).toBe("failing");
    expect(row(ok, [op("stale")])).toBe("overdue");
    // One site with a stored result is a working connection; another site
    // still awaiting its first run is that site's detail, not the row's.
    expect(row(ok, [op("never-run", { asset: "b.test" }), op("healthy"), op("idle", { asset: "c.test" })])).toBe("working");
    expect(row(ok, [op("paused")])).toBe("not-using");
  });

  it("opens the panel only for providers that declare a connect kind", () => {
    expect(connectsInPanel(BING)).toBe(true);
    expect(connectsInPanel(DATAFORSEO)).toBe(true);
    // Google signs in in the panel, and Discord and the calendar feeds connect
    // there too; nothing keeps its own setup page by default.
    expect(connectsInPanel(integrationProvider("google")!)).toBe(true);
    expect(connectsInPanel(integrationProvider("discord")!)).toBe(true);
    expect(connectsInPanel(integrationProvider("calendar")!)).toBe(true);
    expect(refusalLine(BING, "refused")).toBe("Bing Webmaster Tools rejected this key");
    expect(refusalLine(DATAFORSEO, "refused")).toBe("DataForSEO rejected these details");
    expect(refusalLine(BING, "unreachable")).toBe("No response from Bing Webmaster Tools");
  });
});

describe("the connect panel", () => {
  it("shows a Cloudflare HTTP failure and code instead of claiming there was no response", async () => {
    const value = crypto.randomUUID();
    renderPanel(integrationProvider("cloudflare")!, vi.fn(async () => ({
      verdict: "unreachable", checkedAt: AT, failure: { kind: "http", status: 400, providerCode: 10000 },
    }) as ConnectVerdict));
    const dialog = screen.getByRole("dialog", { name: "Cloudflare" });
    fireEvent.change(within(dialog).getByLabelText("Account ID"), { target: { value: "a".repeat(32) } });
    fireEvent.change(within(dialog).getByLabelText("API token"), { target: { value } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Connect" })));
    expect(dialog.querySelector('[data-connect-state="unreachable"]')).toHaveTextContent("Cloudflare: Request failed · HTTP 400 · Code 10000");
    expect(within(dialog).queryByText(/No response/)).toBeNull();
    expect(within(dialog).getByLabelText("API token")).toHaveValue(value);
    expect(dialog.textContent).not.toContain(value);
  });

  it("shows Cloudflare database access without calling databases assets or echoing its token", async () => {
    const provider = integrationProvider("cloudflare")!;
    const value = crypto.randomUUID();
    renderPanel(provider, vi.fn(async () => ({ verdict: "accepted", checkedAt: AT, facts: { databases: 2 } }) as ConnectVerdict));
    const dialog = screen.getByRole("dialog", { name: "Cloudflare" });
    fireEvent.change(within(dialog).getByLabelText("Account ID"), { target: { value: "a".repeat(32) } });
    fireEvent.change(within(dialog).getByLabelText("API token"), { target: { value } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Connect" })));
    expect(dialog.querySelector('[data-connect-fact="databases"]')).toHaveTextContent("2databases");
    expect(dialog.querySelector('[data-connect-fact="products"]')).toBeNull();
    expect(dialog.innerHTML).not.toContain(value);
  });

  it("opens empty, with where to get the key beside its field", () => {
    renderPanel(BING, vi.fn());
    const dialog = screen.getByRole("dialog", { name: "Bing Webmaster Tools" });
    const key = within(dialog).getByLabelText("API key");
    expect(key).toHaveValue("");
    expect(key).toHaveAttribute("type", "password");
    expect(key).toHaveFocus();
    expect(within(dialog).getByRole("link", { name: "Get a key" })).toHaveAttribute("href", "https://www.bing.com/webmasters/settings/api");
    expect(within(dialog).getByRole("button", { name: "Connect" })).toBeDisabled();
    expect(within(dialog).queryByText(/accepted|Connected/)).toBeNull();
  });

  it("checks, then shows Key accepted with what the answer proved, and never the key", async () => {
    const answer = deferred<ConnectVerdict>();
    const onConnect = vi.fn(() => answer.promise);
    renderPanel(BING, onConnect);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("API key"), { target: { value: `  ${SECRET} ` } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    expect(onConnect).toHaveBeenCalledWith({ BING_WEBMASTER_API_KEY: SECRET });
    expect(within(dialog).getByRole("button", { name: "Checking" })).toBeDisabled();
    expect(within(dialog).getByLabelText("API key")).toBeDisabled();
    expect(within(dialog).queryByText("Key accepted")).toBeNull();

    await act(async () => answer.resolve({ verdict: "accepted", checkedAt: AT, facts: { sites: 2 } }));
    expect(within(dialog).getByText("Key accepted")).toBeInTheDocument();
    expect(dialog.querySelector('[data-connect-fact="products"]')).toHaveTextContent("2products");
    expect(within(dialog).queryByLabelText("API key")).toBeNull();
    expect(dialog.innerHTML).not.toContain(SECRET);
    expect(within(dialog).getByRole("button", { name: "Done" })).toHaveFocus();
  });

  it("shows DataForSEO's credit, and nothing where the account stated none", async () => {
    const onConnect = vi.fn(async () => ({ verdict: "accepted", checkedAt: AT, facts: { creditUsd: "18.72" } }) as ConnectVerdict);
    renderPanel(DATAFORSEO, onConnect);
    const dialog = screen.getByRole("dialog", { name: "DataForSEO" });
    expect(within(dialog).getByLabelText("API login")).toHaveAttribute("type", "text");
    fireEvent.change(within(dialog).getByLabelText("API login"), { target: { value: "op@example.test" } });
    expect(within(dialog).getByRole("button", { name: "Connect" })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("API password"), { target: { value: SECRET } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Connect" })));
    expect(dialog.querySelector('[data-connect-fact="credit"]')).toHaveTextContent("$18.72credit");
  });

  it("puts the provider's refusal under the field and clears the refused secret", async () => {
    renderPanel(DATAFORSEO, vi.fn(async () => ({ verdict: "refused", checkedAt: AT }) as ConnectVerdict));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("API login"), { target: { value: "op@example.test" } });
    fireEvent.change(within(dialog).getByLabelText("API password"), { target: { value: SECRET } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Connect" })));

    expect(dialog.querySelector('[data-connect-state="refused"]')).toHaveTextContent("DataForSEO rejected these details");
    expect(within(dialog).getByLabelText("API password")).toHaveValue("");
    expect(within(dialog).getByLabelText("API login")).toHaveValue("op@example.test");
    expect(within(dialog).queryByText("Key accepted")).toBeNull();
  });

  it("keeps what was typed when the provider does not answer, so Connect can be pressed again", async () => {
    const onConnect = vi.fn(async () => ({ verdict: "unreachable", checkedAt: AT }) as ConnectVerdict);
    renderPanel(BING, onConnect);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("API key"), { target: { value: SECRET } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Connect" })));
    expect(dialog.querySelector('[data-connect-state="unreachable"]')).toHaveTextContent("No response from Bing Webmaster Tools");
    expect(within(dialog).getByRole("button", { name: "Connect" })).toBeEnabled();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Connect" })));
    expect(onConnect).toHaveBeenCalledTimes(2);
  });

  it("names a field the server refused under that field, and a failed save plainly", async () => {
    const onConnect = vi.fn()
      .mockRejectedValueOnce(new ApiError("API key is required.", 422, "invalid_credential", "BING_WEBMASTER_API_KEY"))
      .mockRejectedValueOnce(new ApiError("credential_connect_failed", 500, "credential_connect_failed"));
    renderPanel(BING, onConnect);
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("API key"), { target: { value: SECRET } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Connect" })));
    expect(within(dialog).getByLabelText("API key")).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByText("API key is required.")).toBeInTheDocument();

    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Connect" })));
    expect(dialog.querySelector('[data-connect-state="failed"]')).toHaveTextContent("Not saved · try again");
  });

  // PostHog asks for the account's one key, and the region is part of the
  // answer: found, never a field.
  it("connects PostHog with the one key it shows, and names the region that accepted it", async () => {
    const POSTHOG = integrationProvider("posthog")!;
    const answer = deferred<ConnectVerdict>();
    const onConnect = vi.fn(() => answer.promise);
    renderPanel(POSTHOG, onConnect);
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelectorAll("input")).toHaveLength(1);
    expect(within(dialog).queryByRole("combobox")).toBeNull();
    expect(within(dialog).getByRole("list", { name: "Personal API key access" })).toHaveTextContent("Project: read");
    const connect = within(dialog).getByRole("button", { name: "Connect" });
    expect(connect).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Personal API key"), { target: { value: SECRET } });
    expect(connect).toBeEnabled();
    fireEvent.click(connect);
    expect(onConnect).toHaveBeenCalledWith({ POSTHOG_API_KEY: SECRET });
    await act(async () => answer.resolve({ verdict: "accepted", checkedAt: AT, facts: { projects: 3, region: "eu" } }));
    expect(dialog.querySelector('[data-connect-state="accepted"]')).toHaveTextContent("Key accepted · EU");
    expect(dialog.querySelector('[data-connect-fact="projects"]')).toHaveTextContent("3");
    expect(dialog.textContent).not.toContain(SECRET);
  });

  // An accepted connection is named for what was given, from the provider's
  // declared credential: never "Key accepted" for an email and a password.
  it("says Signed in after an email-and-password sign-in, and Key accepted only for a key", async () => {
    const MEDIAVINE = integrationProvider("mediavine")!;
    const onConnect = vi.fn(async () => ({ verdict: "accepted", checkedAt: AT, facts: {} }) as ConnectVerdict);
    const { unmount } = renderPanel(MEDIAVINE, onConnect);
    let dialog = screen.getByRole("dialog", { name: "Mediavine" });
    fireEvent.change(within(dialog).getByLabelText("Email"), { target: { value: "op@example.test" } });
    fireEvent.change(within(dialog).getByLabelText("Password"), { target: { value: SECRET } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    expect(await within(dialog).findByText("Signed in")).toBeInTheDocument();
    expect(within(dialog).queryByText(/Key accepted/)).toBeNull();
    unmount();

    renderPanel(BING, vi.fn(async () => ({ verdict: "accepted", checkedAt: AT, facts: { sites: 1 } }) as ConnectVerdict));
    dialog = screen.getByRole("dialog", { name: "Bing Webmaster Tools" });
    fireEvent.change(within(dialog).getByLabelText("API key"), { target: { value: SECRET } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    expect(await within(dialog).findByText("Key accepted")).toBeInTheDocument();
  });

  it("keeps unsaved webhook edits when disconnect is cancelled and reports unconfirmed saves", async () => {
    const onConnect = vi.fn().mockRejectedValue(new Error("lost response"));
    const onDisconnect = vi.fn();
    render(<ConnectPanel provider={integrationProvider("discord")!} onConnect={onConnect} onClose={() => {}}
      manage={{ stops: [], onDisconnect }} webhookRevision={AT}
      webhookRouting={{ destinations: [{ id: "default", label: "General", format: "discord" }], routes: { default: "default" } }} />);
    const ui = within(screen.getByRole("dialog"));
    fireEvent.change(ui.getByLabelText(/Channel name/), { target: { value: "Operations" } });
    fireEvent.click(ui.getByRole("button", { name: "Disconnect" }));
    expect(ui.queryByRole("textbox")).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "Cancel" }));
    expect(ui.getByLabelText(/Channel name/)).toHaveValue("Operations");
    expect(onDisconnect).not.toHaveBeenCalled();
    fireEvent.click(ui.getByRole("button", { name: "Test and save" }));
    expect(await ui.findByRole("alert")).toHaveTextContent(/confirm.*reload/i);
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  it("adds a named webhook and reuses it for multiple notification types", async () => {
    const provider = integrationProvider("discord")!;
    const answer = deferred<ConnectVerdict>();
    const onConnect = vi.fn((_fields: Record<string, string>) => answer.promise);
    renderPanel(provider, onConnect);
    const dialog = screen.getByRole("dialog", { name: "Notification webhooks" });
    const ui = within(dialog);
    expect(dialog.querySelector('[data-connect-cost="side-effect"]')).toHaveTextContent("test message");
    fireEvent.change(ui.getByLabelText(/Channel name/), { target: { value: "General" } });
    fireEvent.change(ui.getByLabelText(/Webhook URL/), { target: { value: `https://example.com/api/webhooks/1/${SECRET}` } });
    fireEvent.click(ui.getByRole("button", { name: "Add webhook" }));
    fireEvent.change(ui.getAllByLabelText(/Channel name/)[1]!, { target: { value: "Operations" } });
    fireEvent.change(ui.getAllByLabelText(/Webhook URL/)[1]!, { target: { value: "https://hooks.slack.com/services/fixture" } });
    const select = ui.getByRole("combobox", { name: /Backup failures/ });
    const id = (within(select).getByText("Operations") as HTMLOptionElement).value;
    fireEvent.change(select, { target: { value: id } });
    fireEvent.change(ui.getByRole("combobox", { name: /Data source failures/ }), { target: { value: id } });
    fireEvent.click(ui.getByRole("button", { name: "Test and save" }));
    const config = JSON.parse(onConnect.mock.calls[0]![0].NOTIFICATION_WEBHOOKS!);
    expect(config.routes).toEqual({ default: "default", backup: id, sources: id });
    expect(config.destinations[1]).toMatchObject({ label: "Operations", format: "slack" });
    await act(async () => answer.resolve({ verdict: "accepted", checkedAt: AT, facts: {} }));
    expect(dialog.querySelector('[data-connect-state="accepted"]')).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Done" })).toBeTruthy();
    expect(dialog.textContent).not.toContain(SECRET);
  });

  it("connects calendar feeds one row each, sending the named map and counting the feeds read", async () => {
    const CALENDAR = integrationProvider("calendar")!;
    const answer = deferred<ConnectVerdict>();
    const onConnect = vi.fn(() => answer.promise);
    renderPanel(CALENDAR, onConnect);
    const dialog = screen.getByRole("dialog", { name: "Google Calendar" });
    const connect = within(dialog).getByRole("button", { name: "Connect" });
    expect(connect).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("URL, feed 1"), { target: { value: `https://calendar.example/${SECRET}/basic.ics` } });
    expect(connect).toBeEnabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add feed" }));
    fireEvent.change(within(dialog).getByLabelText("Name, feed 2"), { target: { value: "family" } });
    fireEvent.change(within(dialog).getByLabelText("URL, feed 2"), { target: { value: "https://calendar.example/family.ics" } });
    fireEvent.click(connect);
    expect(onConnect).toHaveBeenCalledWith({
      CALENDAR_FEEDS: JSON.stringify({ "feed-1": `https://calendar.example/${SECRET}/basic.ics`, family: "https://calendar.example/family.ics" }),
    });
    await act(async () => answer.resolve({ verdict: "accepted", checkedAt: AT, facts: { feeds: 2 } }));
    expect(dialog.querySelector('[data-connect-fact="feeds"]')).toHaveTextContent("2");
    expect(dialog.textContent).not.toContain(SECRET);
  });

  it("refuses a feed that is not an address on its field, before anything is sent", () => {
    const onConnect = vi.fn();
    renderPanel(integrationProvider("calendar")!, onConnect);
    fireEvent.change(screen.getByLabelText("URL, feed 1"), { target: { value: "not a feed" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(onConnect).not.toHaveBeenCalled();
    expect(screen.getByLabelText("URL, feed 1")).toHaveAttribute("aria-invalid", "true");
  });

  it("cannot be pressed where the install cannot store a credential", () => {
    renderPanel(BING, vi.fn(), { canConnect: false });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: SECRET } });
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
  });

  it("closes on Escape, on its close control and on the blurred desk, and holds the desk inert while open", () => {
    const root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);
    const onClose = vi.fn();
    const { unmount } = renderPanel(BING, vi.fn(), { onClose });
    expect(root).toHaveAttribute("inert");
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    unmount();
    expect(root).not.toHaveAttribute("inert");
    root.remove();
  });
});


describe("OpenAI-compatible model selection", () => {
  it("keeps Connect disabled for failures and empty lists, then retries", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, failure: { kind: "network" } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, models: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, models: ["only-model"] }), { status: 200 }));
    try {
      renderPanel(integrationProvider("local-model")!, vi.fn());
      fireEvent.change(screen.getByLabelText(/^API base URL/), { target: { value: "https://model.example.com/v1" } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Load models" })); });
      expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry loading models" })); });
      expect(screen.getByText(/No models found/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Load models" })); });
      expect(screen.getByRole("combobox")).toHaveValue("only-model");
      expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
      fireEvent.change(screen.getByLabelText("API token"), { target: { value: "replacement" } });
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    } finally { fetcher.mockRestore(); }
  });

  it.each(["model-b", " model-b "])("loads server models and connects the exact selected ID: %j", async modelId => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true, models: ["model-a", modelId] }), { status: 200 }));
    const connect = vi.fn(async () => ({ verdict: "accepted", facts: {} }) as ConnectVerdict);
    try {
      renderPanel(integrationProvider("local-model")!, connect);
      fireEvent.change(screen.getByLabelText(/^API base URL/), { target: { value: "https://model.example.com/v1" } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Load models" })); });
      expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
      fireEvent.change(screen.getByRole("combobox", { name: "Model *" }), { target: { value: modelId } });
      const budget = screen.getByLabelText('Generation budget');
      expect(budget).not.toBeRequired();
      expect(budget).toHaveAttribute('placeholder', '8192');
      fireEvent.change(budget, { target: { value: '1023' } });
      expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();
      expect(screen.getByRole('combobox')).toHaveValue(modelId);
      fireEvent.change(budget, { target: { value: '16384' } });
      expect(screen.getByRole('combobox')).toHaveValue(modelId);
      expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Connect" })); });
      expect(await screen.findByText("Connected")).toBeInTheDocument();
      expect(screen.queryByText("Working")).toBeNull();
      expect(connect).toHaveBeenCalledWith({ LOCAL_MODEL_BASE_URL: "https://model.example.com/v1", LOCAL_MODEL_ID: modelId, LOCAL_MODEL_OUTPUT_TOKENS: "16384" });
      expect(fetcher).toHaveBeenCalledWith("/api/integrations/local-model/models", expect.objectContaining({ method: "POST" }));
    } finally { fetcher.mockRestore(); }
  });

  it("clears selection on server changes and ignores a late model list", async () => {
    const late = deferred<Response>();
    const fetcher = vi.spyOn(globalThis, "fetch").mockReturnValueOnce(late.promise)
      .mockResolvedValue(new Response(JSON.stringify({ ok: true, models: ["current-model"] }), { status: 200 }));
    try {
      renderPanel(integrationProvider("local-model")!, vi.fn());
      const url = screen.getByLabelText(/^API base URL/);
      fireEvent.change(url, { target: { value: "https://old.example.com/v1" } });
      fireEvent.click(screen.getByRole("button", { name: "Load models" }));
      fireEvent.change(url, { target: { value: "https://new.example.com/v1" } });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Load models" })); });
      await act(async () => { late.resolve(new Response(JSON.stringify({ ok: true, models: ["stale-model"] }), { status: 200 })); });
      expect(screen.getByRole("combobox")).toHaveValue("current-model");
      expect(screen.queryByRole("option", { name: "stale-model" })).not.toBeInTheDocument();
      fireEvent.change(url, { target: { value: "https://third.example.com/v1" } });
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    } finally { fetcher.mockRestore(); }
  });
});
