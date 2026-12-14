import { ArrowRight, BookOpen, ChartNoAxesCombined, Check, ChevronDown, CircleAlert, CookingPot, Sprout } from "lucide-react";

const watch = {
  lb: { icon: BookOpen, summary: "Tracking brief exports", detail: "An export means someone finished a brief. Compare exports with the previous four weeks before changing the editor." },
  wp: { icon: CookingPot, summary: "Watching recipe saves", detail: "Fewer people visit after the holiday peak. Compare saves per visitor with the same season last year before changing the recipes." },
  fr: { icon: Sprout, summary: "Learning what’s normal", detail: "Fresh Rows is 24 days old. Notice is counting completed checks while it learns how weekdays differ from weekends." },
};

export const trailProgress = {
  ask: ["Review the map", "Visits fell from 8,000 to 6,000.", "Decide whether to test the map first."],
  held: ["On hold", "You kept the current directions.", "Review the two layouts when you’re ready."],
  running: ["Test started", "You approved the new map position.", "Check the first week of visits."],
  early: ["Day 7 of 28", "Visits rose 6% in the first week.", "Wait for the full 28 days before deciding."],
  complete: ["Goal missed", "Visits rose 4% and missed the goal.", "Look for the routes that lost visitors."],
} as const;
export const pinProgress = {
  broken: ["Broken help link", "Readers can’t open the saving guide.", "Follow the link to see what’s wrong."],
  checking: ["Checking the link", "You allowed a read-only check.", "The agent is looking for a working guide."],
  review: ["Review the guide", "The agent found a working guide.", "Decide whether to replace one link."],
  fixed: ["Link repaired", "The new guide is in place.", "Try saving a paper to your reading list."],
  saved: ["Paper saved", "You verified the repair in Pinwell.", "The signup test has three weeks left."],
} as const;

type Story = {
  name: "Trail Notes" | "Pinwell";
  image: string;
  progress: readonly [string, string, string];
  done: boolean;
  history: string[];
};

function Watching({ name, prefix }: { name: string; prefix: string }) {
  const item = Object.hasOwn(watch, prefix) ? watch[prefix as keyof typeof watch] : undefined;
  if (!item) return <p className="py-4">{name}</p>;
  const Icon = item.icon;
  return <details className="group">
    <summary className="flex cursor-pointer list-none items-center gap-4 py-4 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
      <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-muted"><Icon aria-hidden size={20}/></span>
      <span className="flex-1 font-semibold">{name}<span className="block text-sm font-normal text-muted-foreground">{item.summary}</span></span>
      <ChevronDown size={18} aria-hidden className="text-muted-foreground group-open:rotate-180"/>
    </summary>
    <p className="max-w-2xl pb-5 pl-15 text-sm leading-relaxed text-secondary-foreground">{item.detail}</p>
  </details>;
}

export function VisitOverview({ assets, stories, open, activity, paused }: {
  assets: { id: string; prefix: string; name: string }[];
  stories: readonly Story[];
  open: (name: Story["name"]) => void;
  activity: boolean;
  paused: boolean;
}) {
  return <section className="mx-auto max-w-4xl">
    <h1 className="mb-6 text-3xl font-semibold tracking-tight sm:text-4xl">
      {activity ? "Agent activity" : `${assets.length} products`}
    </h1>
    <div className="grid gap-5 md:grid-cols-2">
      {stories.map(({ name, image, progress: [status, result, next], history, done }) =>
        <button key={name} onClick={() => open(name)}
          className="group flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card text-left transition-colors hover:border-primary focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">
          {!activity && <img alt="" src={image} className="h-28 w-full object-cover sm:h-44"/>}
          <span className="flex w-full flex-1 flex-col gap-4 p-5 sm:p-6">
            <span className="flex flex-wrap items-center gap-3">
              {activity && <img src={image} alt="" className="size-11 rounded-lg object-cover"/>}
              <span className="flex-1 whitespace-nowrap text-lg font-semibold tracking-tight">{name}</span>
              <span className="inline-flex items-center gap-1 text-sm font-medium text-accent-text">
                {done && (name === "Pinwell" ? <Check size={16}/> : <CircleAlert size={16}/>)}{status}
              </span>
            </span>
            {activity && <span className="space-y-2 border-l pl-4 text-sm text-muted-foreground">
              {history.map(text => <span className="block" key={text}>{text}</span>)}
            </span>}
            <span className="block text-balance text-xl font-semibold leading-tight tracking-tight">{result}</span>
            <span className="mt-auto flex items-center justify-between gap-4 text-sm leading-relaxed text-secondary-foreground">
              {next}<ArrowRight size={18} className="shrink-0 text-accent-text motion-safe:transition-transform motion-safe:group-hover:translate-x-1"/>
            </span>
          </span>
        </button>)}
    </div>
    {!activity && <section className="mt-9">
      <h2 className="mb-1 flex items-center gap-2 text-xl font-semibold tracking-tight"><ChartNoAxesCombined size={19}/>{paused ? "Monitoring paused" : "Monitoring"}</h2>
      <div className="divide-y">
        {assets.filter(a => !["tn","pw"].includes(a.prefix)).map(a => <Watching key={a.id} {...a}/>)}
      </div>
    </section>}
  </section>;
}
