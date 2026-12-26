import { useDemoReadonly } from '@/lib/browser-context';
import { useOwnerToast } from '@/lib/browser-context';
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bookmark } from "lucide-react";
import { Link } from "react-router-dom";

import type {
  AssetDecision,
  ExecutiveInsight,
  ExecutiveInsightKind,
  ExecutiveSnapshot,
  HandoffTask,
  SuppressedInsight,
} from "@shared/asset-detail";
import { EmptyState } from "@/components/EmptyState";
import { AnalysisEvidence } from "@/components/AnalysisEvidence";
import {
  EXECUTIVE_INSIGHT_META,
  ExecutiveInsightRow,
} from "@/components/ExecutiveInsightRow";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { findingFloor, noFindingsOverFloor } from "@/lib/finding-estimate";
import { compareFindings, underFloor } from "@shared/finding-value";
import type { WatchSeed } from "@shared/watch-windows";
import { useOwnerPreferences } from '@/lib/browser-context';

/** The two states a finding can be left in. `null` is not a third state — it is
 * the absence of a decision, and the store holds no row for it. */
export type FindingDecision = "marked" | "dismissed";

/** Persist one finding decision; `null` clears it (Restore). */
export type FindingDecisionWriter = (
  key: string,
  status: FindingDecision | null,
) => Promise<void>;

interface FindingPreferences {
  marked: string[];
  dismissed: string[];
}

/** The stored name of one asset's finding choices (lib/browser-storage). */
function findingPreferenceName(asset: string): string {
  return `property-findings:${asset}`;
}

function readFindingPreferences(preferences: ReturnType<typeof useOwnerPreferences>, asset: string): FindingPreferences {
  if (typeof window === "undefined") return { marked: [], dismissed: [] };
  try {
    const value: unknown = JSON.parse(
      preferences.read(findingPreferenceName(asset)) ?? "{}",
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { marked: [], dismissed: [] };
    }
    const record = value as Partial<FindingPreferences>;
    return {
      marked: Array.isArray(record.marked)
        ? record.marked.filter((key): key is string => typeof key === "string")
        : [],
      dismissed: Array.isArray(record.dismissed)
        ? record.dismissed.filter(
            (key): key is string => typeof key === "string",
          )
        : [],
    };
  } catch {
    return { marked: [], dismissed: [] };
  }
}

function forgetFindingPreferences(preferences: ReturnType<typeof useOwnerPreferences>, asset: string): void {
  try {
    preferences.forget(findingPreferenceName(asset));
  } catch {
    // A blocked local store is not worth surfacing: the decisions are already
    // in the OS by this point, and a stale key is only read when the server
    // has nothing.
  }
}

/** One asset's decisions: what the OS stored, under what this session has
 * written since. A write shows at once and rolls back if it fails. */
function useFindingDecisions(recorded: AssetDecision[], onDecide?: FindingDecisionWriter) {
  const demoReadonly = useDemoReadonly();
  const toast = useOwnerToast();
  // Decisions this session has taken but the next poll has not returned yet.
  // A key present with `null` is an explicit clear, so it must beat the server
  // value rather than fall through to it.
  const [local, setLocal] = useState<Record<string, FindingDecision | null>>({});
  const stored = new Map(
    recorded
      .filter(
        (item) =>
          item.kind === "finding" &&
          (item.status === "marked" || item.status === "dismissed"),
      )
      .map((item) => [item.key, item.status as FindingDecision]),
  );
  const decisionOf = (key: string): FindingDecision | null =>
    key in local ? (local[key] ?? null) : (stored.get(key) ?? null);

  function decide(key: string, next: FindingDecision | null) {
    if (demoReadonly) return;
    const previous = decisionOf(key);
    setLocal((current) => ({ ...current, [key]: next }));
    if (!onDecide) return;
    onDecide(key, next).catch(() => {
      setLocal((current) => ({ ...current, [key]: previous }));
      toast.error("Not saved — this finding is unchanged");
    });
  }

  return {
    decisionOf,
    anyStored: stored.size > 0,
    /** Decisions already written to the OS, shown until its next answer. */
    adopt: (entries: Array<[string, FindingDecision]>) =>
      setLocal((current) => ({ ...Object.fromEntries(entries), ...current })),
    toggleMarked: (key: string) =>
      decide(key, decisionOf(key) === "marked" ? null : "marked"),
    restore: (key: string) => decide(key, null),
    // Reversible, and shown to be: the dismissal answers with Undo.
    dismiss(key: string) {
      if (demoReadonly) return;
      decide(key, "dismissed");
      toast.success("Finding dismissed", {
        action: { label: "Undo", onClick: () => decide(key, null) },
      });
    },
  };
}

/** The task filed from each finding. Filtered to `finding`: a query decision's
 * key is a normalized search query, and a rule id equal to one would otherwise
 * borrow its task. */
function findingTasks(handoffTasks: HandoffTask[] | null): Map<string, HandoffTask> {
  return new Map(
    (handoffTasks ?? [])
      .filter((entry) => entry.kind === "finding")
      .map((entry) => [entry.key, entry]),
  );
}

/** Ranked archive findings plus the operator's reversible decisions about them,
 * stored in the OS. This list never mutates provider evidence. */
export function ExecutiveFindingsList({
  snapshot,
  recordedDecisions = [],
  handoffTasks = null,
  onDecide,
  onWatch,
}: {
  snapshot: ExecutiveSnapshot;
  /** This asset's stored decisions (payload slice). A finding with no row
   * here has not been touched. */
  recordedDecisions?: AssetDecision[];
  /** What the task hub holds for this asset. `null` means it could not be
   * asked, which is why absence is never phrased as "nothing filed". */
  handoffTasks?: HandoffTask[] | null;
  /** Persist a decision. Optimistic: the list reorders at once and rolls back
   * if the write fails. */
  onDecide?: FindingDecisionWriter;
  /** Open the asset page's outcome-check composer, seeded from one finding.
   * Absent, no action renders. */
  onWatch?: (seed: WatchSeed) => void;
}) {
  const demoReadonly = useDemoReadonly();
  const preferences = useOwnerPreferences();
  const { decisionOf, anyStored, adopt, toggleMarked, dismiss, restore } =
    useFindingDecisions(recordedDecisions, onDecide);
  const [showDismissed, setShowDismissed] = useState(false);
  const migrated = useRef(false);
  const filed = findingTasks(handoffTasks);

  // Lifts browser-stored decisions into the OS once, only when the OS holds
  // nothing for this asset, so a synced device never overwrites shared state.
  useEffect(() => {
    if (demoReadonly || migrated.current || !onDecide) return;
    migrated.current = true;
    if (anyStored) return;
    const previous = readFindingPreferences(preferences, snapshot.asset);
    const entries: Array<[string, FindingDecision]> = [
      ...previous.marked.map((key): [string, FindingDecision] => [key, "marked"]),
      ...previous.dismissed.map((key): [string, FindingDecision] => [
        key,
        "dismissed",
      ]),
    ];
    if (entries.length === 0) return;
    void (async () => {
      try {
        for (const [key, status] of entries) {
          await onDecide(key, status);
        }
      } catch {
        // Leave the browser copy in place; the next mount retries.
        return;
      }
      adopt(entries);
      forgetFindingPreferences(preferences, snapshot.asset);
    })();
    // Mount-only: the browser copy is read once, and only when the OS is empty.
  }, []);

  const undismissed = snapshot.items.filter(
    (item) => decisionOf(item.key) !== "dismissed",
  );
  const activeItems = undismissed
    .filter(
      (item) =>
        decisionOf(item.key) === "marked" || !underFloor(item, snapshot.floorUsd),
    )
    .sort(
      (left, right) =>
        Number(decisionOf(right.key) === "marked") -
          Number(decisionOf(left.key) === "marked") ||
        compareFindings(left, right),
    );
  const dismissedItems = snapshot.items.filter(
    (item) => decisionOf(item.key) === "dismissed",
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <AnalysisEvidence snapshot={snapshot} />
          <span>{snapshot.sourceArchiveCount} archived reports</span>
        </div>
        {dismissedItems.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7"
            onClick={() => setShowDismissed((value) => !value)}
            aria-expanded={showDismissed}
          >
            {showDismissed ? "Hide" : "Review"} {dismissedItems.length} dismissed
          </Button>
        ) : null}
      </div>
      {activeItems.length === 0 ? (
        <EmptyState
          title={undismissed.length > 0 && snapshot.floorUsd !== undefined
            ? noFindingsOverFloor(snapshot.floorUsd)
            : "All saved findings are dismissed"}
        />
      ) : (
        <FindingGroups
          items={activeItems}
          marked={(key) => decisionOf(key) === "marked"}
          render={(insight, rank, grouped) => (
            <ExecutiveInsightRow
              key={insight.key}
              insight={insight}
              asset={snapshot.asset}
              rank={rank}
              handoff={filed.get(insight.key)}
              marked={decisionOf(insight.key) === "marked"}
              grouped={grouped}
              initiallyExpanded={rank === 1}
              disclosureGroup={`current-findings-${snapshot.asset}`}
              onToggleMarked={() => toggleMarked(insight.key)}
              onDismiss={() => dismiss(insight.key)}
              onWatch={onWatch}
            />
          )}
        />
      )}
      {showDismissed && dismissedItems.length > 0 ? (
        <div className="border-t border-border py-3">
          <h3 className="text-sm font-semibold text-foreground">
            Dismissed findings
          </h3>
          <div className="mt-2 divide-y divide-border border-y border-border">
            {dismissedItems.map((insight, index) => (
              <ExecutiveInsightRow
                key={insight.key}
                insight={insight}
                asset={snapshot.asset}
                handoff={filed.get(insight.key)}
                dismissed
                initiallyExpanded={index === 0}
                disclosureGroup={`dismissed-findings-${snapshot.asset}`}
                onRestore={() => restore(insight.key)}
              />
            ))}
          </div>
        </div>
      ) : null}
      <SuppressedFindings
        items={snapshot.suppressedItems}
        shown={snapshot.items.length}
      />
      <details className="border-t border-border py-3">
        <summary className="cursor-pointer text-xs font-medium text-muted-foreground max-sm:py-3.5">
          How these findings are produced
        </summary>
        <ul className="mt-2 list-disc space-y-1 pl-4 text-xs leading-relaxed text-muted-foreground">
          {snapshot.methodology.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

/** The findings the workspace's floor leaves out of every other list: one line
 * that counts them and opens them, whole and with the same actions. */
export function HiddenFindings({
  asset,
  items,
  floorUsd,
  recordedDecisions,
  handoffTasks,
  onDecide,
  onWatch,
}: {
  asset: string;
  items: ExecutiveInsight[];
  floorUsd: number;
  recordedDecisions: AssetDecision[];
  handoffTasks: HandoffTask[] | null;
  onDecide: FindingDecisionWriter;
  onWatch: (seed: WatchSeed) => void;
}) {
  const [open, setOpen] = useState(false);
  const { decisionOf, toggleMarked, dismiss } = useFindingDecisions(recordedDecisions, onDecide);
  const hidden = items.filter((item) => decisionOf(item.key) !== "dismissed");
  if (hidden.length === 0) return null;
  const filed = findingTasks(handoffTasks);
  return (
    <FindingsDisclosure
      label={`${hidden.length} ${hidden.length === 1 ? "finding" : "findings"} under ${findingFloor(floorUsd)}`}
      open={open}
      onOpenChange={setOpen}
      data-hidden-findings
    >
      <Link to="/settings#budget" className="underline underline-offset-4 hover:text-foreground">
        Change the smallest finding to show
      </Link>
      <div className="mt-2 divide-y divide-border border-y border-border">
        {hidden.map((insight) => (
          <ExecutiveInsightRow
            key={insight.key}
            insight={insight}
            asset={asset}
            handoff={filed.get(insight.key)}
            marked={decisionOf(insight.key) === "marked"}
            disclosureGroup={`hidden-findings-${asset}`}
            onToggleMarked={() => toggleMarked(insight.key)}
            onDismiss={() => dismiss(insight.key)}
            onWatch={onWatch}
          />
        ))}
      </div>
    </FindingsDisclosure>
  );
}

/** One quiet line that opens a list of findings. The list is mounted only once
 * it is open: a closed `<details>` still holds its subtree, and these are whole
 * findings with their evidence. */
export function FindingsDisclosure({
  label,
  open,
  onOpenChange,
  children,
  ...marks
}: {
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
} & { [mark: `data-${string}`]: boolean }) {
  return (
    <details
      {...marks}
      open={open}
      onToggle={(event) => onOpenChange(event.currentTarget.open)}
      className="group text-xs text-muted-foreground"
    >
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 tabular-nums outline-none hover:text-foreground max-sm:min-h-11 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <span aria-hidden className="group-open:rotate-90 motion-safe:transition-transform">
          ›
        </span>
        {label}
      </summary>
      {open ? <div className="mt-2">{children}</div> : null}
    </details>
  );
}

/** What the producer's cut dropped, from its `suppressedItems`: the
 * OS may decide not to show a finding but never not to mention it. A count and
 * a reveal of titles only, since these are mentions, not a second list. */
function SuppressedFindings({
  items,
  shown,
}: {
  items: SuppressedInsight[];
  shown: number;
}) {
  if (items.length === 0) return null;
  return (
    <details
      data-suppressed-findings
      className="border-t border-border py-3"
    >
      <summary className="cursor-pointer text-xs font-medium text-muted-foreground max-sm:py-3.5">
        <span className="tabular-nums font-semibold text-foreground">
          {items.length}
        </span>{" "}
        more below the top {shown}
      </summary>
      <ul className="mt-2 space-y-1.5">
        {items.map((item) => (
          <li
            key={item.key}
            className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground"
          >
            <span
              className={cn(
                "mt-1.5 size-1.5 shrink-0 rounded-full",
                EXECUTIVE_INSIGHT_META[item.kind].dot,
              )}
              aria-hidden
            />
            <span>{item.title}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * The ranked list in groups: marked first, then every finding with an estimate
 * in one group by what it is worth, then the rest by kind. The headings carry
 * each group's count. The rank runs unbroken across groups.
 */
function FindingGroups({
  items,
  marked,
  render,
}: {
  items: ExecutiveInsight[];
  marked: (key: string) => boolean;
  render: (insight: ExecutiveInsight, rank: number, grouped: boolean) => ReactNode;
}) {
  const groups: Array<{ key: "marked" | "estimated" | ExecutiveInsightKind; items: Array<{ insight: ExecutiveInsight; rank: number }> }> = [];
  items.forEach((insight, index) => {
    const key = marked(insight.key) ? "marked" : insight.traffic ? "estimated" : insight.kind;
    const last = groups.at(-1);
    if (last?.key === key) last.items.push({ insight, rank: index + 1 });
    else groups.push({ key, items: [{ insight, rank: index + 1 }] });
  });
  return (
    <div className="flex flex-col gap-3">
      {groups.map((group) => {
        const label =
          group.key === "marked"
            ? "Marked"
            : group.key === "estimated"
              ? "Largest estimated change first"
              : findingCountLabel(group.key, group.items.length);
        return (
          <section
            key={group.key}
            aria-label={label}
            data-finding-group={group.key}
          >
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
              {group.key === "marked" ? (
                <Bookmark className="size-3 fill-current" aria-hidden />
              ) : group.key === "estimated" ? null : (
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    EXECUTIVE_INSIGHT_META[group.key].dot,
                  )}
                  aria-hidden
                />
              )}
              {label}
              <span className="font-normal tabular-nums">
                {group.items.length}
              </span>
            </h3>
            <div className="mt-1.5 divide-y divide-border border-y border-border">
              {group.items.map(({ insight, rank }) => render(insight, rank, group.key !== "estimated"))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function findingCountLabel(
  kind: ExecutiveInsightKind,
  count: number,
): string {
  if (count === 1) return EXECUTIVE_INSIGHT_META[kind].label;
  if (kind === "warning") return "Warning signs";
  if (kind === "discovery") return "Discoveries";
  return `${EXECUTIVE_INSIGHT_META[kind].label}s`;
}
