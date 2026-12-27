import { useState } from "react";
import { TASK_PROJECTS_PATH } from "@shared/tasks";
import type { AssetCard } from "@shared/wall";
import { ListPanel, ListRow } from "@/components/surface/ListPanel";
import { FileTaskButton, TaskComposer, useFilingNeedsNtasks, type TaskComposerPrefill } from "@/components/TaskComposer";
import { businessGaps } from "@/lib/business-gaps";
import { formatInt } from "@/lib/format";

/**
 * Missing reports come before opportunities from the newest readings.
 * Each row files a task through the same composer a finding files one with,
 * opened on the gap's site's project with the gap as its title. Until Ntasks
 * is connected no row can, so the list links there once instead. The list
 * holds the open form: losing Ntasks takes away the buttons, and can move the
 * row out of the list, while somebody is still writing in it.
 */
export function GapsModule({ cards, readOnly = false, onFileTask }: {
  cards: readonly AssetCard[];
  readOnly?: boolean;
  onFileTask?: (prefill: TaskComposerPrefill) => void;
}) {
  const connectFirst = useFilingNeedsNtasks() && !readOnly;
  const [filing, setFiling] = useState<TaskComposerPrefill | null>(null);
  const fileTask = onFileTask ?? setFiling;
  const gaps = businessGaps(cards);
  return <>
    {filing ? <TaskComposer open prefill={filing} onClose={() => setFiling(null)} /> : null}
    {gaps.length > 0 ? <div data-home-gaps={gaps.length}>
      <ListPanel title="Worth a look" count={formatInt(gaps.length)} className="py-0"
        action={connectFirst ? { label: "Connect Ntasks to file tasks", to: TASK_PROJECTS_PATH } : undefined}>
        {gaps.map((gap) => (
          <ListRow
            key={gap.key}
            glyph="↗"
            title={gap.title}
            caption={readOnly && !gap.key.startsWith("finding:") ? undefined : gap.detail ?? undefined}
            marks={{ "data-business-gap": gap.key }}
            rowActions={readOnly || connectFirst ? undefined : (
              <FileTaskButton
                label="Make a task"
                subject={gap.title}
                onOpen={() => fileTask({ ...(gap.siteId ? { project: gap.siteId } : {}), title: gap.title })}
              />
            )}
          />
        ))}
      </ListPanel>
    </div> : null}
  </>;
}
