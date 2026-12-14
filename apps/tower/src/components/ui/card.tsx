import * as React from "react";
import { cn } from "@/lib/utils";

/** The kind identifies the section to the surface audit. It has no visual effect. */
export type CardKind = "money" | "alert" | "win" | "neutral";

export interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** The card's subject. */
  kind?: CardKind;
}

export function Card({ className, kind, ...props }: CardProps) {
  return (
    <div
      data-surface-kind={kind}
      className={cn("min-w-0 text-foreground", className)}
      {...props}
    />
  );
}

export function CardHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-1 pb-3", className)} {...props} />;
}

export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "text-base font-semibold tracking-tight text-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function CardContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("min-w-0", className)} {...props} />;
}

export function CardFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex items-center pt-3", className)} {...props} />;
}
