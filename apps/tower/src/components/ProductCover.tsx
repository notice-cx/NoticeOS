import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { SITE_COVER_ID } from "@noticeos/contract/site-icons";
import { useCachedCover } from "@/hooks/useSiteIcons";
import { useDemoReadonly, useTowerApi } from "@/lib/browser-context";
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

/** A digest is scoped to this product and the current workspace's query
 * client. Only a displayed cover needs the bytes, never the whole portfolio. */
export function useCoverImage(id: string, digest?: string) {
  const { fetchProductCover } = useTowerApi();
  const { data, isError } = useQuery({
    queryKey: ["product-cover", id, digest],
    enabled: !!digest && SITE_COVER_ID.test(digest),
    queryFn: async ({ signal }) => {
      if (!digest) return null;
      const src = await fetchProductCover(id, digest, signal);
      if (!src) return null;
      // A valid container can still have broken pixels. Decode once before
      // showing the image or offering to keep it in Settings.
      const img = new Image();
      img.src = src;
      await img.decode();
      return src;
    },
    staleTime: query => query.state.data ? Infinity : 0,
    retry: false,
  });
  return isError ? null : data;
}

function SavedCover({ id, digest }: { id: string; digest: string }) {
  const src = useCoverImage(id, digest);
  if (!src) return null;
  // Extend the edges behind the original so that social card copy is never cropped.
  return <div className="absolute inset-0 overflow-hidden bg-accent-soft">
    <div className="absolute -inset-8 bg-cover bg-center blur-xl" style={{ backgroundImage: `url(${src})` }} />
    <img src={src} alt="" className="relative size-full object-contain" />
  </div>;
}

/** The adjacent heading names the product. Without artwork, frame its
 * initial in an abstract pattern, keeping product content out of the art. */
export function ProductCover({ id, name, className, children }: Props) {
  const picture = productIllustration(id);
  const digest = useCachedCover(id);
  const demo = useDemoReadonly();
  const saved = !demo && digest && SITE_COVER_ID.test(digest) ? digest : undefined;
  return <div aria-hidden data-product-cover={id} data-website-cover={saved && !picture ? "" : undefined} className={cn(
    "relative grid min-h-20 place-items-center overflow-hidden bg-accent-soft text-accent-text",
    className,
  )}>
    {picture ? <img src={picture} alt="" className="absolute inset-0 size-full object-cover" /> : <>
      <svg className="absolute inset-0 size-full" viewBox="0 0 400 240" preserveAspectRatio="xMidYMid slice" fill="none" stroke="currentColor">
        {Array.from({ length: 22 }, (_, i) => <ellipse key={i} cx={140 + i * 6} cy="120"
          rx={92 + i * 6} ry={200 - i * 6} transform={`rotate(${i * 4 - 65} 200 120)`} opacity=".22" />)}
      </svg>
      {!saved && children ? children : <span data-initial={Array.from(name.trim())[0]?.toUpperCase()} className="relative text-5xl font-semibold tracking-tight before:content-[attr(data-initial)]" />}
      {saved && <SavedCover id={id} digest={saved} />}
    </>}
  </div>;
}
