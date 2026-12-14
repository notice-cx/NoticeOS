import { Check } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/** A native checkbox inside its clickable label. Use the system control
 * in forced color modes so its state follows the user's contrast settings. */
export function Checkbox({ className, ...props }: Omit<ComponentProps<"input">, "type">) {
  return (
    <span className="relative inline-grid size-5 shrink-0 place-items-center">
      <input {...props} type="checkbox" className={cn(
        "peer size-5 cursor-pointer appearance-none rounded-sm border border-muted-foreground bg-background",
        "checked:border-primary checked:bg-primary disabled:cursor-not-allowed disabled:opacity-50",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring forced-colors:appearance-auto",
        className,
      )} />
      <Check aria-hidden strokeWidth={3} className="pointer-events-none absolute size-3.5 text-primary-foreground opacity-0 peer-checked:opacity-100 forced-colors:hidden" />
    </span>
  );
}
