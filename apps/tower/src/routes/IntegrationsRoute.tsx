import { useBrowserContext, useCanEditWorkspace } from '@/lib/browser-context';
import { useOwnerToast } from '@/lib/browser-context';
import { useTowerApi } from '@/lib/browser-context';
import { ArrowLeft, Cable, Check, ChevronRight, Search, TriangleAlert } from "lucide-react";
import "../../public/brand/workspace.css";
import { fieldClass, fieldIconClass } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { useQueryClient } from "@tanstack/react-query";
import type { IntegrationProvider } from "@noticeos/contract";
import { acceptedAs } from "@noticeos/contract/integrations";
import { Children, type ReactNode, useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { GOOGLE_OAUTH_RESULT_PARAM, GOOGLE_OAUTH_START_PATH } from "@noticeos/contract/google-oauth";
import { REPORT_RETURN_PARAMETERS, REPORT_RETURN_WORKSPACE_PARAM, reportReturnFromParams } from '@noticeos/contract/report-return';
import type { IntegrationHealthItem } from "@noticeos/contract/integration-health";
import { connectsInPanel, providerName } from "@shared/connect-panel";
import { connectionStatus, type ConnectionStatus } from "@shared/connection-status";
import { IntegrationHealthPanel } from "@/components/IntegrationHealthPanel";
import { ConnectionFacts, IntegrationStateChip } from "@/components/IntegrationStateChip";
import { INTEGRATION_HEALTH_KEY, useIntegrationHealth } from "@/hooks/useIntegrationHealth";
import {
  connectBlockers,
  connectionState,
  credentialExpiry,
  googleOAuthCardState,
  googleOAuthNotice,
  type IntegrationProviderStatus,
} from "@shared/integrations-page";
import { ProviderConnectPanel, providerPanelOpening, type ProviderPanelOpening } from "@/routes/integrations/ProviderConnectPanel";
import { sourceReportPath } from "@/routes/asset-detail/ReportSourceNext";
import { ConnectBlockers } from "@/components/ConnectBlockers";
import { EmptyState } from "@/components/EmptyState";
import { PageHeader } from "@/components/PageHeader";
import { ReadingColumn, SectionPair } from "@/components/surface/SectionLayout";
import { ReadFailed } from "@/components/ReadFailed";
import {
  ProviderCard,
  type ProviderCardAsset,
  type ProviderEnvImport,
  type ProviderOAuthPanel,
} from "@/components/ProviderCard";
import { IntegrationLogo } from "@/components/IntegrationLogo";
import { StateChip, type StatusSubject } from "@/components/StateChip";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { PageAnswer } from "@/components/surface/PageAnswer";
import { Button } from "@/components/ui/button";
import { envImportSummary } from "@shared/env-import";
import { useEnvImportAvailability } from "@/hooks/useEnvImport";
import {
  INTEGRATION_PROVIDERS_KEY,
  useIntegrationProviders,
} from "@/hooks/useIntegrationProviders";
import { useNow } from "@/hooks/useNow";
import { useWall } from "@/hooks/useWall";
import { connectionUrgency } from "@/routes/operating-views";
import { TempoMppIntegration } from '@/routes/integrations/TempoMppIntegration';
import { useGoogleOAuthStart } from '@/hooks/useGoogleOAuthStart';

/**
 * `/integrations`: every provider as one row with one status and one action,
 * grouped by what it is for. A provider that declares a connect kind connects
 * in `ConnectPanel` over this list, through `ProviderConnectPanel`, the same
 * wiring a site's Data sources row opens, and is managed there once
 * connected. The others open their own setup page, which carries the same
 * Replace and Disconnect at its top.
 */
export function IntegrationsRoute() {
  const { runtime: { owner }, googleSetupRequired } = useBrowserContext();
  const offerLoopback = owner.mode === 'standalone';
  const toast = useOwnerToast();
  const { importEnvCredentials, deleteProviderCredential, saveProviderCredential, testProviderCredential, saveProviderExpiry } = useTowerApi();
  const api = useTowerApi();
  const { data, isError, error, isFetching, refetch } = useIntegrationProviders();
  const queryClient = useQueryClient();
  const readOnly = !useCanEditWorkspace();
  const now = useNow();
  const monitoring = useIntegrationHealth();
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "connected" | "attention">("all");
  const attentionOnly = filter === "attention";
  const navigate = useNavigate();
  const returnWorkspaces = params.getAll(REPORT_RETURN_WORKSPACE_PARAM);
  const wrongReturnWorkspace = returnWorkspaces.length !== 0 &&
    (returnWorkspaces.length !== 1 || owner.mode !== 'hosted' || returnWorkspaces[0] !== owner.workspaceId);
  const report = wrongReturnWorkspace ? null : reportReturnFromParams(params);
  const reportPath = report ? sourceReportPath(report) : null;
  const googleStart = useGoogleOAuthStart('google', report ?? undefined);
  const serviceAccountParams = new URLSearchParams(params);
  serviceAccountParams.delete("connect");
  serviceAccountParams.set("provider", "google");
  serviceAccountParams.set("setup", "page");
  const [returnedFromGoogle] = useState(() => !wrongReturnWorkspace && params.get(GOOGLE_OAUTH_RESULT_PARAM) === "connected");
  // The open panel: which provider, whether it opened on the key form, its
  // sites or Replace, and the site it was opened for. A site's Data sources
  // row opens the same panel over that site's page; a link here with ?asset=
  // still lands on it.
  const [connecting, setConnecting] = useState<{ id: string; opened: ProviderPanelOpening; asset: string | null; googleSetup?: boolean } | null>(null);
  // The sites' own names, from the list the sidebar already reads.
  const wall = useWall();
  const siteNames = new Map((wall.data?.assets ?? []).map((asset) => [asset.id, asset.displayName]));

  const refresh = async () => {
    await Promise.all([queryClient.invalidateQueries({ queryKey: INTEGRATION_PROVIDERS_KEY }), queryClient.invalidateQueries({ queryKey: INTEGRATION_HEALTH_KEY })]);
  };

  // Two things have to be true before a credential can be stored — a table to
  // put it in and a key to encrypt it with — and either can be false on its
  // own. Derived once here so the banners, the panel and every card agree.
  const blockers = data ? connectBlockers(data) : [];

  // Can the legacy env credentials be moved from here? Asked once for the
  // page: it is a fact about the deployment.
  const envImport = useEnvImportAvailability(!readOnly);
  const importPanel: ProviderEnvImport = {
    importable: envImport.importable,
    reason: envImport.reason,
    onImport: async () => {
      const result = await importEnvCredentials();
      await refresh();
      const line = envImportSummary(result);
      if (result.imported.length > 0) {
        toast.success(line, { icon: <Check className="size-4" /> });
      } else {
        toast.error(line, { icon: <TriangleAlert className="size-4" />, duration: 12_000 });
      }
    },
  };

  // Coming back from Google: the callback is a full-page navigation, so its
  // outcome arrives as a query parameter, lands as a toast, and is cleared so
  // a refresh does not replay it.
  const oauthResult = wrongReturnWorkspace ? null : params.get(GOOGLE_OAUTH_RESULT_PARAM);
  useEffect(() => {
    if (!wrongReturnWorkspace) return;
    setParams(previous => {
      const next = new URLSearchParams(previous);
      for (const name of [...REPORT_RETURN_PARAMETERS, REPORT_RETURN_WORKSPACE_PARAM, GOOGLE_OAUTH_RESULT_PARAM, 'connect']) next.delete(name);
      return next;
    }, { replace: true });
  }, [wrongReturnWorkspace, setParams]);
  useEffect(() => {
    if (readOnly) return;
    const notice = googleOAuthNotice(oauthResult, window.location.origin, params.get('connect') === 'adsense' ? 'adsense' : 'google', offerLoopback, googleSetupRequired);
    if (notice === null) return;
    if (notice.tone === "ok") {
      // Signed in: the connect panel opens on the account's sites with Signed
      // in in its header; no toast says it twice.
      void refresh();
    } else {
      // What happened, and the one press that fixes it as the toast's button.
      const action = notice.action;
      toast.error(notice.message, {
        // One notice per return from Google: an effect that runs twice (React's
        // development double-run) updates this toast instead of stacking a
        // second copy under it.
        id: `google-oauth-${oauthResult}`,
        icon: <TriangleAlert className="size-4" />,
        duration: 12_000,
        ...(action
          ? {
              action: {
                label: action.label,
                onClick: () => {
                  if (action.external) window.open(action.href, "_blank", "noopener,noreferrer");
                  else window.location.assign(action.href);
                },
              },
            }
          : {}),
      });
    }
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete(GOOGLE_OAUTH_RESULT_PARAM);
        return next;
      },
      { replace: true },
    );
    // Only the arriving value matters; `refresh` and `setParams` are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [oauthResult]);

  // `google-oauth-app` is a prerequisite the Google card asks for in place,
  // never a row of its own (`companionOf`).
  const cards = (data?.providers ?? []).filter((status) => status.provider.companionOf === undefined);
  const googleApp = data?.providers.find((status) => status.provider.id === "google-oauth-app") ?? null;
  const term = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(term);
  const rows = cards.map(status => ({
    status, name: providerName(status.provider),
    shown: connectionStatus(status.provider.id, status.credential, monitoring.status.items),
  }));
  const connected = new Set(rows.filter(row => CONNECTED.has(row.shown.kind)).map(row => row.status));
  const issues = new Set(rows.filter(row => needsYou(row.shown)).map(row => row.status));
  const matchesState = (status: IntegrationProviderStatus) => filter === "all" || (attentionOnly ? issues : connected).has(status);
  const visible = cards.filter(status => matchesState(status) &&
    matches([providerName(status.provider), status.provider.id, groupOf(status), OFFERS[status.provider.id], ...status.provider.lanes].join(" ")));
  const includeTempo = !readOnly && filter === "all" && matches("Tempo MPP Revenue");

  // A link to connect a panel provider, `?connect=<id>` or an older
  // `?provider=<id>` while it is not connected, opens the panel over the list.
  // `?connect=` on a provider that is already connected opens it on its sites,
  // with `?asset=` leading the list.
  const panelTarget = (id: string | null, connectedToo: boolean) => {
    const status = cards.find((card) => card.provider.id === id);
    if (!status || !connectsInPanel(status.provider)) return null;
    const state = connectionState(status.credential);
    return state === "not-connected" || connectedToo ? status : null;
  };
  // `?setup=page` keeps a provider's own page (Google's service-account path).
  const providerParam = params.get("provider");
  const tempoSelected = !readOnly && providerParam === "tempo-mpp";
  const linked = readOnly || wrongReturnWorkspace ? null : panelTarget(params.get("connect"), true) ?? (params.get("setup") === "page" ? null : panelTarget(providerParam, providerParam === "stripe"));
  useEffect(() => {
    if (!linked) return;
    const opened = linked.provider.connect?.kind !== "site-tokens" && connectionState(linked.credential) === "failing"
      ? "form" : providerPanelOpening(linked);
    setConnecting({ id: linked.provider.id, opened, asset: params.get("asset"), googleSetup: ['google', 'adsense'].includes(linked.provider.id) && returnedFromGoogle });
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete("connect");
        next.delete("provider");
        if (!reportPath) next.delete("asset");
        return next;
      },
      { replace: true },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linked?.provider.id]);

  const selected = linked ? undefined : cards.find((status) => status.provider.id === params.get("provider"));
  const panel = cards.find((status) => status.provider.id === connecting?.id) ?? null;
  const open = (status: IntegrationProviderStatus, opened: ProviderPanelOpening) => {
    if (readOnly) return;
    // A provider whose tokens are pasted per site has no key form: its panel
    // is always the sites.
    setConnecting({ id: status.provider.id, opened: status.provider.connect?.kind === "site-tokens" ? "sites" : opened, asset: null });
  };
  // Disconnect, from the panel or a provider's page: the store forgets it, the
  // page reads the new state, and whatever showed the connection closes.
  const disconnect = async (provider: IntegrationProvider) => {
    await deleteProviderCredential(provider.id);
    await refresh();
    toast.success(`Disconnected — ${providerName(provider)}`);
  };
  const catalogParams = new URLSearchParams(params);
  catalogParams.delete("provider");
  const catalogHref = `/integrations${catalogParams.size ? `?${catalogParams}` : ""}`;

  return (
    <div className="workspace-page">
      <PageHeader
        title={
          tempoSelected ? "Tempo MPP" : selected ? (
            <>
              <IntegrationLogo provider={selected.provider.id} size="large" />
              {providerName(selected.provider)}
              <ProviderStatus status={selected} items={monitoring.status.items} />
            </>
          ) : "Integrations"
        }
        breadcrumb={selected || tempoSelected ? [{ label: "All integrations", to: catalogHref, icon: <ArrowLeft aria-hidden className="size-4" /> }] : undefined}
        documentTitle={tempoSelected ? "Tempo MPP" : selected ? providerName(selected.provider) : "Integrations"}
      />
      {reportPath && (!panel || readOnly) ? <Button asChild size="sm" variant="outline" className="self-start"><Link to={reportPath}>Return to report</Link></Button> : null}
      {tempoSelected ? <ReadingColumn><TempoMppIntegration /></ReadingColumn> : isError ? (
        <ReadFailed title="Couldn't load integrations" subject="read:integrations" error={error} retrying={isFetching} onRetry={() => void refetch()} />
      ) : !data ? (
        <div className="grid min-h-[40vh] place-items-center text-muted-foreground">Loading integrations…</div>
      ) : (
        <>
          {/* A state and the one command that clears it. The panel opened over
              this page draws none: this says it. */}
          <ConnectBlockers blockers={blockers} />
          {selected ? (
            <ReadingColumn className="flex flex-col gap-6">
              <IntegrationHealthPanel data={monitoring.data} isError={monitoring.isError} nowMs={now} provider={selected.provider.id} />
              <div data-integration-detail>
                <ProviderCard
                  key={selected.provider.id}
                  guided
                  status={selected}
                  assets={assetRefs(selected, siteNames)}
                  nowMs={now}
                  // Why not is the banner's, said once above.
                  canConnect={!readOnly && blockers.length === 0}
                  readOnly={readOnly}
                  oauth={googlePanel(selected, googleApp, refresh, api, toast, googleStart, offerLoopback, googleSetupRequired)}
                  envImport={importPanel}
                  className="shadow-none"
                  onConnect={async (fields) => {
                    await saveProviderCredential(selected.provider.id, fields);
                    await refresh();
                    // Saved, not connected: nothing has asked the provider yet.
                    toast.success(`Saved — ${selected.provider.label}`);
                  }}
                  onTest={async () => { const result = await testProviderCredential(selected.provider.id); await refresh(); return result; }}
                  // Only where a date could be true.
                  onSetExpiry={
                    selected.provider.expiry.known === "never"
                      ? undefined
                      : async (expiresAt) => {
                          await saveProviderExpiry(selected.provider.id, expiresAt);
                          await refresh();
                          toast.success(
                            expiresAt === null
                              ? `${selected.provider.label} does not expire`
                              : `Expiry recorded — ${selected.provider.label}`,
                          );
                        }
                  }
                  onDisconnect={() => disconnect(selected.provider)}
                  // A provider that connects in the panel is replaced there,
                  // where the new key is tested before it is kept.
                  onReplace={connectsInPanel(selected.provider) ? () => open(selected, "replace") : undefined}
                />
              </div>
            </ReadingColumn>
          ) : cards.length === 0 ? (
            <EmptyState
              title="No integrations are available."
              hint="The provider catalog could not be loaded from this installation."
            />
          ) : (
            <>
            <IntegrationsAnswer answer={integrationsAnswer(rows)} providers={[...(issues.size ? issues : connected.size ? connected : cards)]} />
            <section data-surface-hero aria-label="Providers" className="@container flex flex-col gap-6">
              <ReadingColumn className="flex flex-wrap items-center gap-3">
                <div className="relative min-w-0 flex-[1_1_10rem]">
                  <Search className={fieldIconClass} aria-hidden />
                  <input type="search" aria-label="Find an integration" value={query} onChange={event => setQuery(event.target.value)}
                    placeholder="Find a service" className={cn(fieldClass, "h-11 w-full rounded-lg ps-10 text-sm")} />
                </div>
                {(connected.size > 0 || filter === "connected") && <Button variant={filter === "connected" ? "default" : "outline"}
                  className="min-h-11 px-3 shadow-none" aria-pressed={filter === "connected"} onClick={() => setFilter(filter === "connected" ? "all" : "connected")}>
                  <Check /> Connected
                </Button>}
                {(issues.size > 0 || attentionOnly) && <Button variant={attentionOnly ? "default" : "outline"} className="min-h-11 rounded-lg px-3 shadow-none"
                  aria-label={`Needs attention (${issues.size})`} aria-pressed={attentionOnly} onClick={() => setFilter(attentionOnly ? "all" : "attention")}>
                  <TriangleAlert /> <span className="hidden @md:inline">Needs attention</span><span className="@md:hidden">Issues</span> ({issues.size})
                </Button>}
              </ReadingColumn>
              {!visible.length && !includeTempo && <div role="status" className="flex flex-wrap items-center justify-between gap-3 py-5">
                <p className="text-sm">{attentionOnly && !issues.size ? "No integrations need attention." : "No matching integrations."}</p>
                <Button variant="outline" className="rounded-lg" onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</Button>
              </div>}
              <ProviderGroups>{integrationGroups(visible, monitoring.status.items).map((group) => {
                // Failures lead each provider group.
                const members = visible
                  .filter((status) => groupOf(status) === group)
                  .map((status, order) => ({ status, order, urgency: providerUrgency(status, monitoring.status.items) }))
                  .sort((a, b) => b.urgency - a.urgency || a.order - b.order)
                  .map(({ status }) => status);
                const showTempo = group === "Revenue" && includeTempo;
                if (members.length === 0 && !showTempo) return null;
                const headingId = `integrations-${group.replace(/\W+/g, "-").toLowerCase()}`;
                return (
                  <section key={group} aria-labelledby={headingId} className="flex flex-col gap-2">
                    <SectionLabel id={headingId} title={group} />
                    <ul aria-labelledby={headingId} className="border-t border-border">
                      {members.map((status) => (
                        <IntegrationRow
                          key={status.provider.id}
                          status={status}
                          nowMs={now}
                          items={monitoring.status.items}
                          readOnly={readOnly}
                          href={`?${withProvider(params, status.provider.id)}`}
                          onOpen={(opened) => open(status, opened)}
                        />
                      ))}
                      {showTempo ? <li data-integration-tile="tempo-mpp" className="flex items-center gap-3 border-t border-border/70 py-3 first:border-t-0 focus-within:bg-accent-soft hover:bg-muted/60">
                        <IntegrationLogo provider="tempo-mpp" className="rounded-control!" />
                        <div className="min-w-0 flex-1 wrap-anywhere">
                          <span className="block text-sm font-semibold">Tempo MPP</span>
                          <span className="block text-xs text-muted-foreground">Payments made by AI agents</span>
                        </div>
                        <Button asChild variant="ghost" className="min-h-11 min-w-11 rounded-lg px-3 text-sm" size="sm">
                          <Link aria-label="Manage Tempo MPP" to={`?${withProvider(params, "tempo-mpp")}`}>Manage</Link>
                        </Button>
                      </li> : null}
                    </ul>
                  </section>
                );
              })}</ProviderGroups>
            </section>
            </>
          )}
          {panel && connecting && !readOnly ? (
            <ProviderConnectPanel
              status={panel}
              opened={connecting.opened}
              asset={connecting.asset}
              googleSetup={connecting.googleSetup}
              reportReturn={report ?? undefined}
              googleServiceAccountHref={reportPath ? `/integrations?${serviceAccountParams}` : undefined}
              onOpenGoogleServiceAccount={() => setConnecting(null)}
              canConnect={blockers.length === 0}
              items={monitoring.status.items}
              names={siteNames}
              onClose={() => {
                setConnecting(null);
                if (reportPath) navigate(reportPath, { replace: true });
              }}
              onChanged={refresh}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

function providerUrgency(status: IntegrationProviderStatus, items: IntegrationHealthItem[]): number {
  const shown = connectionStatus(status.provider.id, status.credential, items);
  return connectionUrgency(shown.kind, shown.sitesFailing);
}

export function integrationGroups(cards: readonly IntegrationProviderStatus[], items: IntegrationHealthItem[]): (typeof GROUPS)[number][] {
  const urgency = (group: (typeof GROUPS)[number]) =>
    Math.max(0, ...cards.filter((status) => groupOf(status) === group).map((status) => providerUrgency(status, items)));
  return [...GROUPS].sort((a, b) => urgency(b) - urgency(a));
}

/** A connection the operator has to act on: it fails, is overdue, or fails on a site. */
function needsYou(shown: ConnectionStatus): boolean {
  return shown.kind === "failing" || shown.kind === "overdue" || shown.sitesFailing > 0;
}

const CONNECTED = new Set(["working", "key-accepted", "collecting", "overdue", "failing", "unknown", "not-using"]);

/** The page's one answer: which connections need you, else how many are
 * connected. The sentence counts, and names a provider only when it is the
 * problem. */
export function integrationsAnswer(rows: readonly { name: string; shown: ConnectionStatus }[]): {
  answer: string;
  detail?: string;
  mark: "problem" | "none" | "connected";
} {
  const total = rows.length;
  const problems = rows.filter(({ shown }) => needsYou(shown));
  if (problems.length > 0) {
    return {
      answer: problems.length === 1 ? `${problems[0]!.name} needs attention` : `${problems.length} integrations need attention`,
      detail: problems.length === 1
        ? (problems[0]!.shown.kind === "overdue" ? "The latest report is late." : "The last check failed.")
        : problems.map(({ name }) => name).join(" · "),
      mark: "problem",
    };
  }
  const connected = rows.filter(({ shown }) => CONNECTED.has(shown.kind)).length;
  if (connected === 0) return { answer: "Nothing connected yet", detail: `${total} integrations to choose from`, mark: "none" };
  return { answer: connected === 1 ? "1 integration connected" : `${connected} integrations connected`, mark: "connected" };
}

function IntegrationsAnswer({ answer, providers }: {
  answer: ReturnType<typeof integrationsAnswer>; providers: IntegrationProviderStatus[];
}) {
  const shown = providers.slice(0, 4);
  return <div className="workspace-feature" data-tone={answer.mark === "problem" ? "attention" : undefined}>
    <div className="flex flex-wrap items-center justify-between gap-3 py-3">
      <PageAnswer className="min-w-0 flex-1 basis-56" answer={answer.answer} detail={answer.detail}
        marks={{ "data-integrations-answer": answer.mark }} />
      <div aria-hidden className="workspace-drawing h-20 w-[17rem] max-w-full">
        <svg viewBox="0 0 272 80" className="opacity-65">
          <path d="M28 40h15c21 0 19-18 41-18h126M28 40h15c21 0 19 18 41 18h166" strokeDasharray="3 5" />
        </svg>
        <span className="start-0 top-5 size-10 bg-primary text-primary-foreground"><Cable className="size-5" /></span>
        <div className="absolute end-0 top-0 flex h-full items-center gap-3">
          {shown.map(({ provider }, i) => <div key={provider.id} className={cn("flex rounded-control shadow-sm", i % 2 ? "translate-y-4" : "-translate-y-4")}>
            <IntegrationLogo provider={provider.id} />
          </div>)}
        </div>
      </div>
    </div>
  </div>;
}

/** Keep the priority order down each column, including when a filter removes groups. */
function ProviderGroups({ children }: { children: ReactNode }) {
  const groups = Children.toArray(children);
  if (groups.length === 0) return null;
  if (groups.length === 1) return <ReadingColumn className="@container">{groups}</ReadingColumn>;
  const split = Math.floor(groups.length / 2);
  return (
    <SectionPair>
      <div className="@container flex min-w-0 flex-col gap-6">{groups.slice(0, split)}</div>
      <div className="@container flex min-w-0 flex-col gap-6">{groups.slice(split)}</div>
    </SectionPair>
  );
}

/** The catalog's groups, in the order a founder looks for them. */
const GROUPS = ["Traffic & search", "Revenue", "Banking", "Coordination", "Other"] as const;
const OFFERS: Partial<Record<IntegrationProvider["id"], string>> = {
  google: "Visits and search traffic", "bing-webmaster": "Bing search results", dataforseo: "Keyword rankings",
  clarity: "Clicks and scrolling", posthog: "Product usage", crux: "Page speed",
  mediavine: "Ad revenue", adsense: "Ad revenue", stripe: "Payments and subscriptions",
  calendar: "Upcoming events", discord: "Alerts and daily revenue", mercury: "Bank transactions",
  cloudflare: "Database backups", ntasks: "Tasks and decisions", "local-model": "Portfolio briefings",
};

const GROUP_OF: Record<string, (typeof GROUPS)[number]> = {
  mercury: 'Banking',
  google: "Traffic & search",
  "bing-webmaster": "Traffic & search",
  dataforseo: "Traffic & search",
  posthog: "Traffic & search",
  clarity: "Traffic & search",
  mediavine: "Revenue",
  adsense: "Revenue",
  stripe: "Revenue",
  calendar: "Coordination",
  discord: "Coordination",
};
function groupOf(status: IntegrationProviderStatus): (typeof GROUPS)[number] {
  return GROUP_OF[status.provider.id] ?? "Other";
}

function withProvider(params: URLSearchParams, provider: string): URLSearchParams {
  const next = new URLSearchParams(params);
  next.set("provider", provider);
  return next;
}

/**
 * One provider: logo, name, its one status, and the one thing to do next. The
 * action is the only control: Connect on the key form, Reconnect when the key
 * is failing, Manage on the connection itself. Every other provider opens its
 * own page.
 */
function IntegrationRow({
  status,
  nowMs,
  items,
  readOnly,
  href,
  onOpen,
}: {
  status: IntegrationProviderStatus;
  nowMs: number;
  items: IntegrationHealthItem[];
  readOnly: boolean;
  href: string;
  onOpen: (opened: "form" | "sites") => void;
}) {
  const name = providerName(status.provider);
  const shown = connectionStatus(status.provider.id, status.credential, items);
  const expiry = credentialExpiry(status.credential.metadata, nowMs);
  const inPanel = connectsInPanel(status.provider);
  const credentialState = connectionState(status.credential);
  const failing = credentialState === "failing";
  const assignStripe = status.provider.id === "stripe" && credentialState !== "not-connected" && !failing && Object.keys(status.stripeProducts?.products ?? {}).length === 0;
  const offer = !needsYou(shown) && OFFERS[status.provider.id];
  const verb = shown.kind === "not-connected" ? "Connect" : inPanel && failing ? "Reconnect" : assignStripe ? "Map products" : "Manage";
  const subject: StatusSubject = `integration:${status.provider.id}`;
  return (
    <li
      className="flex items-center gap-3 border-t border-border/70 py-3 first:border-t-0 focus-within:bg-accent-soft hover:bg-muted/60"
      data-subject={subject}
      data-integration-tile={status.provider.id}
      data-integration-status={shown.kind}
    >
      <IntegrationLogo provider={status.provider.id} className="rounded-control!" />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1 @2xl:flex-row @2xl:items-center @2xl:gap-3">
        <div className="min-w-0 wrap-anywhere">
          <span className="block text-sm font-semibold">{name}</span>
          {offer && <span className="block text-xs text-muted-foreground">{offer}</span>}
        </div>
        <span className={cn("flex max-w-full flex-wrap items-center gap-1.5 @2xl:ms-auto @2xl:justify-end", !readOnly && shown.kind === "not-connected" && "sr-only")}>
          {shown.kind !== "not-connected" && (expiry.state === "warn" || expiry.state === "expired") ? (
            <StateChip
              label={expiry.state === "expired" ? "Key expired" : `Expires in ${expiry.daysRemaining}d`}
              tone={expiry.state === "expired" ? "critical" : "caution"}
              subject={subject}
            />
          ) : null}
          <IntegrationStateChip className="border-transparent" state={shown.kind} accepted={acceptedAs(status.provider, status.credential.auth)} subject={subject} />
          <ConnectionFacts status={shown} subject={subject} />
        </span>
      </div>
      {inPanel && !readOnly ? (
        <Button
          type="button"
          size="sm"
          className="min-h-9 rounded-lg px-3 text-sm"
          variant={verb === "Reconnect" ? "default" : "ghost"}
          aria-label={assignStripe ? "Map Stripe products" : `${verb} ${name}`}
          onClick={() => onOpen(verb === "Manage" || assignStripe ? "sites" : "form")}
        >
          {verb}
        </Button>
      ) : (
        <Button asChild size="sm" variant="ghost" className="min-h-11 min-w-11 rounded-lg px-3 text-sm">
          <Link to={href} aria-label={`${readOnly ? 'View' : verb} ${name}`}>
            {readOnly ? <ChevronRight aria-hidden className="size-4" /> : verb}
          </Link>
        </Button>
      )}
    </li>
  );
}

/** A provider's one status beside its name on its own page, with its facts. */
function ProviderStatus({ status, items }: { status: IntegrationProviderStatus; items: IntegrationHealthItem[] }) {
  const shown = connectionStatus(status.provider.id, status.credential, items);
  const subject: StatusSubject = `integration:${status.provider.id}`;
  return (
    <span className="flex flex-wrap items-center gap-1.5 text-sm font-normal tracking-normal">
      <IntegrationStateChip className="border-transparent" state={shown.kind} accepted={acceptedAs(status.provider, status.credential.auth)} subject={subject} />
      <ConnectionFacts status={shown} subject={subject} />
    </span>
  );
}

/** The Google card's sign-in half, or nothing at all for the other providers.
 * The origin comes from `window.location`: the redirect URI Google accepts is
 * a fact about the address this browser has the Tower open at. */
function googlePanel(
  status: IntegrationProviderStatus,
  app: IntegrationProviderStatus | null,
  refresh: () => Promise<void>,
  api: import('@/lib/api').TowerApi,
  toast: typeof import('sonner').toast,
  start: ReturnType<typeof useGoogleOAuthStart>,
  offerLoopback: boolean,
  googleSetupRequired?: boolean,
): ProviderOAuthPanel | undefined {
  const { saveProviderCredential, fetchGoogleProperties } = api;
  if (status.provider.id !== "google" || app === null) return undefined;
  const card = googleOAuthCardState(status, app, window.location.origin, offerLoopback, googleSetupRequired);
  return {
    card,
    app,
    ...(card.localSignInBlocked ? {} : { startHref: GOOGLE_OAUTH_START_PATH, ...start }),
    onSaveApp: async (fields) => {
      await saveProviderCredential(app.provider.id, fields);
      await refresh();
      toast.success("Saved — now sign in with Google");
    },
    onDiscover: () => fetchGoogleProperties(),
  };
}

/**
 * The asset ids this credential serves, as the card's identity rows, named as
 * the sidebar names them (the Wall's site list, already read for it). An
 * asset id IS its domain, which is why it is passed as the domain too.
 */
function assetRefs(status: IntegrationProviderStatus, names: ReadonlyMap<string, string>): ProviderCardAsset[] {
  return status.assets.map((asset) => ({
    id: asset.id,
    displayName: names.get(asset.id) ?? asset.id,
    domain: asset.id,
  }));
}

export default IntegrationsRoute;
