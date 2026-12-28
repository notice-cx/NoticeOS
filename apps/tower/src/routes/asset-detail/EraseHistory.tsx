import { Bell, CircleDollarSign, Database, Eraser, FolderOpen, NotebookPen, Target } from "lucide-react";
import { useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AssetInfo } from "@shared/asset-detail";
import { StateChip, type StateTone } from "@/components/StateChip";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { useConfigWritable } from "@/hooks/useConfigWritable";
import { useCustomerServer, useOwnerToast, useTowerApi } from "@/lib/browser-context";
import { formatCalendarDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { refusalMessage } from "@/lib/write-refusal";
import { Panel } from "@/routes/asset-detail/shared";

// Erase history: the end of a removed asset's Settings tab, after Restore. It
// deletes what the asset recorded (noticeos.erase_removed_asset, migration
// 0042) and keeps its row, so Restore still finds it, and this month's paid
// data spend without its name, so the monthly data cap still counts it. Its
// files follow (@noticeos/contract/erased-history), and the panel shows when
// they are gone.

/** What Erase history deletes, one glyph row each, read before the button. */
const ERASE_DELETES: { key: string; icon: typeof Bell; what: string }[] = [
  { key: "reports", icon: Database, what: "Its reports and readings" },
  { key: "files", icon: FolderOpen, what: "Its report files and data panels" },
  { key: "alerts", icon: Bell, what: "Its alerts" },
  { key: "money", icon: CircleDollarSign, what: "Its revenue and cost records" },
  { key: "notes", icon: NotebookPen, what: "Its changes and notes" },
];
/** A standalone Tower keeps the goal and its corrections in the browser, out of an erase's reach. */
const eraseDecisions = (hosted: boolean): typeof ERASE_DELETES[number] =>
  ({ key: "decisions", icon: Target, what: hosted ? "Its goal, corrections and approvals" : "Its release recovery steps" });

const FILES_STATE: Record<NonNullable<AssetInfo["erasedFiles"]>["state"], { tone: StateTone; label: (day: string) => string; next?: string }> = {
  deleting: { tone: "neutral", label: () => "History erased, deleting its files", next: "This takes up to an hour." },
  left: { tone: "caution", label: () => "History erased, some files are left", next: "Notice keeps trying to delete them." },
  deleted: { tone: "affirmative", label: (day) => `History and files deleted ${day}` },
};

/** Rows archived for every product together have no other copy, so they stay whole. */
const ARCHIVE_STAYS = "One archive of older records from all your products stays. It can include this product's.";

/** Where the files of the latest erase stand. The page reads it again every minute. */
function ErasedFiles({ asset }: { asset: AssetInfo }) {
  if (!asset.erasedFiles) return null;
  const { state, at, tables } = asset.erasedFiles, { tone, label, next = tables && ARCHIVE_STAYS } = FILES_STATE[state];
  return (
    <span data-erased-files={state} role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <StateChip tone={tone} label={label(formatCalendarDate(at.slice(0, 10)))} subject={`history:${asset.id}`} />
      {next ? <span className="text-sm text-muted-foreground">{next}</span> : null}
    </span>
  );
}

/** Erase history, for a removed asset only: the confirmation names what goes
 * and needs the product's name typed before the button works. */
export function ErasePanel({ asset }: { asset: AssetInfo }) {
  const { writable } = useConfigWritable();
  const hosted = useCustomerServer();
  const { eraseAssetHistory } = useTowerApi();
  const toast = useOwnerToast();
  const queryClient = useQueryClient();
  const inputId = useId();
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  const [saving, setSaving] = useState(false);
  const name = asset.displayName;
  const named = typed.trim() === name;

  function cancel() {
    setConfirming(false);
    setTyped("");
  }

  function erase() {
    if (!writable || !named) return;
    setSaving(true);
    void eraseAssetHistory(asset.id)
      .then(({ deleted }) => {
        toast.success(`Erased the history of ${name}: ${deleted.toLocaleString()} ${deleted === 1 ? "record" : "records"}`);
        cancel();
      })
      .catch((err: unknown) => toast.error(refusalMessage(err)))
      .finally(() => {
        setSaving(false);
        // Totals, timelines and lists on every page may have counted it.
        void queryClient.invalidateQueries();
      });
  }

  return (
    <Panel title="Erase history">
      {confirming && writable ? (
        <div data-erase-confirm className="flex flex-col gap-3 border-s-2 border-error ps-3">
          <span className="text-sm font-medium">Erasing the history of {name} deletes for good:</span>
          <ul className="flex flex-col gap-2">
            {[...ERASE_DELETES, eraseDecisions(hosted)].map(({ key, icon: Icon, what }) => (
              <li key={key} data-erase-effect={key} className="flex items-center gap-2 text-sm">
                <span className="grid size-6 shrink-0 place-items-center rounded-full bg-background/70">
                  <Icon className="size-3.5 text-muted-foreground" aria-hidden />
                </span>
                <span className="min-w-0">{what}</span>
              </li>
            ))}
          </ul>
          <span data-erase-files className="text-sm text-muted-foreground">
            Its files are deleted within an hour, and backups keep their copies until they expire, 30 days by default.
          </span>
          <span data-erase-keeps className="text-sm text-muted-foreground">
            What it spent on paid data this month still counts toward the monthly data cap, without its name.
          </span>
          <span>
            <StateChip
              tone="critical"
              label="Past portfolio totals drop by its amounts. This cannot be undone."
              subject={`history:${asset.id}`}
              className="whitespace-normal"
            />
          </span>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={inputId} className="text-sm">
              Type {name} to confirm <span aria-hidden="true">*</span>
            </label>
            <input
              id={inputId}
              required
              aria-required="true"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              disabled={saving}
              onChange={(event) => setTyped(event.target.value)}
              className={cn(fieldClass, "w-full max-w-80")}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={saving || !named} onClick={erase}>
              <Eraser className="size-3.5" aria-hidden />
              {saving ? "Erasing…" : "Erase history"}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={cancel}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={!writable} onClick={() => { if (writable) setConfirming(true); }}>
            <Eraser className="size-3.5" aria-hidden />
            Erase history…
          </Button>
          <ErasedFiles asset={asset} />
        </div>
      )}
    </Panel>
  );
}
