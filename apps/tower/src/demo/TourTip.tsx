import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const margin = 12;
const gap = 24;
const inset = 64; // Leave the mobile navigation clear.
const clamp = (n: number, max: number) => Math.max(margin, Math.min(n, max - margin));

// A control is the keyboard destination. Its surrounding content explains why
// the visitor would use it. Task titles and descriptions are outside the form.
function subject(anchor: HTMLElement) {
  const page = anchor.closest('[data-task-page]');
  const group = anchor.closest<HTMLElement>('section[aria-labelledby="today-title"], article') ?? anchor.closest('li') ?? anchor;
  const start = page?.querySelector<HTMLElement>('header h1') ?? group;
  const detail = page?.querySelector<HTMLElement>('[data-task-field="Description"]');
  return { anchor, start, group, detail };
}

type Subject = ReturnType<typeof subject>;

function bounds({ start, group, detail }: Subject, available: number) {
  const first = start.getBoundingClientRect(), last = group.getBoundingClientRect();
  const more = detail?.getBoundingClientRect();
  const top = Math.min(first.top, last.top);
  const bottom = more && more.bottom - top <= available ? Math.max(last.bottom, more.bottom) : last.bottom;
  const left = Math.min(first.left, last.left), right = Math.max(first.right, last.right);
  return new DOMRect(left, top, right - left, bottom - top);
}

// The desk and embedded tasks have different scroll containers. Keep the spotlight
// outside both, so the real controls remain clickable and keep their focus styles.
export function TourTip({ target, description, children, end }: {
  target: string;
  description: ReactNode;
  children: (open: boolean, toggle: () => void) => ReactNode;
  end: () => void;
}) {
  const [fits, setFits] = useState(true);
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? fits;
  const copy = useRef<HTMLDivElement>(null);
  // A saved tour can render before the desk mounts. React replaces the
  // portal nodes when the host changes, so rebind the observers too.
  const host = document.querySelector('[data-notice-desk]') ?? document.body;
  const tip = useRef<HTMLElement>(null);
  const shade = useRef<SVGPathElement>(null);
  const pointer = useRef<HTMLDivElement>(null);
  const close = useRef(end);
  useLayoutEffect(() => { close.current = end; });
  useLayoutEffect(() => {
    const card = tip.current!, backdrop = shade.current!, arrow = pointer.current!;
    let frame: Subject | null = null;
    function available() {
      // Measure the full copy even when folded so a resize can't alternate layouts.
      const info = copy.current!;
      return window.innerHeight - card.offsetHeight - gap - margin - inset + info.offsetHeight - info.scrollHeight;
    }
    let clipped = false;
    let pending = 0;
    let disposed = false;
    let shown = false;
    function position() {
      pending = 0;
      const width = document.documentElement.clientWidth, height = window.innerHeight;
      const { offsetWidth: w, offsetHeight: h } = card;
      const room = available();
      const rect = frame && bounds(frame, room);
      if (rect && !card.hidden) setFits(rect.height <= room);
      const visible = !clipped && rect && rect.width > 0 && rect.height > 0 &&
        rect.right > 0 && rect.left < width && rect.bottom > 0 && rect.top < height;
      arrow.hidden = !visible;
      // Paint the dimming directly. A spread shadow can disappear when the
      // browser suppresses shadows. Keep the outer stroke offscreen.
      let path = `M-2 -2 H${width + 2} V${height + 2} H-2 Z`;
      let top = height - h - margin, left = (width - w) / 2;
      if (frame && visible) {
        const pad = Math.max(0, Math.min(12, rect.left - 6, width - rect.right - 6));
        const x = rect.left - pad, y = rect.top - pad, right = rect.right + pad, bottom = rect.bottom + pad;
        const r = Math.min(parseFloat(getComputedStyle(card).borderTopLeftRadius), (right - x) / 2, (bottom - y) / 2);
        const arc = `A${r} ${r} 0 0 1`;
        path += ` M${x + r} ${y} H${right - r} ${arc} ${right} ${y + r}
          V${bottom - r} ${arc} ${right - r} ${bottom} H${x + r} ${arc} ${x} ${bottom - r}
          V${y + r} ${arc} ${x + r} ${y} Z`;
        const below = height - rect.bottom;
        const above = below < h + gap + margin && rect.top >= h + gap + margin;
        const focus = frame.anchor.getBoundingClientRect();
        const middle = focus.left + focus.width / 2;
        top = clamp(above ? rect.top - h - gap : rect.bottom + gap, height - h);
        left = clamp(rect.width >= w ? Math.max(rect.left, middle - w / 2) : middle - w / 2, width - w);
        arrow.hidden = (above ? rect.top : below) < h + gap + margin;
        arrow.style.top = (above ? h - 8 : -8) + 'px';
        arrow.style.left = clamp(middle - left - 7, w - 14) + 'px';
      }
      backdrop.setAttribute('d', card.hidden ? '' : path);
      card.style.left = left + 'px';
      card.style.top = top + 'px';
    }
    function schedule() {
      if (!disposed && !pending) pending = requestAnimationFrame(position);
    }
    const resize = new ResizeObserver(schedule);
    resize.observe(card);
    // An embedded task can scroll out of its pane while still inside the viewport.
    const visibility = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.target === frame?.group) clipped = !entry.isIntersecting;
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
      const nextFrame = next && subject(next);
      if (nextFrame?.anchor === frame?.anchor && nextFrame?.start === frame?.start &&
        nextFrame?.group === frame?.group && nextFrame?.detail === frame?.detail) { schedule(); return; }
      if (frame) for (const element of Object.values(frame)) if (element) resize.unobserve(element);
      visibility.disconnect();
      clipped = false;
      frame = nextFrame;
      if (frame) {
        for (const element of Object.values(frame)) if (element) resize.observe(element);
        visibility.observe(frame.group);
        const room = available();
        const rect = bounds(frame, room);
        if (rect.top < inset || rect.bottom > room + inset) {
          // Start with the question even when the choices need scrolling.
          const saved = frame.start.style.scrollMarginTop;
          frame.start.style.scrollMarginTop = inset + 'px';
          frame.start.scrollIntoView({ block: 'start', behavior: 'instant' });
          frame.start.style.scrollMarginTop = saved;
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
        const anchor = frame?.anchor;
        const control = anchor?.matches('a') ? anchor : anchor?.querySelector<HTMLElement>('a, [role="radio"]');
        if (control) { event.preventDefault(); control.focus({ preventScroll: true }); }
      }
    }
    const changes = new MutationObserver(find);
    changes.observe(main ?? document.body, { subtree: true, childList: true });
    find();
    // The first lookup schedules a frame. Paint immediately without
    // leaving a second callback behind when the visitor leaves this stop.
    cancelAnimationFrame(pending);
    position();
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    window.addEventListener('keydown', onKey);
    return () => {
      disposed = true;
      cancelAnimationFrame(pending);
      changes.disconnect();
      resize.disconnect();
      visibility.disconnect();
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('keydown', onKey);
    };
  }, [target, host]);

  return createPortal(<>
    <svg aria-hidden className="pointer-events-none fixed inset-0 z-[35] size-full text-accent-text">
      <path ref={shade} fill="black" fillOpacity="0.5" fillRule="evenodd" stroke="currentColor" strokeWidth="2" />
    </svg>
    <section ref={tip} aria-label="Demo tour" tabIndex={-1}
      className="fixed z-40 w-[min(22rem,calc(100vw-24px))] rounded-panel bg-card text-foreground shadow-pop ring-1 ring-accent-text/30 outline-none">
      <div ref={pointer} aria-hidden className="pointer-events-none absolute size-3.5 rotate-45 bg-accent-soft" />
      <div className="relative max-h-[calc(100dvh-24px)] overflow-auto rounded-panel bg-linear-to-b from-accent-soft/70 to-card to-55% p-1">
        <div ref={copy} className={open ? '' : 'max-h-0 overflow-hidden'} aria-hidden={!open}>
          <div className="px-3 pb-2 pt-2.5">{description}</div>
        </div>
        {children(open, () => setExpanded(!open))}
      </div>
    </section>
  </>, host);
}
