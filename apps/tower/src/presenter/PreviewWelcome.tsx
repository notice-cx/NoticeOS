import { useEffect } from "react";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { dismissBootSplash } from "@/lib/boot-splash";
import wordmark from "../notice-wordmark.svg";
import trail from "../trail.webp";
import paper from "../pinwell.webp";

export function PreviewWelcome() {
  useEffect(() => {
    document.title = "Notice · Product Harness";
    dismissBootSplash();
  }, []);
  return <main className="mx-auto flex min-h-dvh w-full max-w-6xl flex-col px-5 py-6 sm:px-10 sm:py-10">
    <header className="flex items-center justify-between gap-3">
      <img className="w-24 brightness-0 invert sm:w-32 [.light_&]:invert-0" src={wordmark} alt="Notice" />
      <span className="text-sm font-medium text-muted-foreground">Product Harness</span>
    </header>
    <section className="my-auto grid items-center gap-8 py-10 sm:py-16 md:grid-cols-[0.95fr_1.05fr] md:gap-12 lg:gap-20">
      <div>
        <h1 className="max-w-lg text-balance text-4xl font-semibold leading-[1.05] tracking-[-0.045em] sm:text-5xl lg:text-6xl">Run your products with AI agents.</h1>
        <p className="mt-5 max-w-sm text-pretty text-base leading-relaxed text-muted-foreground sm:text-lg">
          Notice finds problems, ships fixes and checks the results. You decide which changes need your say.
        </p>
        <a href="/demo" className="mt-7 inline-flex min-h-12 items-center gap-4 rounded-lg bg-primary px-5 font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">
          Explore the demo <ArrowRight aria-hidden className="size-5" />
        </a>
        <p className="mt-4 text-sm text-muted-foreground">Sample products and simulated agent activity</p>
      </div>
      <nav aria-label="Try a product" className="flex min-w-0 flex-col gap-5">
        <a href="/demo/tasks/tn-map1?project=trailnotes.example" className="group block rounded-xl outline-offset-4">
          <div className="overflow-hidden rounded-xl">
            <img src={trail} alt="" className="aspect-[1.85] w-full object-cover motion-safe:transition-transform motion-safe:duration-500 motion-safe:group-hover:scale-[1.035] md:aspect-[1.3]" />
          </div>
          <div className="mt-4 flex items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-accent-text">Trail Notes</p>
              <p className="mt-1 text-balance text-xl font-semibold tracking-tight group-hover:underline sm:text-2xl">Should hikers see the map first?</p>
            </div>
            <ArrowUpRight aria-hidden className="size-5 shrink-0" />
          </div>
        </a>
        <a href="/demo/tasks/pw-help?project=pinwell.example" className="group flex items-center gap-4 border-t pt-5 outline-offset-4">
          <img src={paper} alt="" className="size-16 rounded-lg object-cover sm:h-20 sm:w-28" />
          <div className="flex-1">
            <p className="text-sm font-medium text-accent-text">Pinwell</p>
            <p className="mt-1 text-pretty font-semibold tracking-tight group-hover:underline sm:text-lg">Should the agent replace the broken link?</p>
          </div>
          <ArrowUpRight aria-hidden className="size-5 shrink-0" />
        </a>
      </nav>
    </section>
  </main>;
}
