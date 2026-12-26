import { Timer } from "lucide-react";
import type { AnnotationItem, UncheckedDeploy } from "@shared/annotations";
import type { HandoffTask } from "@shared/asset-detail";
import type { AssetIntegrationLane } from "@shared/integrations";
import type { WatchSeed } from "@shared/watch-windows";
import { WATCH_SERIES } from "@noticeos/contract/create-watch-window";
import { ANNOTATION_KIND } from "@/components/annotation-kind";
import { HandoffTaskBadge } from "@/components/HandoffTaskBadge";
import { TaskIdLink } from "@/components/TaskIdLink";
import { ListPanel, ListRow } from "@/components/surface/ListPanel";
import { Button } from "@/components/ui/button";
import { formatCalendarDate } from "@/lib/format";
import { defaultWatchSeries } from "@/routes/asset-detail/WatchComposer";

/**
 * The deploys that shipped a task and opened no outcome check, because the
 * task does not say which number it expects to move. Each opens the
 * registration form on that deploy; without `onWatch` the reader may not
 * register one and the rows only state the fact.
 */
export function DeploysWithoutCheck({
  unchecked,
  changes,
  handoffs,
  lanes,
  onWatch,
}: {
  unchecked: readonly UncheckedDeploy[] | undefined;
  /** Holds every deploy `unchecked` names. */
  changes: readonly AnnotationItem[];
  handoffs: HandoffTask[] | null;
  lanes: AssetIntegrationLane[];
  onWatch: ((seed: WatchSeed) => void) | null;
}) {
  const byId = new Map(changes.map((item) => [item.id, item]));
  const deploys = (unchecked ?? []).flatMap(({ changeId, taskId }) => {
    const change = byId.get(changeId);
    return change ? [{ change, taskId }] : [];
  });
  if (deploys.length === 0) return null;
  const Icon = ANNOTATION_KIND.deploy.icon;
  return (
    <ListPanel title="Deploys with no outcome check">
      {deploys.map(({ change, taskId }) => {
        const handoff = handoffs?.find((entry) => entry.taskId === taskId) ?? null;
        const subject = change.note?.trim().split("\n")[0] || ANNOTATION_KIND.deploy.label;
        return (
          <ListRow
            key={`${change.id}:${taskId}`}
            glyph={<Icon className="size-2.5" />}
            title={subject}
            caption={handoff ? <HandoffTaskBadge handoff={handoff} /> : <TaskIdLink id={taskId} />}
            value={formatCalendarDate(change.at.slice(0, 10))}
            marks={{ "data-unchecked-deploy": String(change.id) }}
            rowActions={onWatch ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Watch the outcome for ${taskId}`}
                onClick={() => onWatch(deploySeed(change.id, subject, taskId, handoff, lanes))}
              >
                <Timer aria-hidden /> Watch the outcome
              </Button>
            ) : undefined}
          />
        );
      })}
    </ListPanel>
  );
}

/** The form for one deploy. A task filed from a page or a query already names
 * what to compare; any other opens on the asset's own first number. */
function deploySeed(
  changeId: number,
  subject: string,
  taskId: string,
  handoff: HandoffTask | null,
  lanes: AssetIntegrationLane[],
): WatchSeed {
  const page = handoff?.kind === "page" ? handoff.key : null;
  const query = handoff?.kind === "query" ? handoff.key : null;
  const clicks = WATCH_SERIES.find((series) => series.integration === "gsc" && series.metric === "clicks")!;
  return { subject, series: page || query ? clicks : defaultWatchSeries(lanes), query, page, taskId, changeId };
}
