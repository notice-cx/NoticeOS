import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const margin = 12;
const gap = 20;
const clamp = (n: number, max: number) => Math.max(margin, Math.min(n, max - margin));

// The desk and embedded tasks have different scroll containers. Keep the ring
// outside both, so the real controls remain clickable and keep their focus styles.
export function TourTip({ target, children, end }: { target: string; children: ReactNode; end: () => void }) {
  const tip = useRef<HTMLElement>(null);
  const ring = useRef<HTMLDivElement>(null);
  const pointer = useRef<HTMLDivElement>(null);
  const close = useRef(end);
  useLayoutEffect(() => { close.current = end; });
  useLayoutEffect(() => {
    const card = tip.current!, frame = ring.current!, arrow = pointer.current!;
    let anchor: HTMLElement | null = null;
    let clipped = false;
    let pending = 0;
    let shown = false;
    function position() {
      pending = 0;
      const width = document.documentElement.clientWidth, height = window.innerHeight;
      const { offsetWidth: w, offsetHeight: h } = card;
      const rect = anchor?.getBoundingClientRect();
      const visible = !clipped && rect && rect.width > 0 && rect.height > 0 &&
        rect.right > 0 && rect.left < width && rect.bottom > 0 && rect.top < height;
      frame.hidden = arrow.hidden = !visible;
      let top = height - h - margin, left = (width - w) / 2;
      if (visible) {
        Object.assign(frame.style, { top: rect.top - 5 + 'px', left: rect.left - 5 + 'px',
          width: rect.width + 10 + 'px', height: rect.height + 10 + 'px' });
        const below = height - rect.bottom;
        const above = below < h + gap && (rect.top > below || rect.height > height / 2);
        const middle = rect.left + rect.width / 2;
        top = clamp(above ? rect.top - h - gap : rect.bottom + gap, height - h);
        left = clamp(middle - w / 2, width - w);
        arrow.hidden = (above ? rect.top : below) < h + gap;
        arrow.style.top = (above ? h - 8 : -8) + 'px';
        arrow.style.left = clamp(middle - left - 7, w - 14) + 'px';
      }
      card.style.left = left + 'px';
      card.style.top = top + 'px';
    }
    function schedule() {
      if (!pending) pending = requestAnimationFrame(position);
    }
    const resize = new ResizeObserver(schedule);
    resize.observe(card);
    // An embedded task can scroll out of its pane while still inside the viewport.
    const visibility = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.target === anchor) clipped = !entry.isIntersecting;
      }
      schedule();
    });
    // Collapsing the sidebar moves fixed-size controls without resizing them.
    const main = document.querySelector('main');
    if (main) resize.observe(main);
    function find() {
      const next = document.querySelector<HTMLElement>(target);
      // During the undo window the editable form disappears before the
      // decision is recorded. Let Undo have the visitor's attention.
      card.hidden = !next && !!document.querySelector('main [data-choice-chosen]');
      if (next === anchor) return;
      if (anchor) resize.unobserve(anchor);
      visibility.disconnect();
      clipped = false;
      anchor = next;
      if (anchor) {
        resize.observe(anchor);
        visibility.observe(anchor);
        const { top, bottom, height } = anchor.getBoundingClientRect();
        const room = card.offsetHeight + gap + margin;
        if (top < 64 || window.innerHeight - bottom < room) {
          // On short screens start the form just below the tip. Scrolling
          // down then reveals Answer without moving it under the tip.
          const short = height + room + 64 > window.innerHeight;
          const side = short ? 'scrollMarginTop' : 'scrollMarginBottom';
          const saved = anchor.style[side];
          anchor.style[side] = (short ? room : Math.max(0, 2 * room + height - window.innerHeight)) + 'px';
          anchor.scrollIntoView({ block: short ? 'start' : 'center', behavior: 'instant' });
          anchor.style[side] = saved;
        }
        if (!shown) card.focus({ preventScroll: true });
        shown = true;
      }
      schedule();
    }
    function onKey(event: KeyboardEvent) {
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      if (event.key === 'Escape' && !event.defaultPrevented) close.current();
      if (event.key === 'Tab' && event.shiftKey && document.activeElement === card) {
        const control = anchor?.matches('a') ? anchor : anchor?.querySelector<HTMLElement>('a, [role="radio"]');
        if (control) { event.preventDefault(); control.focus({ preventScroll: true }); }
      }
    }
    const changes = new MutationObserver(find);
    changes.observe(main ?? document.body, { subtree: true, childList: true });
    find();
    position();
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    window.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(pending);
      changes.disconnect();
      resize.disconnect();
      visibility.disconnect();
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('keydown', onKey);
    };
  }, [target]);

  return createPortal(<>
    <div ref={ring} aria-hidden className="pointer-events-none fixed z-[35] rounded-panel outline-2 outline-accent-text">
      {/* Only the surrounding shadow fades. The target and its outline stay clear. */}
      <div className="size-full rounded-panel shadow-[0_0_0_200vmax_black] opacity-55 motion-safe:starting:opacity-75 motion-safe:transition-opacity motion-safe:delay-700 motion-safe:duration-700" />
    </div>
    <section ref={tip} aria-label="Demo tour" tabIndex={-1}
      className="fixed z-40 w-[min(22rem,calc(100vw-24px))] rounded-panel bg-card text-foreground shadow-pop ring-1 ring-accent-text/30 outline-none">
      <div ref={pointer} aria-hidden className="pointer-events-none absolute size-3.5 rotate-45 bg-accent-soft" />
      <div className="relative max-h-[calc(100dvh-24px)] overflow-auto rounded-panel bg-linear-to-b from-accent-soft/70 to-card to-55% px-5 pb-4 pt-2">
        {children}
      </div>
    </section>
  </>, document.querySelector('[data-notice-desk]') ?? document.body);
}
