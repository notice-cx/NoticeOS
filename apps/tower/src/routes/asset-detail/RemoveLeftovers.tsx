import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, FolderKanban, KeyRound, Receipt, Tag } from "lucide-react";
import { Link } from "react-router-dom";
import { holdsSiteKeys } from "@noticeos/contract/integrations";
import { TEMPO_MPP_SOURCE } from "@noticeos/contract/tempo-mpp";
import type { RemovalLeftover } from "@shared/asset-removal";
import { Checkbox } from "@/components/ui/checkbox";
import { INTEGRATIONS_ROUTE, PORTFOLIO_MONEY_ROUTE } from "@/components/nav-items";
import { INTEGRATION_PROVIDERS_KEY, useIntegrationProviders } from "@/hooks/useIntegrationProviders";
import { useCustomerServer, useOwnerToast, useTowerApi } from "@/lib/browser-context";
import { formatPeriodMonthYear, formatUsd } from "@/lib/format";
import { TEMPO_SETUP_KEY } from "@/routes/integrations/tempo-setup-key";

// What Remove leaves as it is, named on its confirmation: the costs and
// revenue mappings that keep booking to the asset and the task project linked
// to it, each with the page where it is ended. Then the asset's saved keys,
// which the operator can delete in the same step.

const TASK_PROJECTS_ROUTE = "/settings/task-projects";

function leftoverRow(leftover: RemovalLeftover): { key: string; icon: typeof Receipt; what: string; to: string; where: string } {
  switch (leftover.kind) {
    case "recurring-cost":
      return {
        key: `cost:${leftover.label}`,
        icon: Receipt,
        what: `Recurring cost ${leftover.label} · ${formatUsd(leftover.amountUsdPerMonth, { cents: true })} a month keeps booking`,
        to: PORTFOLIO_MONEY_ROUTE,
        where: "End it on Money",
      };
    case "domain-order":
      return {
        key: `domain:${leftover.domain}`,
        icon: CalendarClock,
        what: `Domain ${leftover.domain} keeps booking through ${formatPeriodMonthYear(leftover.lastPeriod)}`,
        to: PORTFOLIO_MONEY_ROUTE,
        where: "Change it on Money",
      };
    case "stripe-product":
      return {
        key: `stripe:${leftover.product}`,
        icon: Tag,
        what: `Stripe product ${leftover.product} books its revenue here`,
        to: INTEGRATIONS_ROUTE,
        where: "Change it on Integrations",
      };
    case "tempo-realm":
      return {
        key: `tempo:${leftover.realm}`,
        icon: Tag,
        what: `Tempo realm ${leftover.realm} books its revenue here`,
        to: INTEGRATIONS_ROUTE,
        where: "Change it on Integrations",
      };
    case "task-project":
      return {
        key: `tasks:${leftover.prefix}`,
        icon: FolderKanban,
        what: `Task project ${leftover.prefix} stays linked`,
        to: TASK_PROJECTS_ROUTE,
        where: "Change it in Settings",
      };
  }
}

/** The rows Remove leaves as they are; nothing when there are none. */
export function RemovalLeftoverList({ leftovers }: { leftovers: readonly RemovalLeftover[] }) {
  if (leftovers.length === 0) return null;
  return (
    <>
      <span className="text-sm font-medium">Remove leaves these as they are:</span>
      <ul className="flex flex-col gap-2">
        {leftovers.map((leftover) => {
          const { key, icon: Icon, what, to, where } = leftoverRow(leftover);
          return (
            <li key={key} data-remove-leftover={leftover.kind} className="flex items-center gap-2 text-sm">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-background/70">
                <Icon className="size-3.5 text-muted-foreground" aria-hidden />
              </span>
              <span className="min-w-0">
                {what} · <Link to={to} className="underline underline-offset-2">{where}</Link>
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** One saved key the asset has: a provider's per-asset key, or its nightly
 * report token. */
export interface SavedKey {
  key: string;
  label: string;
  /** The provider it is saved for; absent for the report token. */
  provider?: string;
}

/**
 * The keys saved for `asset`. A provider whose keys are per asset says which
 * assets it holds; PostHog's older per-asset map sits on a shared connection,
 * which lists no assets, so it is offered whenever that map is saved and the
 * delete reports whether it held one for this asset.
 */
export function useSavedKeys(asset: string): SavedKey[] {
  const api = useTowerApi();
  const providers = useIntegrationProviders(false);
  const grant = useQuery({
    queryKey: ["site-report-grant", asset],
    queryFn: ({ signal }) => api.fetchSiteReportGrant(asset, signal),
    retry: false,
  });
  const tempo = useQuery({
    queryKey: [...TEMPO_SETUP_KEY, 1],
    queryFn: ({ signal }) => api.fetchTempoMppSetup(1, signal),
    enabled: useCustomerServer(),
    retry: false,
  });
  const keys: SavedKey[] = [];
  for (const { provider, credential } of providers.data?.providers ?? []) {
    if (!holdsSiteKeys(provider) || credential.source !== "store") continue;
    const held = provider.scope === "shared"
      ? provider.fields.some((field) => field.kind === "asset-map" && credential.fields.includes(field.name))
      : credential.assetsHeld.includes(asset);
    if (held) keys.push({ key: provider.id, label: `${provider.label.replace(/ \(.*\)$/u, "")} key`, provider: provider.id });
  }
  if (tempo.data?.saleTokens?.includes(asset)) keys.push({ key: TEMPO_MPP_SOURCE, label: "Tempo sale record token", provider: TEMPO_MPP_SOURCE });
  if (grant.data?.issued === true && grant.data.mayRevoke) keys.push({ key: "report-token", label: "Nightly report token" });
  return keys;
}

/** Delete each saved key, after the asset is removed. Reports what it could
 * not delete; nothing it deletes comes back with Undo. */
export function useForgetSavedKeys(asset: string) {
  const api = useTowerApi();
  const toast = useOwnerToast();
  const queryClient = useQueryClient();
  return async (keys: readonly SavedKey[]): Promise<void> => {
    const failed: string[] = [];
    for (const key of keys) {
      try {
        if (key.provider === undefined) await api.revokeSiteReportToken(asset);
        else await api.deleteSiteToken(key.provider, asset);
      } catch {
        failed.push(key.label);
      }
    }
    void queryClient.invalidateQueries({ queryKey: INTEGRATION_PROVIDERS_KEY });
    void queryClient.invalidateQueries({ queryKey: ["site-report-grant", asset] });
    void queryClient.invalidateQueries({ queryKey: TEMPO_SETUP_KEY });
    if (failed.length > 0) toast.error(`Not deleted: ${failed.join(", ")} · delete on Integrations`);
    else if (keys.length > 0) toast.success(`Deleted its saved keys: ${keys.map((key) => key.label).join(", ")}`);
  };
}

/** The tick that deletes the asset's saved keys with the removal. Off until
 * the operator ticks it; nothing when there is no saved key. */
export function SavedKeysTick({
  keys,
  checked,
  disabled,
  onChange,
}: {
  keys: readonly SavedKey[];
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  if (keys.length === 0) return null;
  return (
    <label data-remove-keys className="flex items-start gap-2 text-sm">
      <Checkbox checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-1.5">
          <KeyRound className="size-3.5 text-muted-foreground" aria-hidden />
          Also delete its saved keys: {keys.map((key) => key.label).join(", ")}
        </span>
        <span className="text-muted-foreground">Undo does not bring them back.</span>
      </span>
    </label>
  );
}
