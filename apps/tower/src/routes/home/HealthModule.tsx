import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Link } from "react-router-dom";
import { tabPath } from "@/routes/asset-detail/AssetTabs";
import type { AssetCard } from "@shared/wall";
import { InfoTooltip } from "@/components/InfoTooltip";
import { PropertyFavicon } from "@/components/PropertyFavicon";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { rowFacts, techHealth, type TechFact, type TechFactKey, type TechHealth } from "@/lib/tech-health";
import { cn } from "@/lib/utils";
import type { WallIssue } from "@/lib/wall-issues";

/** Each fact's column header, in the order `techHealth` lists the facts. */
export const FACT_LABEL: Readonly<Record<TechFactKey, string>> = {
  reachable: "Up",
  speed: "Speed",
  errors: "Errors",
  search: "Search",
  code: "Code",
};

const FACT_KEYS = Object.keys(FACT_LABEL) as TechFactKey[];

/** A fact's dot. Only a problem is coloured; a fine fact is neutral ink and an
 * unmeasured one an empty dashed ring, never a colour of its own. */
export function FactDot({ fact, site }: { fact: TechFact; site: string }) {
  const label = FACT_LABEL[fact.key];
  return (
    <InfoTooltip
      label={`${site}, ${label}: ${fact.word}`}
      trigger={
        <>
          <span
            aria-hidden
            data-fact-dot={fact.state}
            className={cn(
              "block size-4.5 rounded-full",
              fact.state === "bad"
                ? "bg-error"
                : fact.state === "warn"
                  ? "bg-warn"
                  : fact.state === "ok"
                    ? "bg-muted-foreground/30"
                    : "border-[1.5px] border-dashed border-muted-foreground/60",
            )}
          />
          <span className="sr-only">{fact.word}</span>
        </>
      }
      className="no-underline"
    >
      <span className="font-semibold text-foreground">{label} · {fact.word}</span>
      {fact.note ? <span>{fact.note}</span> : null}
    </InfoTooltip>
  );
}

/** The words beside a row: its problems (a late report first), or that it is
 * fine, or that nothing about it is measured yet. */
export function healthNote(health: TechHealth): string {
  if (health.key === "unknown") return "Nothing measured yet";
  const notes = rowFacts(health).flatMap((fact) => (fact.note ? [fact.note] : []));
  return notes.length > 0 ? notes.join(" · ") : "Fine";
}

// The header and every row share one column template, each dot column at
// least as wide as its header word. Below `@md` (a phone) the site's name takes
// its own line and the five dots share the full width under the header.
const ROW = "grid grid-cols-5 items-center gap-x-2 @md:grid-cols-[minmax(0,1fr)_repeat(5,3rem)] @2xl:grid-cols-[minmax(8rem,14rem)_repeat(5,3rem)_minmax(0,1fr)]";
const NAME_CELL = "col-span-full @md:col-span-1";

/**
 * Each listed site's technical health as one grid: a row per site, five dots
 * (up, speed, errors, search, code) under one header, and the row's problems
 * in words beside it.
 */
export function HealthModule({ cards, issues, nowMs = null }: { cards: readonly AssetCard[]; issues: readonly WallIssue[]; nowMs?: number | null }) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const order = { trouble: 0, watch: 1, fine: 2, unknown: 3 };
  const rows = cards.map(card => ({ card, health: techHealth(card, issues, nowMs) }))
    .sort((a, b) => order[a.health.key] - order[b.health.key]);
  const problems = rows.filter(({ health }) => health.key === "trouble" || health.key === "watch").length;
  const unmeasured = rows.filter(({ health }) => health.key === "unknown").length;
  const summary = [
    problems ? `${problems} need${problems === 1 ? "s" : ""} attention` : null,
    unmeasured ? `${unmeasured} not measured` : null,
  ].filter(Boolean).join(" · ");
  const limit = Math.max(5, problems);

  return (
    <section aria-label="Product health" className="flex flex-col gap-3">
      <SectionLabel title="Product health" caption={summary} className="items-center">
        {rows.length > limit && (
          <Button variant="outline" aria-controls={listId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? "Show fewer" : `Show all ${rows.length}`}
          </Button>
        )}
      </SectionLabel>
      <div className="@container flex flex-col">
        <div aria-hidden className={cn(ROW, "pb-1 text-micro text-muted-foreground")} data-site-health-header="">
          <span className={cn(NAME_CELL, "hidden @md:block")} />
          {FACT_KEYS.map((key) => (
            <span key={key} className="text-center" data-fact-header={key}>{FACT_LABEL[key]}</span>
          ))}
          <span className="hidden @2xl:block" />
        </div>
        <ul id={listId} className="m-0 flex list-none flex-col p-0">
          {(expanded ? rows : rows.slice(0, limit)).map(({ card, health }) => {
            const note = healthNote(health);
            const problem = health.key === "trouble" || health.key === "watch";
            return (
              <li key={card.id} className={cn(ROW, "gap-y-0.5 border-t border-border/60 py-2")} data-site-health-row={card.id} data-tech-health={health.key}>
                <Link to={tabPath(card.id, "health")} className={cn(NAME_CELL, "flex min-w-0 items-center gap-2.5 text-sm max-sm:min-h-11 font-medium text-foreground underline-offset-4 hover:underline")}>
                  <PropertyFavicon className="size-6" domain={card.id} icons={card.icons} displayName={card.displayName} />
                  <span className="min-w-0 break-words">{card.displayName}</span>
                </Link>
                {FACT_KEYS.map((key) => {
                  const fact = health.facts.find((candidate) => candidate.key === key)!;
                  return (
                    <span key={key} className="flex justify-center" data-fact={key}>
                      <FactDot fact={fact} site={card.displayName} />
                    </span>
                  );
                })}
                <span
                  className={cn("col-span-full text-xs text-balance @2xl:col-span-1", problem ? "font-medium text-foreground" : "text-muted-foreground")}
                  data-site-health-note=""
                >
                  {/* A late report has no column: its own mark says it is the problem. */}
                  {health.report ? <span aria-hidden data-report-mark="" className="me-1.5 inline-block size-2 rounded-full bg-warn" /> : null}
                  {note}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
