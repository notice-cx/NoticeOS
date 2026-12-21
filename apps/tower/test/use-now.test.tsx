import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useNow } from "@/hooks/useNow";

beforeEach(() => void vi.useFakeTimers({ now: Date.parse("2026-12-20T12:00:00Z") }));
afterEach(() => void vi.useRealTimers());

it("reads the clock again when newer data arrives, so a fresh answer is never from the future", () => {
  const { result, rerender } = renderHook(({ seen }) => useNow(30_000, seen), { initialProps: { seen: undefined as string | undefined } });
  act(() => void vi.setSystemTime(Date.parse("2026-12-20T12:00:07Z")));
  rerender({ seen: "2026-12-20T12:00:06Z" });
  expect(result.current).toBe(Date.parse("2026-12-20T12:00:07Z"));
  // The same answer again leaves the clock to its own tick.
  act(() => void vi.setSystemTime(Date.parse("2026-12-20T12:00:20Z")));
  rerender({ seen: "2026-12-20T12:00:06Z" });
  expect(result.current).toBe(Date.parse("2026-12-20T12:00:07Z"));
});
