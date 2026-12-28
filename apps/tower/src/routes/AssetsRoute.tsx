import { useBackupPreview, useCustomerServer, useDemoReadonly, useWorkspaceReadOnlyReason } from "@/lib/browser-context";
import { ArrowDownUp, ArrowRight, Plus, Search } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ASSET_STATUS_LABEL, assetStatusLabel } from "@shared/asset-detail";
import { siteDisplayOf, sitesShownOn } from "@shared/site-display";
import { productChoices } from "@shared/weekly-plan";
import { sitePath } from "@shared/first-run";
import { AddSiteButton } from "@/components/AddSite";
import { EmptyState } from "@/components/EmptyState";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { ReadFailed } from "@/components/ReadFailed";
import { LiveSiteArrange } from "@/components/SiteArrange";
import { ASSETS_ROUTE, SITES_ARRANGE_PARAM } from "@/components/nav-items";
import { Button } from "@/components/ui/button";
import { PageSkeleton } from "@/components/Skeleton";
import { FilterControls, FilterFold, FilterToggle } from "@/components/surface/FilterBar";
import { readingAge } from "@/components/surface/FinishLine";
import { PageAnswer } from "@/components/surface/PageAnswer";
import { ReadingColumn, SectionPair } from "@/components/surface/SectionLayout";
import { fieldClass, fieldIconClass } from "@/components/ui/field";
import { useConnections } from "@/hooks/useConnections";
import { useNow } from "@/hooks/useNow";
import { useSiteIssues } from "@/hooks/useSiteIssues";
import { useWall } from "@/hooks/useWall";
import { useWeeklyPlan } from "@/hooks/useWeeklyPlan";
import { formatInt } from "@/lib/format";
import { monthFigure } from "@/lib/home-brief";
import { comparablePortfolio, readRevenue } from "@/lib/revenue-reading";
import { SITE_HEALTH, type SiteHealthKey } from "@/lib/site-health";
import {
  HEALTH_KEYS,
  healthSplit,
  orderSites,
  siteLines,
  visitorsAnswerFigure,
  watchedLines,
  type SiteLine,
  type SitesOrder,
} from "@/lib/sites-index";
import { cn } from "@/lib/utils";
import { tasksOutdated } from "@shared/task-age";
import { tabPath } from "@/routes/asset-detail/AssetTabs";
import { AssetsTable } from "@/routes/assets/AssetsTable";
import { HealthSplit } from "@/routes/assets/HealthSplit";
import { PortfolioDecision } from "@/routes/assets/PortfolioDecision";
import { useRecentWork, withReportedWork } from "@/routes/assets/product-work";
import { PortfolioNext } from "@/routes/assets/PortfolioNext";
import { PortfolioPage } from "@/routes/assets/PortfolioPage";
import { ChannelsModule } from "@/routes/home/ChannelsModule";
import { GapsModule } from "@/routes/home/GapsModule";

type HealthFilter = "all" | SiteHealthKey;

/** The first ordering is the default. */
const ORDERS: { value: SitesOrder; label: string }[] = [
  { value: "seed", label: "Your order" },
  { value: "health", label: "Needs attention" },
  { value: "money", label: "Revenue this month" },
  { value: "users", label: "Latest visitors" },
  { value: "delivery", label: "Blocked work" },
  { value: "name", label: "A–Z" },
];

/** The answer, the health split and the stage counts are facts about every
 * listed site; the comparison under them is what the controls narrow and
 * order. A site whose Home and Sites list switch is off is counted as hidden
 * and listed nowhere here. Every control is shareable URL state. */
export function AssetsRoute() {
  const { data, isError, error, isFetching, refetch } = useWall();
  const now = useNow(undefined, data?.generatedAt);
  const connections = useConnections();
  const plan = useWeeklyPlan();
  // Each site's one health word, from the same open problems Home and the
  // site's own header read.
  const issues = useSiteIssues();
  const [params, setParams] = useSearchParams();

  const product = params.get("product") ?? "";
  const query = product.trim().toLowerCase();
  const status = params.get("status") ?? "all";
  const health = readKey<HealthFilter>(params.get("health"), ["all", ...HEALTH_KEYS]);
  const sort = readKey<SitesOrder>(params.get("sort"), ORDERS.map((option) => option.value));

  const readOnly = useWorkspaceReadOnlyReason();
  const backupPreview = useBackupPreview();
  const demoReadonly = useDemoReadonly();
  const customer = useCustomerServer();
  const arranging = !readOnly && params.get(SITES_ARRANGE_PARAM) === "1";

  function setFilter(name: string, value: string) {
    const next = new URLSearchParams(params);
    if (name === "product" ? !value : value === "all") next.delete(name);
    else next.set(name, value);
    // `replace`: Back should leave Sites, not walk every control touched.
    setParams(next, { replace: true });
  }

  /** Arrange is a view of this page, kept in the address like the order and
   * the stage, so Done returns to the list exactly as it was narrowed. */
  function arrangeHref(open: boolean): string {
    const next = new URLSearchParams(params);
    if (open) next.set(SITES_ARRANGE_PARAM, "1");
    else next.delete(SITES_ARRANGE_PARAM);
    const search = next.toString();
    return search === "" ? ASSETS_ROUTE : `${ASSETS_ROUTE}?${search}`;
  }

  // The page lists the sites whose Home and Sites list switch is on; the
  // money and visitors figures stay the whole portfolio's.
  const all = data?.assets ?? [];
  const listed = sitesShownOn(all, siteDisplayOf(data), "list");
  const work = useRecentWork(!arranging && !backupPreview && listed.length > 0 &&
    (!data?.next || tasksOutdated(data.next.capturedAt, now, customer) || listed.some(card => !card.work)), now);
  const assets = withReportedWork(listed, work);
  const hidden = all.length - assets.length;
  const lines = data ? siteLines(assets, data.portfolio, issues, connections, now) : [];
  const matches = lines.filter(
    ({ card, health: current }) => (status === "all" || card.status === status) && (health === "all" || current.key === health)
      && (!query || card.displayName.toLowerCase().includes(query) || card.id.toLowerCase().includes(query)),
  );
  const visible = orderSites(matches, sort);
  const narrowed = !!query || status !== "all" || health !== "all";

  /** Counts are over every listed site, not over what the other control has
   * already narrowed: "how many sites are live" is a fact about the list. */
  const statusCounts = new Map<string, number>();
  for (const card of assets) statusCounts.set(card.status, (statusCounts.get(card.status) ?? 0) + 1);
  // Current derived stages and explicit lifecycle decisions appear even at zero.
  // An unknown status (from the store or only the URL) is appended rather than
  // dropped, as `assetStatusLabel` does, so the control never shows nothing.
  const statusOptions = [
    ...Object.keys(ASSET_STATUS_LABEL).filter((stage) => stage !== "baselining"),
    ...[...new Set([...statusCounts.keys(), ...(status === "all" ? [] : [status])])]
      .filter((value) => !(value in ASSET_STATUS_LABEL))
      .sort(),
  ];

  const split = healthSplit(lines);
  // A word picked from the URL that no site wears still shows, at zero, so
  // the press that clears it is on the screen.
  const parts = health !== "all" && !split.some((part) => part.key === health)
    ? [...split, { key: health, word: SITE_HEALTH[health].word, count: 0 }]
    : split;
  const answer = sitesAnswer(lines);
  const decision = !readOnly && !backupPreview && !lines.some(line => line.health.key === "off-track")
    ? <PortfolioDecision next={data?.next} lines={visible} work={work} now={now} /> : null;
  const figures = data ? [monthFigure(comparablePortfolio(data.portfolio, connections, now), all, readRevenue(data.portfolio.unreadRevenue, connections, now, data.generatedAt)), visitorsAnswerFigure(all, connections, now)].filter((figure) => figure !== null) : [];
  const hasChannels = assets.some((asset) => asset.channels != null);
  const sourcesAsset = hasChannels ? undefined : assets.find((asset) => asset.status !== "retired");
  const showChannels = hasChannels || sourcesAsset || assets.some((asset) => asset.product?.funnel?.largestDrop);
  const reports = (
    <SectionPair>
      {showChannels ? <ChannelsModule cards={assets} missing={sourcesAsset ? (
        <div className="space-y-2 text-sm text-muted-foreground">
          <p>No channel totals are available for the listed products.</p>
          {backupPreview || demoReadonly ? null : readOnly
            ? <p>An owner or operator can check Google Analytics in the product’s data sources.</p>
            : <Link className="font-medium underline underline-offset-4" to={tabPath(sourcesAsset.id, "sources")}>
              Review data sources for {sourcesAsset.displayName}
            </Link>}
        </div>
      ) : undefined} /> : null}
      <GapsModule cards={assets} readOnly={demoReadonly || readOnly !== null} />
    </SectionPair>
  );

  const narrowing = [
    narrowed ? `Showing ${formatInt(visible.length)} of ${formatInt(assets.length)}` : `${formatInt(assets.length)} shown`,
    ...(status !== "all" ? [`stage: ${assetStatusLabel(status).toLowerCase()}`] : []),
    ...(health !== "all" ? [`health: ${SITE_HEALTH[health].word.toLowerCase()}`] : []),
  ].join(" · ");

  return (
    <PortfolioPage
      tab="assets"
      actions={!demoReadonly &&
        <AddSiteButton>
          <Plus aria-hidden /> Add a product
        </AddSiteButton>
      }
      meta={data && all.length > 0 ? (
        <span className="text-xs text-muted-foreground" data-assets-age>
          {readingAge(data.generatedAt, now)}
        </span>
      ) : undefined}
    >
      {/* The machinery arrives with something to compare: over no sites the
          answer, split and controls would surround an empty state, and over
          one they would sort a single row. So no sites is the header's Add a
          site and one empty state, and one site is its row. */}
      {!data ? (
        isError ? (
          <ReadFailed title="Couldn't load your products" subject="read:sites" error={error} retrying={isFetching} onRetry={() => void refetch()} />
        ) : (
          <PageSkeleton subject="read:sites" shape="list" />
        )
      ) : all.length === 0 ? (
        <section data-surface-hero data-assets-empty className="py-3">
          <EmptyState title="No products yet" />
        </section>
      ) : arranging ? (
        <ReadingColumn role="region" aria-labelledby="assets-arrange-heading" data-surface-hero className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center gap-4">
            <h2 id="assets-arrange-heading" className="m-0 text-base font-semibold text-foreground">Arrange</h2>
            <Button asChild size="sm">
              <Link to={arrangeHref(false)} replace>
                Done
              </Link>
            </Button>
          </div>
          <p className="m-0 text-sm text-muted-foreground">
            This order applies to Home, Portfolio and the TV dashboard.
          </p>
          <LiveSiteArrange />
        </ReadingColumn>
      ) : assets.length === 0 ? (
        <section data-surface-hero className="py-3">
          <EmptyState title="Every product is hidden" hint={<HiddenSites count={hidden} to={readOnly ? null : arrangeHref(true)} />} />
        </section>
      ) : assets.length === 1 ? (
        <div data-surface-hero className="flex flex-col gap-6">
          {decision}
          <AssetsTable lines={lines} />
          {reports}
          {hidden > 0 ? (
            <p className="m-0 text-sm text-muted-foreground" data-assets-summary>
              <HiddenSites count={hidden} to={readOnly ? null : arrangeHref(true)} />
            </p>
          ) : null}
        </div>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-5" data-surface-hero data-sites-answer={answer.key}>
            <div className="flex min-w-0 flex-col gap-4">
              <PageAnswer answer={answer.line} detail={answer.detail} figures={figures}
                className="items-center [&_dl]:gap-x-8 [&_dt]:mb-1 [&_dd]:text-2xl [&_h2]:font-semibold [&_h2]:tracking-[-0.04em] sm:[&_h2]:text-3xl" />
              {parts.length > 1 || health !== "all" ? (
                <HealthSplit parts={parts} value={health} onPick={(value) => setFilter("health", value)} />
              ) : null}
            </div>
            {decision}
          </div>
          {backupPreview ? null : <PortfolioNext wall={data} nowMs={now} plan={productChoices(plan, now)} />}

          <div className="flex flex-col gap-3">
            <FilterFold active={status === "all" ? 0 : 1} label="Order & stage">
              <div className="@container flex flex-wrap items-center gap-2" data-assets-controls>
                <label className="relative min-w-32 flex-1">
                  <Search aria-hidden className={fieldIconClass} />
                  <input type="search" aria-label="Find a product" placeholder="Find a product" value={product}
                    className={cn(fieldClass, "h-9 w-full ps-9")} onChange={event => setFilter("product", event.target.value)} />
                </label>
                <FilterToggle />
                <FilterControls
                  className="flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full"
                  marks={{ "data-assets-filters": "" }}
                >
                  <label className="inline-flex min-w-0 items-center gap-2 text-label text-muted-foreground max-sm:w-full sm:ms-2">
                    Sort by
                    <select aria-label="Sort by" className={cn(fieldClass, "h-9 min-w-0 max-sm:flex-1")} value={sort}
                      onChange={event => setFilter("sort", event.target.value)}>
                      {ORDERS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  </label>
                  <label className="sr-only" htmlFor="assets-status">
                    Stage
                  </label>
                  <select
                    id="assets-status"
                    className={cn(fieldClass, "h-9 min-w-0 max-w-full max-sm:flex-1")}
                    value={status}
                    onChange={(event) => setFilter("status", event.target.value)}
                  >
                    <option value="all">All stages</option>
                    {statusOptions.map((value) => (
                      <option key={value} value={value}>
                        {assetStatusLabel(value)} · {statusCounts.get(value) ?? 0}
                      </option>
                    ))}
                  </select>
                  {readOnly ? null : <Button asChild variant="outline" className="h-9">
                    <Link to={arrangeHref(true)} replace data-assets-arrange-open>
                      <ArrowDownUp aria-hidden /> Arrange
                    </Link>
                  </Button>}
                </FilterControls>
              </div>
            </FilterFold>

            {narrowed || hidden > 0 ? (
              <p className="m-0 flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground [overflow-wrap:anywhere]" data-assets-summary>
                <span role="status">{narrowing}</span>
                {hidden > 0 ? <span aria-hidden>·</span> : null}
                {hidden > 0 ? <HiddenSites count={hidden} to={readOnly ? null : arrangeHref(true)} /> : null}
                {narrowed ? <Link
                  to={{ search: clearedFilters(params) }}
                  replace
                  className="font-medium text-foreground underline-offset-4 outline-none hover:underline max-sm:-my-3 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center focus-visible:underline focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Clear
                </Link> : null}
              </p>
            ) : null}

            {visible.length === 0 ? (
              // Not "No sites yet": a control hides them, and the line above
              // names the controls and holds Clear.
              <section className="py-3">
                <EmptyState title="No products match these filters" />
              </section>
            ) : (
              <AssetsTable lines={visible} />
            )}
          </div>
          {reports}
        </>
      )}
    </PortfolioPage>
  );
}

/** The page's answer: how many sites need the operator, by the one health
 * word, and which ones. A retired site is counted in neither part. */
function sitesAnswer(listed: readonly SiteLine[]): { key: string; line: string; detail: ReactNode } {
  const lines = watchedLines(listed);
  if (lines.length === 0) {
    return { key: "retired", line: `All ${formatInt(listed.length)} retired`, detail: undefined };
  }
  const offTrack = lines.filter((line) => line.health.key === "off-track");
  const atRisk = lines.filter((line) => line.health.key === "at-risk");
  const needs = [...offTrack, ...atRisk];
  if (needs.length > 0) {
    const word = atRisk.length === 0 ? "off track" : offTrack.length === 0 ? "at risk" : "need attention";
    // Each named site is its own way in: the answer's one action.
    return {
      key: "needs-you",
      line: `${formatInt(needs.length)} of ${formatInt(lines.length)} ${word}`,
      detail: (
        <span className="inline-flex max-w-full flex-wrap items-center gap-x-3">
          {needs.slice(0, 3).map(line => (
            <Link key={line.card.id} to={sitePath(line.card)} data-sites-answer-site={line.card.id}
              className="inline-flex min-w-0 items-center gap-1 font-medium text-accent-text underline-offset-4 hover:underline max-sm:min-h-11">
              <PropertyFavicon domain={line.card.id} icons={line.card.icons} displayName={line.card.displayName} className="me-1 size-5 text-xs" />
              <span className="[overflow-wrap:anywhere]">{line.card.displayName}</span>
              <ArrowRight className="size-3.5 shrink-0" aria-hidden />
            </Link>
          ))}
          {needs.length > 3 ? <span className="whitespace-nowrap">· {formatInt(needs.length - 3)} more</span> : null}
        </span>
      ),
    };
  }
  const monitoring = lines.some(line => line.health.key === "monitor-only");
  return { key: "on-track", line: monitoring ? "No problems reported" : `All ${formatInt(lines.length)} on track`, detail: undefined };
}

/** How many sites the list leaves out because their Home and Sites list
 * switch is off, opening Arrange, where they are listed. */
function HiddenSites({ count, to }: { count: number; to: string | null }) {
  if (!to) return <span>{formatInt(count)} hidden</span>;
  return (
    <Link
      to={to}
      replace
      data-assets-hidden={count}
      className="font-medium text-foreground underline-offset-4 outline-none hover:underline max-sm:-my-3 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center focus-visible:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      {formatInt(count)} hidden
    </Link>
  );
}

function readKey<K extends string>(value: string | null, allowed: readonly K[]): K {
  return allowed.includes(value as K) ? (value as K) : (allowed[0] as K);
}

export default AssetsRoute;

/** Clear only the filters this page owns, retaining the explicit order and other URL state. */
function clearedFilters(params: URLSearchParams): string {
  const next = new URLSearchParams(params);
  next.delete("product");
  next.delete("health");
  next.delete("status");
  return next.size > 0 ? `?${next}` : "";
}
