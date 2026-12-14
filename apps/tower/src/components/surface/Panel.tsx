import { type ReactNode, useId } from "react";
import { SectionLabel } from "@/components/surface/SectionLabel";
import { cn } from "@/lib/utils";

/** Marks owned by a panel's caller, for its tests and audits. */
export type PanelDataMarks = {
  [mark: `data-${string}`]: string | number | boolean | undefined;
};

export interface PanelProps extends PanelDataMarks {
  title: string;
  /** A count, age or short caption beside the heading. */
  count?: ReactNode;
  /** A scope chip, control or link at the end of the header. */
  action?: ReactNode;
  /** The section anchor; the accessible name points to its heading alone. */
  id?: string;
  /** Absent when the header's action is the whole panel. */
  children?: ReactNode;
  className?: string;
  /** Settings rows stack; other content retains normal block flow. */
  bodyLayout?: "block" | "stack";
}

/** A non-list section with the same header and spacing on both settings pages. */
export function Panel({
  title,
  count,
  action,
  id,
  children,
  className,
  bodyLayout = "block",
  ...marks
}: PanelProps) {
  const heading = useId();
  return (
    <section
      id={id}
      aria-labelledby={heading}
      className={cn("flex min-w-0 scroll-mt-4 flex-col py-2", className)}
      {...marks}
    >
      <SectionLabel
        id={heading}
        title={title}
        caption={count}
        className={children ? "pb-3" : "items-center"}
      >
        {action}
      </SectionLabel>
      {children ? (
        <div className={cn("min-w-0", bodyLayout === "stack" && "flex flex-col")}>
          {children}
        </div>
      ) : null}
    </section>
  );
}
