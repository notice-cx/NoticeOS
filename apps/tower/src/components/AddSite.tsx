import { ASSET_TYPES, DEFAULT_ASSET_TYPE, isAssetType, type AssetType } from "@noticeos/contract/configuration";
import { useDemoReadonly, useWorkspaceReadOnlyReason } from '@/lib/browser-context';
import { useTowerApi } from '@/lib/browser-context';
import { useQueryClient } from "@tanstack/react-query";
import { Check, CircleSlash, Globe2, Loader2, Lock, PanelsTopLeft, Plus, TriangleAlert } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  assetIdFromDomain,
  domainIssue,
  planWrites,
  siteDraft,
  siteNameFromDomain,
  validateDraft,
  type FieldIssue,
  type PlannedWrites,
} from "@shared/asset-wizard";
import { siteDisplayOf } from "@shared/site-display";
import { RESTORE_HASH } from "@shared/asset-detail-views";
import type { AssetStatusValue } from "@shared/changeset";
import { EmptyState } from "@/components/EmptyState";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { Button, type ButtonProps } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { pillChoiceClass, pillChoiceStateClass, pillControlClass } from "@/components/ui/pill";
import { Sheet } from "@/components/ui/sheet";
import { warnConfigExport } from "@/hooks/useConfigSave";
import { useConfigWritable } from "@/hooks/useConfigWritable";
import { DEMO_READ_ONLY } from '@shared/demo-viewer';
import { useSettings } from "@/hooks/useSettings";
import { useSettled, useSiteName } from "@/hooks/useSiteName";
import { useWall } from "@/hooks/useWall";
import { createAssetOperations, type IncompleteSetup } from "@/lib/asset-operations";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

/** Where the name on the screen came from — said as a source, never as a
 * sentence: the site's own name, or the domain's words. */
export type SiteNameSource = "site" | "domain";

export interface AddSitePanelProps {
  assetType?: AssetType;
  onAssetTypeChange?: (assetType: AssetType) => void;
  domain: string;
  onDomainChange: (domain: string) => void;
  /** The site as it will be saved, once the domain can be one: its id, its
   * inferred name and where the name came from. null while it cannot. */
  preview: { id: string; name: string; source: SiteNameSource; mark: string | null } | null;
  prelaunch: boolean;
  onPrelaunchChange: (prelaunch: boolean) => void;
  /** The domain's refusal, beside the field — "Already added" carries the id
   * of the asset to open instead. */
  issue: FieldIssue | null;
  /** The site `issue.existing` names is archived: its link opens it at Restore. */
  existingArchived?: boolean;
  /** Why Add cannot run on this install right now, as the install says it. */
  blocked: string | null;
  /** Add pressed and not answered yet. */
  adding: boolean;
  /** The last Add did not land, in the server's own words. */
  failed: string | null;
  onSubmit: () => void;
  onClose: () => void;
  /** The row landed and its setup did not: the one state that is neither
   * success nor failure, with the way to finish it. */
  incomplete?: { state: IncompleteSetup; retrying: boolean; canRetry: boolean; onRetry: () => void } | null;
  /** `inline` draws the same panel in place, for the component gallery. */
  presentation?: "sheet" | "inline";
}

/**
 * Add a product in one screen. The domain supplies its identity; type defaults
 * to Website. The name is read
 * off it and replaced by the site's own name when it answers, and neither the
 * name nor the favicon ever holds Add up. Add writes through `planWrites`
 * (`lib/asset-operations.ts`) and lands on the new asset's Data sources.
 * Refusals sit beside the field: a duplicate at once, a malformed domain only
 * after Add is pressed, so a field being typed into does not turn red.
 */
export function AddSitePanel({
  assetType = DEFAULT_ASSET_TYPE,
  onAssetTypeChange,
  domain,
  onDomainChange,
  preview,
  prelaunch,
  onPrelaunchChange,
  issue,
  existingArchived = false,
  blocked,
  adding,
  failed,
  onSubmit,
  onClose,
  incomplete = null,
  presentation = "sheet",
}: AddSitePanelProps) {
  const titleId = useId();
  const fieldId = useId();
  const typeId = useId();
  const typeLabel: Record<AssetType, string> = { website: "Website", "web-app": "Web app", "mobile-app": "Mobile app" };
  const header = (
    <div className="flex min-w-0 items-center gap-4">
      <span aria-hidden className="relative hidden size-11 shrink-0 place-items-center rounded-control bg-accent-soft text-accent-text @[16rem]/add:grid">
        <PanelsTopLeft className="size-6" />
        <span className="absolute -end-1 -bottom-1 grid size-5 place-items-center rounded-tag bg-primary text-primary-foreground ring-2 ring-card">
          <Plus className="size-3.5" strokeWidth={2.5} />
        </span>
      </span>
      <h2 id={titleId} className="m-0 text-base leading-tight font-semibold tracking-tight wrap-anywhere @[16rem]/add:text-xl">Add a product</h2>
    </div>
  );

  const body = incomplete ? (
    <IncompleteBody {...incomplete} />
  ) : (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <div className="text-sm font-medium">
          <label htmlFor={fieldId}>Domain</label><span aria-hidden="true"> *</span>
        </div>
        <div className="relative">
          <Globe2 aria-hidden className="pointer-events-none absolute start-3 top-1/2 hidden size-4 -translate-y-1/2 text-muted-foreground @[16rem]/add:block" />
          <input
            id={fieldId}
            value={domain}
            disabled={adding}
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            required
            placeholder="example.com"
            data-autofocus=""
            aria-invalid={issue ? true : undefined}
            aria-describedby={issue ? `${fieldId}-issue` : `${fieldId}-read`}
            onChange={(event) => onDomainChange(event.target.value)}
            className={cn(fieldClass, "h-12 w-full rounded-control px-3 text-base @[16rem]/add:ps-10", issue ? "ring-error" : null)}
          />
        </div>
        <p id={`${fieldId}-read`} className="text-sm text-muted-foreground">Notice checks the public home page for a name and icon.</p>
        {issue ? (
          <p id={`${fieldId}-issue`} className="m-0 flex flex-wrap items-center gap-x-2 text-xs text-error" data-add-site-issue={issue.existing ? "exists" : "invalid"}>
            <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
            {issue.message}
            {issue.existing ? (
              <Link
                to={`/assets/${encodeURIComponent(issue.existing)}${existingArchived ? `/settings${RESTORE_HASH}` : ""}`}
                className="inline-flex min-w-0 items-center font-medium wrap-anywhere text-foreground underline underline-offset-4 max-sm:min-h-11"
              >
                Open {issue.existing}
              </Link>
            ) : null}
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={typeId} className="text-sm font-medium">Product type</label>
        <select id={typeId} className={cn(fieldClass, "h-11 w-full rounded-control ps-3 text-base")} value={assetType} disabled={adding}
          onChange={(event) => { if (isAssetType(event.target.value)) onAssetTypeChange?.(event.target.value); }}>
          {ASSET_TYPES.map((type) => <option key={type} value={type}>{typeLabel[type]}</option>)}
        </select>
      </div>

      {preview ? (
        <p aria-live="polite" className="m-0 flex min-w-0 items-center gap-2.5 rounded-lg bg-accent-soft p-3">
          <SiteMark id={preview.mark} name={preview.name} />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]" data-add-site-name>
              {preview.name}
            </span>
            <span className="text-xs text-muted-foreground" data-add-site-source={preview.source}>
              {preview.source === "site" ? "From the home page" : "From the domain"}
            </span>
          </span>
        </p>
      ) : null}

      {blocked === DEMO_READ_ONLY ? (
        <p className="m-0 flex items-center gap-2 rounded-control bg-muted px-3 py-2 text-sm text-secondary-foreground" aria-live="polite">
          <Lock className="size-4 shrink-0" aria-hidden />
          {blocked}
        </p>
      ) : blocked || failed ? (
        <p className="m-0 flex items-center gap-2 text-sm text-error" aria-live="polite">
          <TriangleAlert className="size-4 shrink-0" aria-hidden />
          {blocked ?? failed}
        </p>
      ) : null}

      <div className="flex flex-col items-start gap-4">
        <button
          type="button"
          aria-pressed={prelaunch}
          disabled={adding}
          onClick={() => onPrelaunchChange(!prelaunch)}
          className={cn(pillChoiceClass, pillChoiceStateClass(prelaunch), "h-auto min-h-10 max-w-full gap-2 rounded-lg border-border px-3 py-2 text-sm whitespace-normal")}
        >
          <span aria-hidden className={cn("grid size-4 place-items-center rounded-sm border", prelaunch ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground")}>
            {prelaunch && <Check className="size-3.5" />}
          </span>
          Not launched yet
        </button>
        <p className="w-full border-t pt-4 text-sm text-muted-foreground">Next, set a goal and choose which reports to connect.</p>
        <Button type="submit" className="min-h-11 w-full rounded-lg text-sm" disabled={adding || blocked !== null || domain.trim() === "" || issue !== null}>
          {adding ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden /> : null}
          {adding ? "Adding" : "Add product"}
        </Button>
      </div>
    </form>
  );

  if (presentation === "inline") {
    return (
      <section
        aria-labelledby={titleId}
        className="@container/add flex w-full max-w-[440px] flex-col gap-4 rounded-xl border border-border bg-card p-5"
        data-add-site=""
      >
        <header className="flex items-center">{header}</header>
        {body}
      </section>
    );
  }
  return (
    <Sheet placement="center" className="@container/add max-w-[480px] gap-5 rounded-panel md:p-6" labelledBy={titleId} onClose={onClose} header={header} data={{ "data-add-site": "" }}>
      {body}
    </Sheet>
  );
}

/** The site's icon: its favicon once the domain has settled, its initial in
 * the meantime and wherever no favicon answers. Only the initial sits on a tile. */
function SiteMark({ id, name }: { id: string | null; name: string }) {
  return (
    <span aria-hidden className="grid size-7 shrink-0 place-items-center text-xs font-semibold text-foreground">
      {id ? (
        <PropertyFavicon domain={id} displayName={name} className="size-5 text-xs text-foreground" />
      ) : (
        <span className="grid size-5 place-items-center rounded-lg bg-muted">{name.trim().charAt(0).toUpperCase() || "?"}</span>
      )}
    </span>
  );
}

/** Added, setup not saved: what landed, what did not, and the one way on. */
function IncompleteBody({
  state,
  retrying,
  canRetry,
  onRetry,
}: {
  state: IncompleteSetup;
  retrying: boolean;
  canRetry: boolean;
  onRetry: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-4">
      <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
        <li className="flex items-center gap-2" data-status-for={`asset:${state.id}`}>
          <Check className="size-4 shrink-0 text-connected" aria-hidden />
          <span className="min-w-0 font-mono wrap-anywhere">{state.id}</span>
          <span className="text-muted-foreground">added</span>
        </li>
        <li className="flex items-start gap-2" data-status-for={`asset-setup:${state.id}`}>
          <CircleSlash className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />
          <span className="flex min-w-0 flex-col">
            <span>Setup not saved</span>
            <span className="text-xs text-muted-foreground">{state.reason}</span>
          </span>
        </li>
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={retrying || !canRetry} onClick={onRetry}>
          {retrying ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden /> : null}
          {retrying ? "Saving setup" : "Retry setup"}
        </Button>
        <Button asChild variant="outline" className="h-auto min-h-11 max-w-full py-2 wrap-anywhere whitespace-normal">
          <Link to={`/assets/${encodeURIComponent(state.id)}/sources`}>Open {state.id}</Link>
        </Button>
      </div>
      <details className="text-xs text-muted-foreground">
        <summary className={cn("cursor-pointer py-2 font-medium", pillControlClass)}>Technical details</summary>
        <pre className="my-2 max-h-56 overflow-auto rounded-lg border border-border bg-background p-3 text-xs">{state.changeset}</pre>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            void copyText(state.changeset).then(() => setCopied(true), () => setCopied(false));
          }}
        >
          {copied ? "Copied" : "Copy setup changes"}
        </Button>
      </details>
    </div>
  );
}

/**
 * Add a site, wired: the portfolio's ids for the duplicate check, the source
 * catalog and entities the write composes from, the install's writability, the
 * site's own name, and the create path. Lands on the new asset's Data sources.
 */
export function AddSiteSheet({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const wall = useWall();
  const settings = useSettings();
  const writable = useConfigWritable();
  const api = useTowerApi();
  const [operations] = useState(() => createAssetOperations(api));

  const [domain, setDomain] = useState("");
  const [prelaunch, setPrelaunch] = useState(false);
  const [assetType, setAssetType] = useState<AssetType>(DEFAULT_ASSET_TYPE);
  const [tried, setTried] = useState(false);
  const [rejected, setRejected] = useState<(FieldIssue & { existingStatus?: AssetStatusValue }) | null>(null);
  const [adding, setAdding] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [incomplete, setIncomplete] = useState<IncompleteSetup | null>(null);
  /** The plan the last Add sent. A retry re-sends exactly it — the operation
   * session holds the acknowledged copy, so nothing here can widen it. */
  const [sent, setSent] = useState<PlannedWrites | null>(null);
  /** Add pressed before the source catalog loaded: sent once it has. */
  const [queued, setQueued] = useState(false);
  const addRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (queued && settings.data !== undefined) void addRef.current();
  }, [queued, settings.data]);
  // A catalog that fails to load cancels the kept press: `blocked` says why.
  useEffect(() => {
    if (queued && settings.isError) setQueued(false);
  }, [queued, settings.isError]);

  const id = assetIdFromDomain(domain);
  const existingIds = (wall.data?.assets ?? []).map((asset) => asset.id);
  const archivedIds = new Set((wall.data?.assets ?? []).filter((asset) => asset.status === "retired").map((asset) => asset.id));
  const local = domainIssue(domain, { existingIds });
  const issue = rejected ?? (local && (local.existing || tried) ? local : null);
  const usable = id.length > 0 && local === null;
  const siteName = useSiteName(usable ? id : null);
  const name = siteName ?? siteNameFromDomain(domain);
  const settledId = useSettled(usable ? id : null, 400);
  const blocked = !writable.writable
    ? (writable.reason ?? "This install cannot save setup right now")
    : settings.isError
      ? "Data sources unavailable · try again"
      : null;

  function finish(plan: { id: string; row: { displayName: string } }, result: Parameters<typeof warnConfigExport>[0]) {
    warnConfigExport(result);
    void queryClient.invalidateQueries({ queryKey: ["wall"] });
    void queryClient.invalidateQueries({ queryKey: ["settings"] });
    // The new asset's page is the confirmation, so no toast; landing there
    // unmounts whichever page held this sheet.
    navigate(`/assets/${encodeURIComponent(plan.id)}/sources`);
  }

  async function add() {
    setTried(true);
    setFailed(null);
    if (!usable || blocked !== null) return;
    // Adding before the source catalog loads would write an asset with no
    // sources, so an early press is kept, shown as Adding, and sent on load.
    if (settings.data === undefined) {
      setQueued(true);
      return;
    }
    setQueued(false);
    if (assetType !== DEFAULT_ASSET_TYPE && (wall.data === undefined || wall.data.dashboard?.refused?.sites !== undefined)) {
      setFailed("Asset settings unavailable · try again");
      return;
    }
    const draft = siteDraft({ domain, displayName: name, prelaunch, assetType });
    const first = validateDraft(draft, { existingIds })[0];
    if (first) {
      setRejected(first);
      return;
    }
    const plan = planWrites(draft, settings.data.sources.rows, settings.data.entities?.rows ?? [], new Date(), siteDisplayOf(wall.data));
    setSent(plan);
    setAdding(true);
    const outcome = await operations.create(plan);
    if (outcome.kind === "busy") return;
    setAdding(false);
    if (outcome.kind === "rejected") {
      setRejected({ field: outcome.field, message: outcome.message, existing: outcome.existing, existingStatus: outcome.existingStatus });
    } else if (outcome.kind === "failed") {
      setFailed(outcome.message);
    } else if (outcome.kind === "setup-needed") {
      setIncomplete(outcome.report);
    } else {
      finish(outcome.plan, outcome.result);
    }
  }

  addRef.current = add;

  async function retry() {
    if (sent === null) return;
    setAdding(true);
    // The operation session holds the acknowledged plan: a retry sends only its
    // setup, never a second asset (`lib/asset-operations.ts`).
    const outcome = await operations.create(sent);
    if (outcome.kind === "busy") return;
    setAdding(false);
    if (outcome.kind === "setup-needed") setIncomplete(outcome.report);
    else if (outcome.kind === "created") finish(outcome.plan, outcome.result);
    else if (outcome.kind === "failed") setIncomplete((current) => (current ? { ...current, reason: outcome.message } : current));
  }

  return (
    <AddSitePanel
      assetType={assetType}
      onAssetTypeChange={setAssetType}
      domain={domain}
      onDomainChange={(value) => {
        setDomain(value);
        setRejected(null);
        setFailed(null);
      }}
      preview={usable && name.length > 0 ? { id, name, source: siteName ? "site" : "domain", mark: settledId === id ? id : null } : null}
      prelaunch={prelaunch}
      onPrelaunchChange={setPrelaunch}
      issue={issue}
      existingArchived={rejected?.existingStatus !== undefined
        ? rejected.existingStatus === "retired"
        : issue?.existing !== undefined && archivedIds.has(issue.existing)}
      blocked={blocked}
      adding={adding || queued}
      failed={failed}
      onSubmit={() => void add()}
      onClose={onClose}
      incomplete={incomplete ? { state: incomplete, retrying: adding, canRetry: writable.writable, onRetry: () => void retry() } : null}
    />
  );
}

/**
 * The way in: a button that opens Add a site over the page it is on, so adding
 * a site is never a page of its own. Takes the Button's own props, so each
 * surface draws it in its own weight.
 */
export function AddSiteButton({ children, ...props }: Omit<ButtonProps, "onClick" | "type"> & { children?: ReactNode }) {
  const demoReadonly = useDemoReadonly();
  const [open, setOpen] = useState(false);
  const readOnly = demoReadonly;
  if (useWorkspaceReadOnlyReason()) return null;
  return (
    <>
      <Button type="button" {...props} disabled={readOnly || props.disabled} title={readOnly ? DEMO_READ_ONLY : props.title} onClick={() => { if (!readOnly) setOpen(true); }} data-add-site-open>
        {children ?? "Add a product"}
      </Button>
      {open && !readOnly ? <AddSiteSheet onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/**
 * An empty site list as a door: "No sites yet" and Add a site beside it, for a
 * list whose page has no Add a site of its own. A page whose header already
 * offers one shows the bare "No sites yet".
 */
export function NoSitesYet() {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3" data-no-sites>
      <EmptyState title="No products yet" />
      <AddSiteButton size="sm">
        <Plus aria-hidden /> Add a product
      </AddSiteButton>
    </div>
  );
}
