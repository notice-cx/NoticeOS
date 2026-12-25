import { Download } from "lucide-react";
import type { AssetInfo } from "@shared/asset-detail";
import { Button } from "@/components/ui/button";
import { useCanDownloadFigures, useOwnerMutation, useOwnerToast, useTowerApi } from "@/lib/browser-context";
import { refusalMessage } from "@/lib/write-refusal";
import { Panel } from "@/routes/asset-detail/shared";

/** Hand a file to the browser's own download. A customer workspace answers
 * only the page's requests, never a plain link, so the file is fetched first. */
function saveFile({ name, file }: { name: string; file: Blob }) {
  const address = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = address;
  link.download = name;
  link.click();
  // Some browsers read the file only after the click has returned.
  setTimeout(() => URL.revokeObjectURL(address), 30_000);
}

/** The product's figures as one spreadsheet file, for an owner. */
export function DownloadFigures({ asset }: { asset: AssetInfo }) {
  const allowed = useCanDownloadFigures();
  const { downloadFigures } = useTowerApi();
  const toast = useOwnerToast();
  const download = useOwnerMutation({
    mutationFn: () => downloadFigures(asset.id),
    onSuccess: saveFile,
    onError: (error) => toast.error(refusalMessage(error)),
  });
  if (!allowed) return null;
  return (
    <Panel title="Figures">
      <p className="text-sm text-muted-foreground">
        Daily traffic, search and revenue, and monthly revenue and costs, each with its source.
      </p>
      <Button type="button" variant="outline" size="sm" className="mt-3" disabled={download.isPending} onClick={() => download.mutate()}>
        <Download className="size-3.5" aria-hidden />
        {download.isPending ? "Preparing…" : "Download CSV"}
      </Button>
    </Panel>
  );
}
