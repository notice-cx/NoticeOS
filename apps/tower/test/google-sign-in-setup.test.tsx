// Google, connected by signing in, in the connect panel: the dropped
// `client_secret.json` is read for a web client's two values and nothing
// else (a desktop or service-account file is refused and nothing is stored);
// a client that does not list this Tower's redirect address says so; hosted,
// the panel is one button and never shows the console steps; and Continue
// with Google stays disabled until a client exists.

import { act, fireEvent, render, screen, within } from "./render";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { integrationProvider, type IntegrationProviderId } from "@noticeos/contract/integrations";
import { GOOGLE_CONSOLE, readGoogleClientFile } from "@shared/google-client-file";
import { googleOAuthCardState, googleOAuthNotice, type GoogleOAuthCardState, type IntegrationProviderStatus } from "@shared/integrations-page";
import { GoogleSignInSetup, type GoogleSignInSetupProps } from "@/components/GoogleSignInSetup";
import { GoogleSignIn } from "@/components/provider-card/GoogleSignIn";

const REDIRECT = "http://127.0.0.1:4747/api/integrations/google/oauth/callback";
const SECRET = "SEKRIT-google-client-secret-do-not-echo";
const CLIENT_ID = "1234567890-abcdef.apps.googleusercontent.com";

const copyText = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock('@/lib/clipboard', () => ({ copyText }));

const clientFile = (body: unknown) => JSON.stringify(body);
const web = (redirects: string[] = [REDIRECT]) => clientFile({ web: { client_id: CLIENT_ID, client_secret: SECRET, redirect_uris: redirects } });

describe("reading the client file Google hands back", () => {
  it("takes a web client's id and secret, and says whether this Tower's address is listed", () => {
    expect(readGoogleClientFile(web(), REDIRECT)).toEqual({ ok: true, clientId: CLIENT_ID, clientSecret: SECRET, redirectListed: true });
    expect(readGoogleClientFile(web(["https://elsewhere.example/callback"]), REDIRECT)).toMatchObject({ ok: true, redirectListed: false });
  });

  it("refuses what cannot sign in through a browser here", () => {
    expect(readGoogleClientFile("not json", REDIRECT)).toEqual({ ok: false, problem: "not-json" });
    expect(readGoogleClientFile(clientFile({ installed: { client_id: CLIENT_ID, client_secret: SECRET } }), REDIRECT)).toEqual({ ok: false, problem: "not-web-client" });
    expect(readGoogleClientFile(clientFile({ type: "service_account", private_key: "x" }), REDIRECT)).toEqual({ ok: false, problem: "not-web-client" });
    expect(readGoogleClientFile(clientFile({ web: { client_id: CLIENT_ID } }), REDIRECT)).toEqual({ ok: false, problem: "incomplete" });
  });

  it("deep-links the console to the three APIs and the client form", () => {
    expect(GOOGLE_CONSOLE.apis).toContain("apiid=analyticsdata.googleapis.com,analyticsadmin.googleapis.com,searchconsole.googleapis.com");
    expect(GOOGLE_CONSOLE.client).toBe("https://console.cloud.google.com/auth/clients/create");
  });
});

function card(state: GoogleOAuthCardState["state"], over: Partial<GoogleOAuthCardState> = {}): GoogleOAuthCardState {
  return { state, redirectUri: REDIRECT, loopbackUrl: null, account: null, scopes: [], connectedAt: null, ...over };
}

function status(id: IntegrationProviderId, source: 'none' | 'store' = 'none'): IntegrationProviderStatus {
  return { provider: integrationProvider(id)!, assets: [], credential: {
    provider: id, source, fields: [], assetsHeld: [], missingFields: [], auth: null, metadata: null,
    keyVersion: null, createdAt: null, updatedAt: null, lastUsedAt: null, lastOkAt: null, lastError: null,
  } };
}

function renderSetup(over: Partial<GoogleSignInSetupProps> = {}) {
  const onSaveClient = vi.fn(async () => {});
  const utils = render(
    <MemoryRouter>
      <GoogleSignInSetup
        card={card("app-missing")}
        selfHosted
        startHref="/api/integrations/google/oauth/start"
        publish={{ url: "https://console.cloud.google.com/auth/audience", label: "Publish" }}
        onSaveClient={onSaveClient}
        {...over}
      />
    </MemoryRouter>,
  );
  return { ...utils, onSaveClient };
}

const drop = (json: string) => new File([json], "client_secret.json", { type: "application/json" });

describe("the sign-in in the panel", () => {
  it('hosted start uses its captured callback without a GET link and respects pending state', () => {
    const onStart = vi.fn();
    const view = renderSetup({ card: card('ready'), selfHosted: false, onStart });
    const start = screen.getByRole('button', { name: 'Continue with Google' });
    expect(start).not.toHaveAttribute('href'); fireEvent.click(start); expect(onStart).toHaveBeenCalledOnce();
    view.unmount();
    renderSetup({ card: card('ready'), selfHosted: false, onStart, starting: true });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    expect(onStart).toHaveBeenCalledOnce();
  });
  it("self-hosted: three steps, the redirect address to copy, and nothing to press until a client exists", () => {
    renderSetup();
    const setup = document.querySelector('[data-google-setup="self-hosted"]') as HTMLElement;
    expect(setup).not.toBeNull();
    expect([...setup.querySelectorAll("[data-google-step]")].map((step) => step.getAttribute("data-google-step"))).toEqual(["1", "2", "3"]);
    expect(within(setup.querySelector('[data-google-step="1"]') as HTMLElement).getByRole("link", { name: /Open/ }).getAttribute("href")).toBe(GOOGLE_CONSOLE.apis);
    expect(setup.querySelector("[data-google-redirect-uri]")?.textContent).toContain(REDIRECT);
    expect(screen.getByRole("button", { name: "Continue with Google" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("link", { name: "Service account instead" }).getAttribute("href")).toBe("/integrations?provider=google&setup=page");
  });

  it("stores a web client's two values and says when its redirect list misses this Tower", async () => {
    const { onSaveClient } = renderSetup();
    await act(async () => {
      fireEvent.change(screen.getByLabelText("client_secret.json"), { target: { files: [drop(web(["https://elsewhere.example/cb"]))] } });
    });
    expect(onSaveClient).toHaveBeenCalledWith({ GOOGLE_OAUTH_CLIENT_ID: CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET: SECRET });
    expect(document.querySelector('[data-google-client-file="stored"]')).not.toBeNull();
    expect(screen.getByText("Redirect address not in the client")).toBeTruthy();
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it("refuses a desktop client's file and stores nothing", async () => {
    const { onSaveClient } = renderSetup();
    await act(async () => {
      fireEvent.change(screen.getByLabelText("client_secret.json"), { target: { files: [drop(clientFile({ installed: { client_id: CLIENT_ID, client_secret: SECRET } }))] } });
    });
    expect(onSaveClient).not.toHaveBeenCalled();
    expect(document.querySelector("[data-google-client-refused]")?.textContent).toBe("Not a web client");
  });

  it("says a failed save failed, so the file can be dropped again", async () => {
    const { onSaveClient } = renderSetup();
    onSaveClient.mockRejectedValueOnce(new Error("store down"));
    await act(async () => {
      fireEvent.change(screen.getByLabelText("client_secret.json"), { target: { files: [drop(web())] } });
    });
    expect(document.querySelector("[data-google-client-refused]")?.textContent).toBe("Not saved · try again");
  });

  it("hosted: the grants and one button, no console step and no Testing warning", () => {
    renderSetup({ card: card("ready"), selfHosted: false, publish: null });
    expect(document.querySelector('[data-google-setup="hosted"]')).not.toBeNull();
    expect(screen.getByRole("list", { name: "Google access" }).textContent).toContain("Search Console · read only");
    expect(document.querySelector("[data-google-step]")).toBeNull();
    expect(document.querySelector("[data-google-testing]")).toBeNull();
    expect(screen.getByRole("link", { name: "Continue with Google" }).getAttribute("href")).toBe("/api/integrations/google/oauth/start");
  });

  it.each(['google', 'adsense'] as const)('%s at a network name shows the addresses Google accepts, never the callback it refuses', async provider => {
    copyText.mockClear();
    const origin = 'http://notice.local:5173';
    for (const source of ['none', 'store'] as const) {
      const app = status(provider === 'google' ? 'google-oauth-app' : 'adsense-oauth-app', source);
      const view = renderSetup({ provider, card: googleOAuthCardState(status(provider), app, origin) });
      expect(view.container).toHaveTextContent('It works only in a browser on that same computer.');
      expect(view.container.innerHTML).not.toContain(`${origin}/api/`);
      expect(screen.getByRole('link', { name: 'Open on 127.0.0.1' })).toHaveAttribute('href', `http://127.0.0.1:5173/integrations?connect=${provider}`);
      expect(screen.queryByLabelText('client_secret.json')).toBeNull();
      expect(screen.queryByText('Continue with Google')).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy the command to forward the port' })));
      view.unmount();
    }
    expect(new Set(copyText.mock.calls.map(([text]) => text))).toEqual(new Set(['ssh -N -L 5173:127.0.0.1:5173 notice.local']));
  });

  it.each(['http://127.0.0.1:5173', 'https://notice.example.com'])('setup at %s keeps its own callback to copy', origin => {
    renderSetup({ card: googleOAuthCardState(status('google'), status('google-oauth-app'), origin) });
    expect(document.querySelector('[data-google-redirect-uri]')).toHaveTextContent(`${origin}/api/integrations/google/oauth/callback`);
    expect(document.querySelector('[data-oauth-redirect-blocked]')).toBeNull();
  });

  it.each(['google', 'adsense'] as const)('the customer %s connection waits for a setup window even on loopback', provider => {
    const connection = status(provider);
    const app = status(provider === 'google' ? 'google-oauth-app' : 'adsense-oauth-app', 'store');
    const origin = new URL(REDIRECT).origin;
    const blocked = renderSetup({ provider, card: googleOAuthCardState(connection, app, origin, false, true) });
    expect(screen.queryByRole('link', { name: 'Open on 127.0.0.1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Continue with Google' })).toBeNull();
    expect(screen.queryByLabelText('client_secret.json')).toBeNull();
    if (provider === 'google') {
      expect(screen.getByRole('link', { name: 'Service account instead' })).toHaveAttribute('href', '/integrations?provider=google&setup=page');
    } else expect(screen.queryByRole('link', { name: 'Service account instead' })).toBeNull();
    expect(googleOAuthNotice('redirect_unusable', 'http://tower.example:4747', provider, true, true)?.action).toBeUndefined();

    blocked.unmount();
    const onStart = vi.fn();
    renderSetup({ provider, card: googleOAuthCardState(connection, app, origin, false), onStart });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    expect(onStart).toHaveBeenCalledOnce();
  });

  it('copies the open and restore commands for an installation or source checkout', async () => {
    copyText.mockClear();
    renderSetup({ card: card('redirect-unusable', { localSignInBlocked: true }) });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy the command to open Google setup' }));
      fireEvent.click(screen.getByRole('button', { name: 'Copy the command to close Google setup' }));
      fireEvent.click(screen.getByText('Commands from a source checkout'));
      fireEvent.click(screen.getByRole('button', { name: 'Copy the checkout command to open Google setup' }));
      fireEvent.click(screen.getByRole('button', { name: 'Copy the checkout command to close Google setup' }));
    });
    expect(copyText.mock.calls.map(([text]) => text)).toEqual([
      './noticeos customer-google-setup open', './noticeos customer-google-setup close',
      'pnpm os:customer-google-setup -- open', 'pnpm os:customer-google-setup -- close',
    ]);
  });

  it('keeps empty account discovery from offering consent before setup', async () => {
    render(<MemoryRouter><GoogleSignIn canConnect failing={false} panel={{
      card: card('connected', { localSignInBlocked: true }), app: status('google-oauth-app', 'store'),
      startHref: '/api/integrations/google/oauth/start', onSaveApp: async () => {},
      onDiscover: async () => ({ ok: true, message: '', checkedAt: '2026-11-01T00:00:00Z', account: null, auth: 'oauth', properties: [] }),
    }} /></MemoryRouter>);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'What can this account see?' })));
    expect(screen.queryByRole('link', { name: 'Sign in as another account' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy the command to open Google setup' })).toBeVisible();
  });
});


it('keeps missing-redirect guidance visible after the parent refreshes an AdSense client, keeps replacement failures retryable and compacts after correction', async () => {
  const adsenseRedirect = REDIRECT.replace('/google/', '/adsense/');
  const saveClient = vi.fn(async () => {});
  function AdSenseSetup() {
    const [state, setState] = useState<GoogleOAuthCardState['state']>('app-missing');
    return <GoogleSignInSetup provider="adsense" card={card(state, { redirectUri: adsenseRedirect })} selfHosted startHref="/api/integrations/adsense/oauth/start"
      publish={null} onSaveClient={async () => { await saveClient(); setState('ready'); }} />;
  }
  render(<MemoryRouter><AdSenseSetup /></MemoryRouter>);
  await act(async () => fireEvent.change(screen.getByLabelText('client_secret.json'), {
    target: { files: [drop(web(['https://other.example/callback']))] },
  }));
  expect(screen.getByText('Redirect address not in the client')).toBeVisible();
  expect(document.querySelector('[data-google-redirect-uri]')).toBeVisible();
  let rejectSave!: (error: Error) => void;
  const pendingSave = new Promise<void>((_resolve, reject) => { rejectSave = reject; });
  saveClient.mockImplementationOnce(() => pendingSave);
  try {
    await act(async () => fireEvent.change(screen.getByLabelText('client_secret.json'), {
      target: { files: [drop(web([adsenseRedirect]))] },
    }));
    expect(screen.getByText('Saving')).toBeVisible();
    expect(screen.getByLabelText('client_secret.json')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeDisabled();
  } finally {
    await act(async () => rejectSave(new Error('store unavailable')));
  }
  expect(document.querySelector('[data-google-client-refused]')).toBeVisible();
  expect(screen.getByLabelText('client_secret.json')).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeDisabled();
  await act(async () => fireEvent.change(screen.getByLabelText('client_secret.json'), {
    target: { files: [drop(web([adsenseRedirect]))] },
  }));
  expect(screen.queryByText('Redirect address not in the client')).toBeNull();
  expect(screen.queryByLabelText('client_secret.json')).toBeNull();
  expect(screen.getByRole('link', { name: 'Continue with Google' })).toHaveAttribute('href', '/api/integrations/adsense/oauth/start');
});
