// jsdom's animation frames, after a fake clock has come and gone.
//
// jsdom keeps one timer for its next frame and sets no other while that one is
// set. It asks for a frame on every DOM change while an element has focus, so
// under a fake clock that timer is a fake one, and `vi.useRealTimers()` throws
// it away without telling jsdom. The window then waits for it for good: no
// animation frame, focus fixup or media-query change runs again, in any later
// test of any file that shares the window (vitest.config.ts, `isolate: false`).
//
// A new scheduler starts without that timer. A frame due on a clock that is
// still running is not lost: the old scheduler's own timer runs it.

interface FrameWindow {
  _document: unknown;
  _renderingScheduler?: { constructor: new (document: unknown) => FrameWindow["_renderingScheduler"] };
}

/** Lets this window ask for frames again, whatever clock its last request was made on. */
export function renewAnimationFrames(): void {
  const window = (globalThis as { jsdom?: { window: FrameWindow } }).jsdom?.window;
  if (window === undefined) return; // a file in the node environment
  const scheduler = window._renderingScheduler;
  if (!scheduler) throw new Error("test/animation-frames.ts cannot find jsdom's frame scheduler, so a fake clock could stop animation frames for later tests; update it for this jsdom version");
  window._renderingScheduler = new scheduler.constructor(window._document);
}
