// The Wall's live feed column.
import { act, render, screen, within } from "./render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { WallFeed, feedClock } from "@/components/wall/WallFeed";
import { WALL_FEED_ARRIVAL_GAP_MS, WALL_FEED_TINT_MS, WALL_FEED_TV_ROWS, type WallFeedItem, type WallFeedPayload } from "@shared/wall-feed";

/** 12:30 local time on Tuesday 22 September. */
const NOW = new Date(2026, 8, 22, 12, 30).getTime();
const MINUTE = 60_000;

function item(id: string, minutesAgo: number, extra: Partial<WallFeedItem> = {}): WallFeedItem {
  return {
    id,
    at: new Date(NOW - minutesAgo * MINUTE).toISOString(),
    kind: "task-done",
    label: "Task done",
    asset: "recipes.example.com",
    site: "Recipes",
    text: `Line ${id}`,
    count: 1,
    tone: "healthy",
    ...extra,
  };
}

function payload(items: WallFeedItem[]): WallFeedPayload {
  return { generatedAt: new Date(NOW).toISOString(), since: new Date(NOW - 18 * 60 * MINUTE).toISOString(), items, limit: 50 };
}

const rows = () => screen.getAllByRole("listitem").map((row) => within(row).getByText(/^Line /).textContent);

function reducedMotion(matches: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: matches && query.includes("reduce"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  reducedMotion(false);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the feed column", () => {
  it("keeps a long task title, model and evidence accessible in the compact presentation", () => {
    const title = "Keep the selected restaurant and delivery address when customers return from checkout to update their order";
    render(<MemoryRouter><WallFeed feed={payload([item("long", 1, { text: title, task: "sample-1", who: "codex", model: "GPT-6.1 Sol", evidence: "abcdef1234567" })])} nowMs={NOW} /></MemoryRouter>);
    const link = screen.getByRole("link");
    const text = link.querySelector("[data-feed-text]")!;
    expect(text).toHaveTextContent(title);
    expect(link.querySelector("[data-feed-who]")).toHaveAttribute("title", "GPT-6.1 Sol");
    expect(link).toHaveTextContent("abcdef1");
    expect(link).toHaveAttribute("href", "/tasks/sample-1");
    expect(text.className).not.toMatch(/\b(?:line-clamp-\d+|truncate)\b/);
  });
  it("shows the newest entries first with their kind, product, description and time", () => {
    render(<WallFeed feed={payload([item("a", 6), item("b", 20, { kind: "alert", label: "Alert", tone: "warn" })])} nowMs={NOW} />);
    expect(rows()).toEqual(["Line a", "Line b"]);
    const first = screen.getAllByRole("listitem")[0]!;
    expect(first).toHaveTextContent("Task done");
    expect(within(first).getByRole("img", { name: "Recipes" })).toBeInTheDocument();
    expect(within(first).getByText("12:24")).toHaveAttribute("datetime", item("a", 6).at);
    // The first payload is what the room walked in on: nothing arrives.
    expect(document.querySelectorAll("[data-feed-arrived]")).toHaveLength(0);
  });

  it("a new row slides in at the top with its tone's tint, which fades and is gone after two minutes", () => {
    const { rerender } = render(<WallFeed feed={payload([item("a", 6)])} nowMs={NOW} />);
    rerender(<WallFeed feed={payload([item("new", 0, { tone: "error", kind: "source-failed", label: "Source failed" }), item("a", 6)])} nowMs={NOW} />);
    expect(rows()).toEqual(["Line new", "Line a"]);
    const arrived = screen.getAllByRole("listitem")[0]!;
    expect(arrived).toHaveAttribute("data-feed-arrived");
    expect(arrived).toHaveClass("wall-feed-arrive");
    const tint = arrived.querySelector("[data-feed-tint]");
    expect(tint).toHaveClass("wall-feed-tint", "bg-error/10");
    act(() => vi.advanceTimersByTime(WALL_FEED_TINT_MS - 1_000));
    expect(arrived.querySelector("[data-feed-tint]")).not.toBeNull();
    act(() => vi.advanceTimersByTime(1_000));
    expect(arrived.querySelector("[data-feed-tint]")).toBeNull();
    expect(arrived).not.toHaveAttribute("data-feed-arrived");
  });

  it("under reduced motion a new row is inserted without sliding, and still tinted", () => {
    reducedMotion(true);
    const { rerender } = render(<WallFeed feed={payload([item("a", 6)])} nowMs={NOW} />);
    rerender(<WallFeed feed={payload([item("new", 0), item("a", 6)])} nowMs={NOW} />);
    const arrived = screen.getAllByRole("listitem")[0]!;
    expect(arrived).toHaveAttribute("data-feed-arrived");
    expect(arrived).not.toHaveClass("wall-feed-arrive");
    expect(arrived.querySelector("[data-feed-tint]")).not.toBeNull();
  });

  it("a burst arrives one row every two seconds, oldest first, so the newest lands on top", () => {
    const { rerender } = render(<WallFeed feed={payload([item("a", 6)])} nowMs={NOW} />);
    rerender(<WallFeed feed={payload([item("c", 0), item("b", 1), item("a", 6)])} nowMs={NOW} />);
    expect(rows()).toEqual(["Line b", "Line a"]);
    act(() => vi.advanceTimersByTime(WALL_FEED_ARRIVAL_GAP_MS - 1));
    expect(rows()).toEqual(["Line b", "Line a"]);
    act(() => vi.advanceTimersByTime(1));
    expect(rows()).toEqual(["Line c", "Line b", "Line a"]);
  });

  it("drops a row older than twelve hours to muted ink, and reads yesterday's time with its half of the day", () => {
    render(<WallFeed feed={payload([item("fresh", 60), item("old", 13 * 60)])} nowMs={NOW} />);
    const [fresh, old] = screen.getAllByRole("listitem");
    expect(fresh).not.toHaveAttribute("data-feed-aged");
    expect(within(fresh!).getByText("Line fresh")).toHaveClass("text-foreground");
    expect(old).toHaveAttribute("data-feed-aged");
    expect(within(old!).getByText("Line old")).toHaveClass("text-muted-foreground");
    expect(within(old!).getByText("11:30p")).toBeInTheDocument();
  });

  it("a failed poll keeps the rows, dims the live dot and says Reconnecting", () => {
    const feed = payload([item("a", 6)]);
    const { rerender } = render(<WallFeed feed={feed} nowMs={NOW} />);
    expect(document.querySelector("[data-feed-live-dot]")).toHaveClass("bg-healthy");
    rerender(<WallFeed feed={feed} failed nowMs={NOW} />);
    expect(rows()).toEqual(["Line a"]);
    expect(screen.getByText("Reconnecting")).toBeInTheDocument();
    expect(document.querySelector("[data-feed-live-dot]")).toHaveClass("bg-muted-foreground");
    expect(document.querySelector("[data-wall-feed]")).toHaveAttribute("data-feed-state", "reconnecting");
  });

  it("an empty window says so, and a first read that failed never claims nothing happened", () => {
    const { rerender } = render(<WallFeed feed={payload([])} nowMs={NOW} />);
    expect(screen.getByText("Nothing new since last night")).toBeInTheDocument();
    rerender(<WallFeed feed={undefined} failed nowMs={NOW} />);
    expect(screen.queryByText("Nothing new since last night")).toBeNull();
    expect(screen.getByText("Reconnecting")).toBeInTheDocument();
  });

  it("never draws a partial row: a row the column would cut is hidden", () => {
    const rect = (bottom: number) => ({ bottom, top: bottom - 80, left: 0, right: 400, width: 400, height: 80, x: 0, y: bottom - 80, toJSON() {} }) as DOMRect;
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.tagName === "OL") return rect(300);
      const index = [...(this.parentElement?.children ?? [])].indexOf(this);
      return rect(100 * (index + 1) + (index === 2 ? 10 : 0));
    });
    render(<WallFeed feed={payload([item("a", 1), item("b", 2), item("c", 3), item("d", 4)])} nowMs={NOW} />);
    const all = screen.getAllByRole("listitem", { hidden: true });
    expect(all.map((row) => row.hasAttribute("data-feed-cut"))).toEqual([false, false, true, true]);
    expect(all[2]).toHaveClass("invisible");
    expect(all[2]).toHaveAttribute("aria-hidden", "true");
    spy.mockRestore();
  });

  // In one column (a portrait tablet, a phone) the feed lists the rows the TV
  // shows and no more, newest first. The TV's own column keeps fitting whole
  // rows by measure.
  it("in one column lists the TV's twelve newest rows and hides the rest", () => {
    const items = Array.from({ length: WALL_FEED_TV_ROWS + 5 }, (_, i) => item(`r${i}`, i + 1));
    render(<WallFeed feed={payload(items)} nowMs={NOW} />);
    const all = screen.getAllByRole("listitem", { hidden: true });
    expect(all).toHaveLength(WALL_FEED_TV_ROWS + 5);
    const past = all.filter((row) => row.hasAttribute("data-feed-past-tv"));
    expect(past.map((row) => within(row).getByText(/^Line /).textContent)).toEqual(items.slice(WALL_FEED_TV_ROWS).map((i) => `Line ${i.id}`));
    for (const row of past) expect(row).toHaveClass("stack:hidden");
    for (const row of all.slice(0, WALL_FEED_TV_ROWS)) expect(row).not.toHaveClass("stack:hidden");
  });
});

describe("feedClock", () => {
  it("reads today as a clock time and yesterday with its half of the day", () => {
    expect(feedClock(new Date(2026, 8, 22, 12, 24).getTime(), NOW)).toBe("12:24");
    expect(feedClock(new Date(2026, 8, 22, 9, 5).getTime(), NOW)).toBe("9:05");
    expect(feedClock(new Date(2026, 8, 21, 19, 40).getTime(), NOW)).toBe("7:40p");
    expect(feedClock(new Date(2026, 8, 21, 6, 40).getTime(), NOW)).toBe("6:40a");
  });
});

describe("a task line", () => {
  it("opens its task's page, and no other line is a link", () => {
    render(<WallFeed feed={payload([
      item("a", 5, { kind: "task-claimed", label: "Claimed", tone: "neutral", who: "codex", model: null, task: "mn-7" }),
      item("b", 9, { kind: "source-failed", label: "Source failed", tone: "error" }),
    ])} nowMs={NOW} />, { wrapper: MemoryRouter });
    const [task, other] = screen.getAllByRole("listitem");
    expect(within(task!).getByRole("link")).toHaveAttribute("href", "/tasks/mn-7");
    expect(within(task!).getByRole("link")).toHaveTextContent("Codex claimed Line a");
    expect(task!.querySelector("[data-feed-label]")).toHaveTextContent("Claimed · mn-7");
    expect(task!.querySelector("[data-feed-who] img")).toHaveAttribute("src", "/agents/openai.png");
    expect(within(other!).queryByRole("link")).toBeNull();
  });
});

describe("an agent's line", () => {
  it("names who closed it and the model by their display names, and the commit and link as chips", () => {
    render(<WallFeed feed={payload([
      item("a", 5, { text: "Fix the export button", who: "agent:Claude Code (ntasks)", model: "claude-opus-5.5", evidence: "Exports pass · 3f2a91c · lightbrief.example/briefs" }),
      // A service acting for an agent goes by the agent's name.
      item("b", 9, { kind: "task-claimed", label: "Claimed", tone: "neutral", text: "Restore the nightly report", who: "service:demo/codex", model: null }),
    ])} nowMs={NOW} />);
    const [closed, claimed] = screen.getAllByRole("listitem");
    expect(closed!.querySelector("[data-feed-who]")).toHaveTextContent(/^Claude Code$/);
    expect(closed!.querySelector("[data-feed-who]")).toHaveAttribute("title", "Claude Opus 5.5");
    expect(closed).toHaveTextContent("Claude Code closed Fix the export button");
    const evidence = closed!.querySelector("[data-feed-evidence]") as HTMLElement;
    expect([...evidence.children].map((chip) => chip.textContent)).toEqual(["3f2a91c", "lightbrief.example/briefs"]);
    expect(claimed).toHaveTextContent("Codex claimed Restore the nightly report");
    expect(claimed!.querySelector("[data-feed-evidence]")).toBeNull();
  });

  it("names who filed a new task with the agent's mark and the model; a filing that names nobody keeps the plus glyph", () => {
    const filed = { kind: "task-filed", label: "New task", tone: "neutral" } as const;
    render(<WallFeed feed={payload([
      item("a", 5, { ...filed, text: "Listings show opening hours", who: "claude", model: "Opus 5.5", evidence: null }),
      item("b", 9, { ...filed, text: "Listings show delivery prices" }),
    ])} nowMs={NOW} />);
    const [named, unnamed] = screen.getAllByRole("listitem");
    expect(named).toHaveTextContent("New task");
    expect(named).toHaveTextContent("Claude Code filed Listings show opening hours");
    expect(named!.querySelector("[data-feed-verb]")).toHaveTextContent("filed");
    expect(named!.querySelector("[data-feed-agent]")).toHaveAttribute("data-feed-agent", "anthropic");
    expect(named!.querySelector("[data-feed-badge]")).toHaveClass("bg-muted-foreground");
    expect(named!.querySelector("[data-feed-who]")).toHaveAttribute("title", "Claude Opus 5.5");
    expect(named!.querySelector("[data-feed-evidence]")).toBeNull();
    expect(unnamed!.querySelector("[data-feed-text]")).toHaveTextContent(/^Listings show delivery prices$/);
    expect(unnamed!.querySelector("[data-feed-who]")).toBeNull();
    expect(unnamed!.querySelector("[data-feed-agent]")).toBeNull();
    expect(unnamed!.querySelector("svg.lucide-plus")).not.toBeNull();
    expect(unnamed!.querySelector("[data-feed-evidence]")).toBeNull();
  });
});

describe("a close where nothing shipped", () => {
  it("is labelled with its resolution's word under the slashed circle, its verb in muted ink", () => {
    render(<WallFeed feed={payload([
      item("a", 5, { kind: "task-closed", label: "Won't do", tone: "neutral", text: "Drop the old ticker", who: "Dana", model: null, evidence: null }),
      item("b", 9, { text: "Fix the export button", who: "Dana", model: null, evidence: null }),
    ])} nowMs={NOW} />);
    const [notDone, done] = screen.getAllByRole("listitem");
    expect(notDone).toHaveTextContent("Won't do");
    expect(notDone!.querySelector("[data-feed-text]")).toHaveTextContent(/^Dana closed Drop the old ticker$/);
    expect(notDone!.querySelector("[data-feed-verb]")).toHaveClass("text-muted-foreground");
    expect(notDone!.querySelector("svg.lucide-circle-slash")).not.toBeNull();
    expect(done).toHaveTextContent("Task done");
    expect(done!.querySelector("[data-feed-verb]")).toHaveClass("text-healthy");
  });
});

describe("a person's pick", () => {
  it("reads as a claim line does, with the person's name, the option chosen and the task, under the list glyph", () => {
    render(<WallFeed feed={payload([
      item("a", 5, { kind: "task-chosen", label: "Chosen", tone: "info", text: "Pick the recipe card layout", who: "Dana", model: null,
        evidence: null, choice: "(b) Two columns" }),
    ])} nowMs={NOW} />);
    const [row] = screen.getAllByRole("listitem");
    expect(row).toHaveTextContent("Chosen");
    expect(row!.querySelector("[data-feed-text]")).toHaveTextContent(/^Dana chose \(b\) Two columns on Pick the recipe card layout$/);
    expect(row!.querySelector("[data-feed-who]")).toHaveTextContent("Dana");
    expect(row!.querySelector("[data-feed-verb]")).toHaveTextContent("chose");
    expect(row!.querySelector("[data-feed-choice]")).toHaveTextContent("(b) Two columns");
    expect(row!.querySelector("[data-feed-agent]")).toBeNull();
    expect(row!.querySelector("svg.lucide-list-checks")).not.toBeNull();
    expect(row!.querySelector("[data-feed-evidence]")).toBeNull();
  });
});

describe("a line's marks", () => {
  it("keeps System and suitable kind or agent icons for assetless events", () => {
    render(<WallFeed feed={payload([
      item("system", 1, { kind: "deployed", label: "Deployed", asset: null, site: "System" }),
      item("agent", 2, { asset: null, site: null, who: "codex", model: "GPT-6.1 Sol" }),
    ])} nowMs={NOW} />);
    const [system, agent] = screen.getAllByRole("listitem");
    expect(system!.querySelector("[data-feed-label]")).toHaveTextContent("Deployed · System");
    expect(system!.querySelector("svg.lucide-arrow-up")).not.toBeNull();
    expect(agent!.querySelector("[data-feed-who] [data-feed-agent]")).toHaveAttribute("data-feed-agent", "openai");
    expect(agent!.querySelector("[data-feed-who]")).toHaveAttribute("title", "GPT-6.1 Sol");
    expect(agent!.querySelector("[data-feed-evidence]")).toBeNull();
  });
  it("places known actor marks before the name and keeps event badges on each asset icon", () => {
    render(<WallFeed feed={payload([
      item("a", 5, { who: "claude", model: "Opus 5.5" }),
      item("b", 9, { kind: "task-claimed", label: "Claimed", tone: "neutral", who: "codex", model: null }),
      item("c", 12, { kind: "task-claimed", label: "Claimed", tone: "neutral", who: "dana", model: null }),
      item("d", 13, { who: "service:github", task: "mn-8" }),
    ])} nowMs={NOW} />, { wrapper: MemoryRouter });
    const [closed, claimed, person, github] = screen.getAllByRole("listitem");
    expect(closed!.querySelector("[data-feed-agent]")).toHaveAttribute("data-feed-agent", "anthropic");
    expect(closed!.querySelector("[data-feed-agent] img")).toHaveAttribute("src", "/agents/claude.svg");
    expect(closed!.querySelector("[data-feed-badge]")).toHaveClass("bg-healthy");
    expect(claimed!.querySelector("[data-feed-agent]")).toHaveAttribute("data-feed-agent", "openai");
    expect(claimed!.querySelector("[data-feed-badge]")).toHaveClass("bg-muted-foreground");
    expect(person!.querySelector("[data-feed-agent]")).toBeNull();
    expect(person!.querySelector("[data-feed-badge]")).not.toBeNull();
    expect(person).toHaveTextContent("dana claimed Line c");
    expect(github!.querySelector("[data-feed-who] img")).toHaveAttribute("src", "/agents/github.svg");
    expect(github!.querySelector("[data-feed-text]")).toHaveTextContent("GitHub closed Line d");
    expect(github!.querySelector("[data-feed-label]")).toHaveTextContent("Task done · mn-8");
  });

  it("uses the asset favicon as primary identity with an accessible name, and none on a portfolio-wide line", () => {
    render(<WallFeed feed={payload([item("a", 5), item("b", 9, { asset: null, site: null })])} nowMs={NOW} />);
    const [site, portfolio] = screen.getAllByRole("listitem");
    const mark = within(site!).getByRole("img", { name: "Recipes" });
    expect(mark.querySelector("[data-property-favicon]")).toHaveAttribute("data-property-favicon", "recipes.example.com");
    expect(mark).toHaveAttribute("title", "Recipes");
    expect(site!.querySelector("[data-feed-label] [data-property-favicon]")).toBeNull();
    expect(portfolio!.querySelector("[data-property-favicon]")).toBeNull();
  });

  it("draws an asset's dark icon from its card, because the Wall is dark on a light desk too", () => {
    // The TV layout editor's preview draws the Wall inside a light desk.
    document.documentElement.classList.add("light");
    try {
      const icons = new Map([[
        "recipes.example.com",
        { light: "https://recipes.example.com/icon.png", dark: "https://recipes.example.com/icon-dark.png", readAt: new Date(NOW).toISOString(), outcome: "read" as const },
      ]]);
      render(<WallFeed feed={payload([item("a", 5), item("b", 9, { asset: "other.example.com", site: "Other" })])} nowMs={NOW} icons={icons} />);
      const [declared, plain] = screen.getAllByRole("listitem");
      expect(declared!.querySelector("[data-property-favicon] img")).toHaveAttribute("src", "https://recipes.example.com/icon-dark.png");
      expect(plain!.querySelector("[data-property-favicon] img")).toHaveAttribute("src", "https://other.example.com/favicon.ico");
    } finally {
      document.documentElement.classList.remove("light");
    }
  });
});

describe("a failure's line", () => {
  it("spells out its site, one or several, and turns to its recovery's word and tone once over", () => {
    render(<WallFeed feed={payload([
      item("a", 5, { kind: "source-failed", label: "Source failed", tone: "error", asset: "alpha.example.com", site: "Alpha" }),
      item("b", 9, { kind: "source-failed", label: "Source failed", tone: "error", asset: null, site: "Alpha and Beta" }),
      item("c", 12, { kind: "job-failed", label: "Recovered", tone: "healthy", recovered: true, asset: "beta.example.com", site: "Beta" }),
    ])} nowMs={NOW} />);
    const labels = screen.getAllByRole("listitem").map((row) => row.querySelector("[data-feed-label]")!);
    expect(labels.map((label) => label.textContent)).toEqual(["Source failed · Alpha", "Source failed · Alpha and Beta", "Recovered · Beta"]);
    expect(labels[2]!.firstElementChild).toHaveClass("text-healthy");
  });
});
