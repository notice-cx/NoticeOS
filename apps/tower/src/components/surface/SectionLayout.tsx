import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "@/lib/utils";

type LayoutProps = ComponentPropsWithoutRef<"div">;

/** Keep short rows and forms aligned with the start of the page. */
export function ReadingColumn({ className, ...props }: LayoutProps) {
  return <div className={cn("w-full min-w-0 max-w-3xl", className)} {...props} />;
}

/** Two related sections share a row only when the content area has room.
 * Stable slots preserve editors and focus when data for a sibling arrives. */
export function SectionPair({ children: [first, second], className, ...props }: Omit<LayoutProps, "children"> & {
  children: [ReactNode, ReactNode];
}) {
  return (
    <div className={cn("@container/pair w-full min-w-0", className)} {...props}>
      <div className="grid items-start gap-x-10 gap-y-6 @5xl/pair:grid-cols-2 has-[>:empty]:grid-cols-1">
        <ReadingColumn className="empty:hidden">{first}</ReadingColumn>
        <ReadingColumn className="empty:hidden">{second}</ReadingColumn>
      </div>
    </div>
  );
}
