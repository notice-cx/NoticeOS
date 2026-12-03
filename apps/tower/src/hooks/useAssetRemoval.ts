import { useOwnerToast, useTowerApi } from '@/lib/browser-context';
import { useQueryClient } from "@tanstack/react-query";
import { LIFECYCLE_ANNOTATION_KIND, lifecycleMoveRef } from '@noticeos/contract/configuration';
import type { AssetStatus } from '@shared/asset-detail';
import type { AssetSettingsChange } from '@shared/asset-removal';
import type { FileOp } from '@shared/changeset';
import {
  refreshAssetLifecycleQueries,
  refreshConfigBackedQueries,
  useConfigSaveDelay,
} from '@/hooks/config-backed-queries';
import { refusalMessage, warnConfigExport } from '@/hooks/useConfigSave';
import { useAnnotationWriter } from './useAnnotationWriter';

/** One asset's stage and its settings, moved together. */
export interface AssetSettingsMove {
  /** The stored stage now. */
  from: AssetStatus;
  to: AssetStatus;
  settings: AssetSettingsChange;
  /** What the toast names. */
  label: string;
}

/**
 * Remove and the Restore of a removed asset: a stage write and one settings
 * changeset. The two cannot share a transaction, so the order decides what a
 * refusal between them leaves. Remove archives first, then clears: a refused
 * changeset leaves an archived asset, never a monitored one with no settings.
 * Restore writes the settings first, then resumes, for the same reason. Undo
 * runs the reverse steps in the reverse order.
 */
export function useAssetRemoval(assetId: string) {
  const toast = useOwnerToast();
  const { saveConfig, patchAssetColumn } = useTowerApi();
  const queryClient = useQueryClient();
  const delayMs = useConfigSaveDelay();
  const record = useAnnotationWriter(assetId);

  async function setStage(from: AssetStatus, to: AssetStatus): Promise<void> {
    if (from === to) return;
    await patchAssetColumn(assetId, "status", to, from);
    refreshAssetLifecycleQueries(queryClient);
    try {
      await record({ kind: LIFECYCLE_ANNOTATION_KIND, ref: lifecycleMoveRef({ from, to }) });
    } catch (err) {
      toast.error(`Not recorded on the timeline — ${refusalMessage(err)}`);
    }
  }

  async function setSettings(ops: FileOp[], slug: string): Promise<void> {
    if (ops.length === 0) return;
    warnConfigExport(await saveConfig(ops, slug), toast);
  }

  /** Runs the steps in order and refreshes whatever landed, refused or not. */
  async function run(steps: (() => Promise<void>)[]): Promise<boolean> {
    try {
      for (const step of steps) await step();
      return true;
    } catch (err) {
      toast.error(refusalMessage(err));
      return false;
    } finally {
      refreshConfigBackedQueries(queryClient, delayMs);
    }
  }

  async function move(
    { from, to, settings, label }: AssetSettingsMove,
    order: "stage-first" | "settings-first",
  ): Promise<boolean> {
    const stage = () => setStage(from, to);
    const stageBack = () => setStage(to, from);
    const write = () => setSettings(settings.ops, settings.slug);
    const writeBack = () => setSettings(settings.undo, settings.slug);
    const forward = order === "stage-first" ? [stage, write] : [write, stage];
    const back = order === "stage-first" ? [writeBack, stageBack] : [stageBack, writeBack];
    if (!(await run(forward))) return false;
    toast.success(`Saved — ${label}`, {
      action: {
        label: "Undo",
        onClick: () => {
          void run(back).then((undone) => {
            if (undone) toast.success(`Reverted — ${label}`);
          });
        },
      },
    });
    return true;
  }

  return {
    /** Archive the asset if it is not archived, then clear its settings. */
    remove: (request: Omit<AssetSettingsMove, "to">) => move({ ...request, to: "retired" }, "stage-first"),
    /** Start a removed asset's settings again, then resume it. */
    restore: (request: Omit<AssetSettingsMove, "from">) => move({ ...request, from: "retired" }, "settings-first"),
  };
}
