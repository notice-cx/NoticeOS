import { cn } from "@/lib/utils";

/** The wordmark uses a narrower N than the standalone app icon. */
export function NoticeMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 308 394"
      className={cn("brand-mark", className)}
      aria-hidden
      focusable="false"
    >
      <path
        fillRule="evenodd"
        fill="currentColor"
        d="M0 0H308V394H0ZM77 0H214V137ZM94 137H214V257H94ZM94 257V394H231Z"
      />
    </svg>
  );
}

/** The Notice mark takes the place of the first letter. */
export function BrandLockup({
  size = "default",
  className,
}: {
  /** `text`: set in a line of words, at their size and on their baseline. */
  size?: "default" | "compact" | "text";
  className?: string;
}) {
  return (
    <span
      className={cn("notice-wordmark", "brand-lockup", `brand-lockup--${size}`, className)}
      role="img"
      aria-label="Notice"
    >
      <NoticeMark className="notice-wordmark-mark" />
      <span className="brand-wordmark">Notice</span>
    </span>
  );
}
