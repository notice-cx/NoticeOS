import type { AssetStatus } from '@shared/asset-detail';
import { useConfigSave } from './useConfigSave';
import { lifecycleSaveRequest } from '@/lib/asset-operations';

/** Stage changes, each with an Undo that is a stage change of its own. */
export function useAssetLifecycle(assetId: string) {
  const save = useConfigSave();
  return (from: AssetStatus, to: AssetStatus, label?: string) => save(lifecycleSaveRequest(assetId, from, to, label));
}
