import { BookOpen, FileQuestion, MapPin } from 'lucide-react';
import { ProductCover } from '@/components/ProductCover';

// These illustrations show the two starting states. The surrounding copy
// conveys the same information without relying on the miniature labels.
const excerpt = "relative flex w-44 min-w-0 max-w-[76%] wrap-anywhere @max-[15rem]/intro:max-w-full flex-col gap-1.5 rounded-control bg-card p-2.5 text-xs text-foreground shadow-pop @lg/intro:w-48 @lg/intro:gap-2 @lg/intro:p-3";

function TrailGuide() {
  return <div className={excerpt}>
    <div className="flex items-center gap-1.5 font-semibold"><MapPin className="size-3.5 text-accent-text" />Bluff Trail</div>
    <div className="text-secondary-foreground">Beach → Bluff → Overlook</div>
    <svg viewBox="0 0 180 48" className="w-full rounded-tag" fill="none">
      <path fill="#cee4be" d="M0 0h180v48H0z" />
      <path fill="#8bcddd" stroke="#f5e5b5" strokeWidth="5" d="M-4 31Q18 42 38 27T80 23T119 14T185 7V-4H-4Z" />
      <path stroke="#89b480" d="M57 51Q72 34 96 41T139 34T183 26M116 51Q136 50 151 40T182 38" />
      <path stroke="#126545" strokeWidth="3" strokeLinecap="round" d="M11 41Q28 46 49 30T92 32T129 20T169 17" />
      {[[11, 41], [92, 32], [169, 17]].map(([cx, cy]) =>
        <circle key={cx} cx={cx} cy={cy} r="4" stroke="white" strokeWidth="2" fill="#126545" />)}
    </svg>
    <span className="font-medium text-accent-text">Open full map</span>
  </div>;
}

function ReaderGuide() {
  return <div className={excerpt}>
    <div className="flex items-center gap-1.5 font-semibold"><BookOpen className="size-3.5 text-accent-text" />Reader guide</div>
    <div className="text-secondary-foreground">Save from the web</div>
    <div className="flex items-center gap-1.5 border-t pt-2 font-medium text-error">
      <FileQuestion className="size-4" />Page not found
    </div>
  </div>;
}

export function DemoProducts() {
  return <div className="my-4 grid gap-4 @lg/intro:my-6 @lg/intro:grid-cols-2 @lg/intro:gap-x-6 @lg/intro:gap-y-0">
    {([
      ['trailnotes.example', 'Trail Notes', TrailGuide,
        'Hikers tap a preview in each trail guide to open the full map.',
        'The Bluff Trail preview sits below three stops. Would more hikers open the map if they saw the preview first?'],
      ['pinwell.example', 'Pinwell', ReaderGuide,
        'Readers save research papers they find online in a personal library.',
        'The link to the guide on saving papers is broken. The agent found a replacement.'],
    ] as const).map(([id, name, Preview, purpose, situation]) =>
      <div key={id} className="min-w-0 @max-lg/intro:last:border-t @max-lg/intro:last:pt-4 @lg/intro:row-span-4 @lg/intro:grid @lg/intro:grid-rows-subgrid">
        <h2 className="text-lg font-semibold tracking-tight">{name}</h2>
        <p className="text-pretty text-sm leading-5 text-secondary-foreground">{purpose}</p>
        <div aria-hidden className="relative my-2 flex min-h-28 items-center justify-end p-2 @lg/intro:my-3 @lg/intro:min-h-40 @lg/intro:p-4">
          <ProductCover id={id} name={name} className="absolute inset-0 rounded-control @lg/intro:rounded-panel" />
          <Preview />
        </div>
        <p className="text-pretty text-sm leading-5">{situation}</p>
      </div>)}
  </div>;
}
