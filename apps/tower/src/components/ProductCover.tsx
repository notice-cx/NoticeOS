import type { ReactNode } from "react";
import pinwell from "../pinwell.webp";
import trail from "../trail.webp";
import { cn } from "@/lib/utils";

// Match reserved example identities only. A customer's display name is not
// evidence that an illustration belongs to their product.
export function productIllustration(id: string) {
  switch (id) {
    case "trailnotes.example": return trail;
    case "pinwell.example": return pinwell;
    default: return null;
  }
}

interface Props {
  id: string;
  name: string;
  className?: string;
  children?: ReactNode;
}

/** The adjacent heading names the product. Without artwork, frame its
 * initial in an abstract pattern, keeping product content out of the art. */
export function ProductCover({ id, name, className, children }: Props) {
  const picture = productIllustration(id);
  return <div aria-hidden data-product-cover={id} className={cn(
    "relative grid min-h-20 place-items-center overflow-hidden bg-accent-soft text-accent-text",
    className,
  )}>
    {picture ? <img src={picture} alt="" className="absolute inset-0 size-full object-cover" /> : <>
      <svg className="absolute inset-0 size-full" viewBox="0 0 400 240" preserveAspectRatio="xMidYMid slice" fill="none" stroke="currentColor">
        {Array.from({ length: 22 }, (_, i) => <ellipse key={i} cx={140 + i * 6} cy="120"
          rx={92 + i * 6} ry={200 - i * 6} transform={`rotate(${i * 4 - 65} 200 120)`} opacity=".22" />)}
      </svg>
      {children ?? <span data-initial={Array.from(name.trim())[0]?.toUpperCase()} className="relative text-5xl font-semibold tracking-tight before:content-[attr(data-initial)]" />}
    </>}
  </div>;
}
