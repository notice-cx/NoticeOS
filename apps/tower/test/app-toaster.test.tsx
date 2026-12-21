import { act, fireEvent, render, screen, waitFor } from "./render";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppToaster } from "@/lib/toaster";

// A toast must not bounce keyboard focus back to the control it came from.
// jsdom has no Tab key, so each step is the focus move the browser makes for
// that key: Tab from the page's last control focuses the toast (it is the
// next Tab stop), and Tab from the toast leaves the page, which blurs it with
// no element receiving focus. The browser journey (`tabPastToast` in
// e2e/journeys.spec.ts) presses the real keys, and also covers a toast
// closing while focus is on it: jsdom, unlike a browser, does not blur an
// element it removes.

function Page() {
  return (
    <>
      <button type="button">First</button>
      <button type="button">Last</button>
      <AppToaster />
    </>
  );
}

function raiseToast(text: string) {
  act(() => {
    toast(text, { duration: Number.POSITIVE_INFINITY });
  });
}

function drawnToast(text: string): HTMLElement {
  const shown = screen.getByText(text).closest<HTMLElement>("[data-sonner-toast]");
  if (!shown) throw new Error("The toast did not render as a sonner toast");
  return shown;
}

async function showToast(text: string): Promise<HTMLElement> {
  raiseToast(text);
  await screen.findByText(text);
  return drawnToast(text);
}

/** Runs the fake clock one timer at a time until none is left, rendering
 * after each, so a timer that a render starts runs in its turn. Testing
 * Library's async queries wait on a timer of their own, which only Jest's
 * fake clock advances, so a test on Vitest's fake clock uses this instead. */
function runTimers() {
  for (let ran = 0; vi.getTimerCount() > 0; ran++) {
    if (ran === 100) throw new Error("Timers were still being started after 100 had run");
    act(() => vi.advanceTimersToNextTimer());
  }
}

afterEach(() => {
  act(() => {
    toast.dismiss();
  });
  vi.useRealTimers();
});

describe("AppToaster keyboard focus", () => {
  it("lets Tab pass through a toast once instead of returning to the last control", async () => {
    render(<Page />);
    const shown = await showToast("Saved — pass through");
    const last = screen.getByRole("button", { name: "Last" });
    act(() => last.focus());
    act(() => shown.focus());
    expect(shown).toHaveFocus();
    act(() => shown.blur());
    expect(last).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it("does not pull focus back when the operator moves on, or when the toast closes", () => {
    // Sonner removes a dismissed toast after an animation frame and its exit
    // animation's timer, which a busy machine stretches past any wait for it.
    // On the fake clock the test runs every timer itself, including a focus
    // return due once the toast is gone.
    vi.useFakeTimers();
    render(<Page />);
    raiseToast("Saved — move on");
    runTimers();
    const shown = drawnToast("Saved — move on");
    const first = screen.getByRole("button", { name: "First" });
    act(() => screen.getByRole("button", { name: "Last" }).focus());
    act(() => shown.focus());
    act(() => first.focus());
    expect(first).toHaveFocus();
    act(() => {
      toast.dismiss();
    });
    runTimers();
    expect(screen.queryByText("Saved — move on")).toBeNull();
    expect(first).toHaveFocus();
  });

  it("keeps sonner's Alt+T hotkey: it jumps to the notifications and back", async () => {
    render(<Page />);
    await showToast("Saved — hotkey");
    const last = screen.getByRole("button", { name: "Last" });
    act(() => last.focus());
    fireEvent.keyDown(document, { key: "t", code: "KeyT", altKey: true });
    const list = document.querySelector<HTMLElement>("[data-sonner-toaster]");
    expect(list).toHaveFocus();
    act(() => list!.blur());
    expect(last).toHaveFocus();
  });
});

// A toast is drawn in the desk's theme. The theme is the one AppShell applies
// to <html> (`.light`), so a toast follows a toggle without a reload, and the
// Wall, outside the shell, stays dark.
describe("AppToaster theme", () => {
  afterEach(() => {
    document.documentElement.classList.remove("light");
  });

  const drawnTheme = () => document.querySelector("[data-sonner-toaster]")?.getAttribute("data-sonner-theme");

  it("draws toasts light on the light desk", async () => {
    document.documentElement.classList.add("light");
    render(<AppToaster />);
    await showToast("Saved — light");
    expect(drawnTheme()).toBe("light");
  });

  it("follows the theme when the operator toggles it, with a toast up", async () => {
    render(<AppToaster />);
    await showToast("Saved — toggled");
    expect(drawnTheme()).toBe("dark");
    act(() => document.documentElement.classList.add("light"));
    await waitFor(() => expect(drawnTheme()).toBe("light"));
    act(() => document.documentElement.classList.remove("light"));
    await waitFor(() => expect(drawnTheme()).toBe("dark"));
  });
});
