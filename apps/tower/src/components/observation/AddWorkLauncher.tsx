import { MessageSquarePlus } from "lucide-react";
import { Suspense, useState } from "react";
import { RouteLoadFailure } from "@/components/RouteLoading";
import { Button } from "@/components/ui/button";
import { lazyPart } from "@/lib/lazy-route";
import { cn } from "@/lib/utils";
import type { AddWorkDialogProps } from "./AddWorkDialog";

/**
 * Add work, as the app frame holds it: the control and the mount. The dialog's
 * code is fetched on first use, and the dialog then stays mounted, so what a
 * person wrote survives closing it and moving to another page.
 */
const dialog = lazyPart<AddWorkDialogProps>(() => import("./AddWorkDialog").then((module) => module.AddWorkDialog), {
  failure: ({ open, onOpenChange }) => (open ? <RouteLoadFailure surface="palette" onDismiss={() => onOpenChange(false)} /> : null),
});

/** The frame's one control: beside the navigation on a desktop, in the app bar
 * on a phone. */
export function AddWorkButton({ onClick, compact, className }: { onClick: () => void; compact?: boolean; className?: string }) {
  return (
    <Button type="button" variant="outline" aria-haspopup="dialog" data-add-work onClick={onClick}
      onPointerEnter={() => void dialog.preload()} onFocus={() => void dialog.preload()} className={cn("shrink-0", className)}>
      <MessageSquarePlus aria-hidden />
      <span data-sidebar-label={compact || undefined}>Add work</span>
    </Button>
  );
}

export function AddWorkLauncher({ open, onOpenChange }: AddWorkDialogProps) {
  const [wanted, setWanted] = useState(open);
  if (open && !wanted) setWanted(true);
  if (!wanted) return null;
  return (
    <Suspense fallback={null}>
      <dialog.Component open={open} onOpenChange={onOpenChange} />
    </Suspense>
  );
}
