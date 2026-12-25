import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TWEEN_MS, useTweenedNumber } from "@/lib/use-tweened-number";

describe("useTweenedNumber", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("counts for its own length when frames are stamped by a clock that started later", () => {
    let next: FrameRequestCallback | undefined;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      next = callback;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {
      next = undefined;
    });
    const frame = (at: number) => act(() => next?.(at));
    // As under jsdom, whose frame clock starts when the page has loaded.
    const first = performance.now() - 5_000;

    const { result, rerender } = renderHook(({ target }) => useTweenedNumber(target), { initialProps: { target: 140 } });
    rerender({ target: 35 });
    frame(first);
    expect(result.current).toBe(140);
    frame(first + TWEEN_MS / 2);
    expect(result.current).toBeLessThan(140);
    expect(result.current).toBeGreaterThan(35);
    frame(first + TWEEN_MS);
    expect(result.current).toBe(35);
  });
});
