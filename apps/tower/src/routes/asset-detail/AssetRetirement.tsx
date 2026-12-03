import { useDemoReadonly } from '@/lib/browser-context';
import { Archive, ArchiveRestore, Bell, Check, Database, Eraser, LayoutGrid, ListX, Search, Trash2 } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { SERP_PANEL_TERM_WEEKLY_USD } from "@noticeos/contract/dataforseo";
import { stageBeforeRetire } from "@shared/asset-detail";
import type { AnnotationTimeline, AssetInfo, AssetStatus } from "@shared/asset-detail";
import { RESTORE_HASH } from "@shared/asset-detail-views";
import type { AssetSettingsChange } from "@shared/asset-removal";
import { StateChip, type StatusSubject } from "@/components/StateChip";
import { Button } from "@/components/ui/button";
import { Panel } from "@/routes/asset-detail/shared";
import { useAssetLifecycle } from "@/hooks/useAssetLifecycle";
import { useAssetRemoval } from "@/hooks/useAssetRemoval";
import { useConfigWritable } from "@/hooks/useConfigWritable";
import { formatUsd } from "@/lib/format";

// --- how an asset leaves the portfolio --------------------------------------
// The end of the Settings tab. Archive stops an asset and keeps its settings,
// so Restore resumes it as it was. Remove archives it and clears its settings,
// which takes it off every list; what it recorded stays in the store, and
// adding its domain again opens it at Restore. No row is ever deleted.

/** What stops when an asset is archived, one glyph row each, so the operator
 * reads the consequences before the button rather than a sentence after it.
 * Nouns, not clauses: the heading says they stop. */
const ARCHIVE_STOPS: { key: string; icon: typeof Bell; what: string }[] = [
  { key: "collection", icon: Database, what: "Data collection" },
  { key: "alerts", icon: Bell, what: "Alerts" },
  { key: "card", icon: LayoutGrid, what: "Its card on Home and the TV dashboard" },
];

/** The archive confirmation's body: what stops, what is kept, and the two
 * buttons. */
function ArchiveConfirm({
  name,
  subject,
  saving,
  onArchive,
  onCancel,
}: {
  name: string;
  /** The site's recorded history, `history:<asset id>`. */
  subject: StatusSubject;
  saving: boolean;
  onArchive: () => void;
  onCancel: () => void;
}) {
  return (
    <>
      <span className="text-sm font-medium">Archiving {name} stops:</span>
      <ul className="flex flex-col gap-2">
        {ARCHIVE_STOPS.map(({ key, icon: Icon, what }) => (
          <li key={key} className="flex items-center gap-2 text-sm">
            <span className="grid size-6 shrink-0 place-items-center rounded-full bg-background/70">
              <Icon className="size-3.5 text-muted-foreground" aria-hidden />
            </span>
            <span className="min-w-0">{what}</span>
          </li>
        ))}
      </ul>
      <span data-archive-keeps>
        <StateChip
          tone="affirmative"
          glyph={<Check className="size-3" aria-hidden />}
          label="Everything it recorded is kept"
          subject={subject}
        />
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onArchive}>
          <Archive className="size-3.5" aria-hidden />
          {saving ? "Archiving…" : "Archive asset"}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </>
  );
}

/** What Remove does, one glyph row each, read before the button. */
function RemoveConfirm({
  name,
  subject,
  trackedTerms,
  saving,
  onRemove,
  onCancel,
}: {
  name: string;
  subject: StatusSubject;
  /** Tracked search terms still being bought; 0 shows no row. */
  trackedTerms: number;
  saving: boolean;
  onRemove: () => void;
  onCancel: () => void;
}) {
  const rows: { key: string; icon: typeof Bell; what: string }[] = [
    { key: "collection", icon: Database, what: "Stops data collection and alerts" },
    ...(trackedTerms > 0
      ? [{
          key: "terms",
          icon: Search,
          what: `Stops ${trackedTerms} tracked search ${trackedTerms === 1 ? "term" : "terms"} · ${formatUsd(
            trackedTerms * SERP_PANEL_TERM_WEEKLY_USD,
            { cents: true },
          )} a week`,
        }]
      : []),
    { key: "settings", icon: Eraser, what: "Clears its settings" },
    { key: "lists", icon: ListX, what: "Takes it off every list" },
  ];
  return (
    <>
      <span className="text-sm font-medium">Removing {name}:</span>
      <ul className="flex flex-col gap-2">
        {rows.map(({ key, icon: Icon, what }) => (
          <li key={key} data-remove-effect={key} className="flex items-center gap-2 text-sm">
            <span className="grid size-6 shrink-0 place-items-center rounded-full bg-background/70">
              <Icon className="size-3.5 text-muted-foreground" aria-hidden />
            </span>
            <span className="min-w-0">{what}</span>
          </li>
        ))}
      </ul>
      <span data-remove-keeps>
        <StateChip
          tone="affirmative"
          glyph={<Check className="size-3" aria-hidden />}
          label="Everything it recorded is kept"
          subject={subject}
        />
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onRemove}>
          <Trash2 className="size-3.5" aria-hidden />
          {saving ? "Removing…" : "Remove asset"}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </>
  );
}

/** Remove, for an asset that is monitored or archived. A stage write and a
 * settings changeset (`useAssetRemoval`); the toast carries the Undo, and the
 * page moves to Portfolio because this asset is no longer on it. */
function RemovePanel({
  asset,
  removal,
  trackedTerms,
}: {
  asset: AssetInfo;
  removal: AssetSettingsChange;
  trackedTerms: number;
}) {
  const { writable } = useConfigWritable();
  const { remove } = useAssetRemoval(asset.id);
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  // An archived asset's terms are no longer bought, so there is no bill to name.
  const bought = asset.status === "retired" ? 0 : trackedTerms;

  function confirm() {
    if (!writable) return;
    setSaving(true);
    void remove({ from: asset.storedStatus ?? asset.status, settings: removal, label: `Remove ${asset.displayName}` })
      .then((removed) => {
        if (removed) navigate("/assets");
      })
      .finally(() => setSaving(false));
  }

  return (
    <Panel title="Remove">
      {confirming && writable ? (
        <div data-remove-confirm className="flex flex-col gap-3 rounded-lg border border-warn/35 bg-warn/10 p-3">
          <RemoveConfirm
            subject={`history:${asset.id}`}
            name={asset.displayName}
            trackedTerms={bought}
            saving={saving}
            onRemove={confirm}
            onCancel={() => setConfirming(false)}
          />
        </div>
      ) : (
        <Button type="button" variant="outline" size="sm" disabled={!writable} onClick={() => { if (writable) setConfirming(true); }}>
          <Trash2 className="size-3.5" aria-hidden />
          Remove asset…
        </Button>
      )}
    </Panel>
  );
}

/** Restore preserves an explicit launch hold; every active stage is derived
 * again from collection history rather than restored from an old assignment.
 * A removed asset has no settings to resume, so its Restore starts them again
 * first (`settingsRestore`). */
export function ArchiveCard({
  asset,
  timeline,
  removal,
  settingsRestore,
  trackedTerms = 0,
}: {
  asset: AssetInfo;
  timeline: AnnotationTimeline;
  /** The asset's settings entries and the way back; absent offers no Remove. */
  removal?: AssetSettingsChange;
  settingsRestore?: AssetSettingsChange;
  trackedTerms?: number;
}) {
  const demoReadonly = useDemoReadonly();
  const { writable: settingsWritable } = useConfigWritable();
  const moveStage = useAssetLifecycle(asset.id);
  const { restore } = useAssetRemoval(asset.id);
  const removed = asset.removed === true && settingsRestore !== undefined;
  // Restoring a removed asset writes settings, which more can refuse.
  const writable = removed ? settingsWritable : !demoReadonly;
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const retired = asset.status === "retired";
  const recorded = stageBeforeRetire(timeline.items);
  const restoreTo: AssetStatus = recorded?.stage === "pre-launch" ? "pre-launch" : "onboarding";

  function move(target: AssetStatus) {
    if (!writable) return;
    const from = asset.storedStatus ?? asset.status;
    setSaving(true);
    const moved = removed && settingsRestore !== undefined
      ? restore({ to: target, settings: settingsRestore, label: "Restore asset" })
      : moveStage(from, target, target === "retired" ? "Archive asset" : "Restore asset");
    void moved
      .then((ok) => {
        if (!ok) return;
        setConfirming(false);
      })
      .finally(() => setSaving(false));
  }

  const removePanel = removal === undefined
    ? null
    : <RemovePanel asset={asset} removal={removal} trackedTerms={trackedTerms} />;

  if (retired) {
    return (
      <>
      <Panel
        id={RESTORE_HASH.slice(1)}
        title="Restore"
        count={removed ? "removed" : "archived"}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving || !writable}
            onClick={() => move(restoreTo)}
          >
            <ArchiveRestore className="size-3.5" aria-hidden />
            {saving ? "Restoring…" : "Restore"}
          </Button>
          {recorded ? (
            <StateChip
              tone="na"
              label={`Archived ${new Date(recorded.at).toISOString().slice(0, 10)}`}
              subject={`lifecycle:${asset.id}`}
            />
          ) : (
            <span data-restore-default>
              <StateChip tone="na" dot="hollow" label="Stage determined from collected data" subject={`lifecycle:${asset.id}`} />
            </span>
          )}
        </div>
      </Panel>
      {removePanel}
      </>
    );
  }

  return (
    <>
    <Panel title="Archive">
      {confirming && writable ? (
        <div
          data-archive-confirm
          className="flex flex-col gap-3 rounded-lg border border-warn/35 bg-warn/10 p-3"
        >
          <ArchiveConfirm subject={`history:${asset.id}`}
            name={asset.displayName}
            saving={saving}
            onArchive={() => move("retired")}
            onCancel={() => setConfirming(false)}
          />
        </div>
      ) : (
        <Button type="button" variant="outline" size="sm" disabled={!writable} onClick={() => { if (writable) setConfirming(true); }}>
          <Archive className="size-3.5" aria-hidden />
          Archive asset…
        </Button>
      )}
    </Panel>
    {removePanel}
    </>
  );
}
