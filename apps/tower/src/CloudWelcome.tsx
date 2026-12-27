import { useEffect, type ReactNode } from "react";
import { ArrowRight, LockKeyhole } from "lucide-react";
import { useTheme } from "@/hooks/useTheme";
import { BootSplashDismiss } from "@/lib/boot-splash";
import { cn } from "@/lib/utils";
import wordmark from "./notice-wordmark.svg";
import daylight from "./bay-window.webp";
import evening from "./blue-hour.webp";

/** Only the member host supplies a sign-in form. Both hosts keep the sample
 * workspace behind an explicit link, independent of the visitor's session. */
export function CloudWelcome({ children }: { children?: ReactNode }) {
  const { theme } = useTheme();
  const Brand = children ? "div" : "h1";
  useEffect(() => {
    if (!children) document.title = "Notice Cloud";
  }, [children]);
  return <main className={cn("grid min-h-dvh place-items-center bg-background px-6 py-9 text-foreground sm:p-10", theme === "light" && "light")}>
    <div className="grid w-full max-w-md items-center gap-9 md:max-w-6xl md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] md:gap-12 lg:gap-20">
      <div className="mx-auto flex w-full max-w-[25rem] flex-col gap-8">
        <div className="space-y-5">
          <Brand className="flex flex-wrap items-baseline gap-[0.24em] text-[clamp(2rem,5vw,3rem)] leading-none font-medium tracking-[-0.055em]">
            <img src={wordmark} alt="Notice" className="h-[0.76em] w-auto brightness-0 invert [.light_&]:invert-0" />
            Cloud
          </Brand>
          <p className="text-pretty text-base leading-relaxed text-secondary-foreground sm:text-lg">
            Notice brings your products and AI agents into one workspace. You can see what changed, what worked and which decisions need you.
          </p>
        </div>
        {children ?? <>
          <BootSplashDismiss />
          <p className="flex items-start gap-2.5 text-sm leading-relaxed text-muted-foreground">
            <LockKeyhole aria-hidden className="mt-1 size-4 shrink-0" />
            Workspace sign-in isn’t available on this preview.
          </p>
        </>}
        <a href="/demo" className="group inline-flex min-h-11 items-center gap-2 self-start rounded-control text-base font-medium text-accent-text outline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring">
          Explore the demo <ArrowRight aria-hidden className="size-5 motion-safe:transition-transform motion-safe:group-hover:translate-x-1" />
        </a>
      </div>
      <img src={theme === "light" ? daylight : evening} alt=""
        className="aspect-[2/1] w-full rounded-panel object-cover object-[35%_65%] md:aspect-auto md:h-[clamp(28rem,70dvh,42rem)]" />
    </div>
  </main>;
}
