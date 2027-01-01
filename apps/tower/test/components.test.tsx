import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "./render";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";
import type {
  ExecutiveInsight,
  FlagRecord,
  ExecutiveSnapshot,
  HandoffTask,
  SerpPanelQuery,
  SerpPanelSnapshot,
} from "@shared/asset-detail";
import { serpPanelScoreboard } from "@shared/asset-detail";
import { findingBasis, recommendationValidity } from "@shared/recommendation-validity";
import type { AttentionItem } from "@shared/wall";
import type { SourceReading } from "@shared/connection-status";
import { AgeBadge } from "@/components/AgeBadge";
import { AlertList, AlertRow } from "@/components/AlertRow";
import { AiOverviewGlyphs } from "@/components/AiOverviewGlyphs";
import { DataSourceIcons } from "@/components/DataSourceIcons";
import { alertTaskHandoff, isGrouped, memberNames } from "@/lib/attention";
import { DeltaChip, performanceTone } from "@/components/DeltaChip";
import { ExecutiveFindingsList as FindingsList, useFindingDecisions, type FindingDecisionWriter } from "@/components/ExecutiveFindingsList";
import { AppToaster } from "@/lib/toaster";
import {
  ExecutiveInsightRow,
  executiveInsightMarkdown,
  findingTaskHandoff,
} from "@/components/ExecutiveInsightRow";
import { taskHandoffPrefill } from "@/lib/task-handoff";
import { OwnerChip } from "@/components/OwnerChip";
import {
  PropertyFavicon,
  propertyFaviconUrl,
  demoFaviconUrl,
} from "@/components/PropertyFavicon";
import { ProgressRing } from "@/components/ProgressRing";
import { SegmentBar } from "@/components/SegmentBar";
import { SerpPanelBoard } from "@/components/SerpPanelBoard";
import { ScheduledLanesPanel } from "@/components/ScheduledLanes";
import { SeverityDot } from "@/components/SeverityDot";
import { StateChip } from "@/components/StateChip";
import { Tabs, type TabSpec } from "@/components/Tabs";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { COPY_FLASH_MS } from "@/hooks/useCopyFlash";
import { copyText } from "@/lib/clipboard";

vi.mock("@/hooks/useTaskSource", () => import("./task-source-mock"));

/**
 * Every render goes through a `QueryClient`: the finding rows embed
 * `FileTaskButton`, which asks the task lane whether this build may
 * write. Nothing answers in jsdom, so the button renders read-only throughout;
 * filing itself is exercised in `test/task-composer.test.tsx`.
 */
function render(ui: ReactNode, options?: Parameters<typeof rtlRender>[1]) {
  const client = new QueryClient();
  const wrap = (node: ReactNode) => (
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
  // `options` passes straight through, so a `{ wrapper: MemoryRouter }` wraps
  // this provider rather than the bare component.
  const result = rtlRender(wrap(ui), options);
  return {
    ...result,
    rerender: (next: ReactNode) => result.rerender(wrap(next)),
  };
}

/** The list on its own, holding its decisions as Overview holds them for it. */
function ExecutiveFindingsList({ recordedDecisions = [], onDecide = async () => {}, ...props }: Omit<Parameters<typeof FindingsList>[0], "decisions"> & {
  recordedDecisions?: Parameters<typeof useFindingDecisions>[0];
  onDecide?: FindingDecisionWriter;
}) {
  return <FindingsList {...props} decisions={useFindingDecisions(recordedDecisions, onDecide)} />;
}

const NOW = Date.parse("2026-07-05T12:00:00.000Z");
const HOUR = 3_600_000;
const hoursAgo = (h: number) => new Date(NOW - h * HOUR).toISOString();

describe("copyText LAN fallback", () => {
  it("copies through a temporary selected textarea outside a secure context", async () => {
    const originalClipboard = navigator.clipboard;
    const secureContextDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "isSecureContext",
    );
    const execCommandDescriptor = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    const writeText = vi.fn();
    const execCommand = vi.fn(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(
        "textarea[data-clipboard-fallback]",
      );
      expect(textarea?.value).toBe("agent-ready Markdown");
      return true;
    });

    Object.defineProperty(window, "isSecureContext", {
      configurable: true,
      value: false,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });

    try {
      await copyText("agent-ready Markdown");

      expect(writeText).not.toHaveBeenCalled();
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(
        document.querySelector("textarea[data-clipboard-fallback]"),
      ).toBeNull();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
      if (secureContextDescriptor) {
        Object.defineProperty(
          window,
          "isSecureContext",
          secureContextDescriptor,
        );
      } else {
        Reflect.deleteProperty(window, "isSecureContext");
      }
      if (execCommandDescriptor) {
        Object.defineProperty(
          document,
          "execCommand",
          execCommandDescriptor,
        );
      } else {
        Reflect.deleteProperty(document, "execCommand");
      }
    }
  });
});

describe("PropertyFavicon source routing", () => {
  it("asks every asset for its own favicon, with no asset singled out", () => {
    // The Tower ships no icon for any particular site; a site without one
    // draws its initial.
    for (const domain of ["example.com", "shop.example.org", "fin.example"]) {
      expect(propertyFaviconUrl(domain)).toBe(`https://${domain}/favicon.ico`);
    }
  });

  it("serves a demo asset's icon from the Tower's own origin", () => {
    expect(demoFaviconUrl("lightbrief.example", "dark")).toBe("/demo/favicons/lightbrief.example.svg");
    expect(demoFaviconUrl("a/b", "light")).toBe("/demo/favicons/a%2Fb.svg");
    expect(demoFaviconUrl("os-0123456789abcdef", "light")).toBe("/brand/notice-icon-32.png");
    expect(demoFaviconUrl("os-0123456789abcdef", "dark")).toBe("/brand/notice-icon-32-dark.png");
  });

  it("renders the raw icon without badge chrome and falls back to a letter", () => {
    const { container } = render(
      <PropertyFavicon domain="missing.invalid" displayName="Missing" />,
    );
    const root = container.querySelector("[data-property-favicon]")!;
    expect(root.className).not.toMatch(/rounded|bg-/u);
    // The initial is drawn while the icon loads and stays when it fails;
    // it is never text, so the name beside it reads alone.
    expect(root.querySelector("[data-initial]")?.getAttribute("data-initial")).toBe("M");
    fireEvent.error(root.querySelector("img")!);
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector("[data-initial]")?.getAttribute("data-initial")).toBe("M");
    expect(root.textContent).toBe("");
  });

  it("puts only the initial on a tile; a loaded icon is drawn bare", () => {
    const { container } = render(
      <PropertyFavicon domain="example.com" displayName="Example" />,
    );
    const root = container.querySelector("[data-property-favicon]")!;
    expect(root.querySelector("[data-initial]")).toHaveClass("bg-muted");
    fireEvent.load(root.querySelector("img")!);
    expect(root.querySelector("[data-initial]")).toBeNull();
    expect(root.querySelector("img")).not.toHaveClass("opacity-0");
    expect(root.querySelector(".bg-muted")).toBeNull();
  });
});

describe("SeverityDot severity → token mapping", () => {
  it("maps error to the error token", () => {
    const { getByRole } = render(<SeverityDot severity="error" />);
    expect(getByRole("img", { name: "Error" }).className).toContain("text-error");
  });

  // Error, warning and healthy are shapes, so the state reads without the
  // colour and without the hover title; the count stays the accessible name.
  it("draws error, warning and healthy as three different shapes, the count as its name", () => {
    const { container, getByRole } = render(<>
      <SeverityDot severity="error" title="2 open error alerts" />
      <SeverityDot severity="warn" title="1 open warning alert" />
      <SeverityDot severity={null} healthy />
    </>);
    const marks = [...container.querySelectorAll("[data-severity-mark]")];
    expect(marks.map((mark) => mark.getAttribute("data-severity-mark"))).toEqual(["error", "warn", "healthy"]);
    const shapes = marks.map((mark) => mark.querySelector("svg")!.getAttribute("class"));
    expect(new Set(shapes).size).toBe(3);
    expect(shapes[0]).toContain("lucide-circle-alert");
    expect(shapes[1]).toContain("lucide-triangle-alert");
    expect(shapes[2]).toContain("lucide-circle-check");
    expect(getByRole("img", { name: "2 open error alerts" })).toBe(marks[0]);
  });

  it("is neutral when there are no open flags", () => {
    const { getByRole } = render(<SeverityDot severity={null} />);
    expect(getByRole("img", { name: "No open alerts" }).className).toContain(
      "bg-muted-foreground/40",
    );
  });

  it("is green when current health evidence has no open warning or error", () => {
    const { getByRole } = render(<SeverityDot severity="info" healthy />);
    const dot = getByRole("img", { name: "Healthy — no open warnings or errors" });
    expect(dot.className).toContain("text-healthy");
  });

  it("keeps an active warning above the healthy state", () => {
    const { getByRole } = render(<SeverityDot severity="warn" healthy />);
    expect(getByRole("img", { name: "Warn" }).className).toContain("text-warn");
  });

  it("uses the reserved emerald for milestone kind", () => {
    const { getByRole } = render(<SeverityDot severity="info" milestone />);
    expect(getByRole("img", { name: "Milestone" }).className).toContain("bg-milestone");
  });
});

describe("ScheduledLanesPanel — silence and failure are visible states", () => {
  it("puts a failed latest firing first with its human label and age", () => {
    const { container } = render(
      <ScheduledLanesPanel
        lanes={[
          { job: "beads-snapshot", outcome: "ran", startedAt: hoursAgo(1), lastRanAt: hoursAgo(1), failedRuns: 0, failingSince: null },
          { job: "backup", outcome: "failed", startedAt: hoursAgo(2), lastRanAt: null, failedRuns: 1, failingSince: hoursAgo(2) },
        ]}
        nowMs={NOW}
      />,
      { wrapper: MemoryRouter },
    );
    const rows = container.querySelectorAll("[data-scheduled-lane]");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("data-scheduled-lane", "backup");
    expect(rows[0]).toHaveAttribute("data-outcome", "failed");
    expect(rows[0]?.textContent).toContain("Backups");
    expect(rows[0]?.textContent).toContain("failed");
    expect(rows[0]?.textContent).toContain("2h ago");
  });

  it("calls an empty record unknown instead of healthy", () => {
    const { container } = render(
      <ScheduledLanesPanel lanes={[]} nowMs={NOW} />,
      { wrapper: MemoryRouter },
    );
    expect(container.textContent).toContain("Scheduled runs not yet recorded");
    const empty = container.querySelector("[data-scheduled-empty]");
    expect(empty).toHaveAttribute("data-lane-posture", "unknown");
    expect(empty?.querySelector("svg.text-warn")).not.toBeNull();
    expect(container.querySelector("[data-scheduled-lane]")).toBeNull();
  });

  it("puts the oldest successful firing first and marks global silence", () => {
    const { container } = render(
      <ScheduledLanesPanel
        lanes={[
          { job: "beads-snapshot", outcome: "ran", startedAt: hoursAgo(27), lastRanAt: hoursAgo(27), failedRuns: 0, failingSince: null },
          { job: "backup", outcome: "ran", startedAt: hoursAgo(28), lastRanAt: hoursAgo(28), failedRuns: 0, failingSince: null },
        ]}
        nowMs={NOW}
      />,
      { wrapper: MemoryRouter },
    );
    const rows = container.querySelectorAll("[data-scheduled-lane]");
    expect(rows[0]).toHaveAttribute("data-scheduled-lane", "backup");
    expect(rows[0]).toHaveAttribute("data-lane-posture", "silent");
    expect(rows[1]).toHaveAttribute("data-lane-posture", "silent");
  });
});

const insightFixture: ExecutiveInsight = {
  key: "search-opportunity",
  kind: "recommendation",
  title: "Expand pages already earning search demand",
  summary: "Several pages earn impressions but capture few clicks.",
  whyItMatters: "Improving these pages can grow qualified discovery.",
  primary: { value: "1,003", label: "Captured impressions" },
  confidence: "high",
  windowStart: "2026-05-01",
  windowEnd: "2026-07-29",
  evidence: [
    {
      label: "High-impression pages",
      value: "12",
      detail: "Pages with at least 50 impressions and below-median CTR.",
    },
  ],
  sources: ["gsc/search-analytics", "bing-webmaster/query-stats"],
  caveat: "Search demand does not prove that every page merits expansion.",
};

describe("ExecutiveInsightRow ranked interaction and Markdown handoff", () => {
  it("serializes the complete decision and evidence contract", () => {
    const markdown = executiveInsightMarkdown(
      insightFixture,
      "meadow.example",
    );

    expect(markdown).toContain(
      "# Recommendation: Expand pages already earning search demand",
    );
    expect(markdown).toContain("- **Product:** `meadow.example`");
    expect(markdown).toContain("- **Captured impressions:** 1,003");
    expect(markdown).toContain("- **High-impression pages:** 12");
    expect(markdown).toContain(
      "  - Pages with at least 50 impressions and below-median CTR.",
    );
    expect(markdown).toContain(
      "- **Evidence window:** 2026-05-01 to 2026-07-29",
    );
    expect(markdown).toContain(
      "- **Sources:** `gsc/search-analytics`, `bing-webmaster/query-stats`",
    );
    expect(markdown).toContain(
      "Search demand does not prove that every page merits expansion.",
    );
  });

  // The "Copied" confirmation clears itself in real time, so the clock is faked.
  it("copies the exact Markdown and exposes completion without hiding context", async () => {
    vi.useFakeTimers();
    const originalClipboard = navigator.clipboard;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    try {
      const { getByRole, getByText } = render(
        <ExecutiveInsightRow
          insight={insightFixture}
          asset="meadow.example"
          rank={1}
        />,
      );
      fireEvent.click(getByText("Expand pages already earning search demand").closest("summary")!);
      fireEvent.click(getByRole("button", { name: "Copy Markdown" }));

      await act(async () => {});
      expect(writeText).toHaveBeenCalledWith(
        executiveInsightMarkdown(insightFixture, "meadow.example", recommendationValidity(findingBasis(insightFixture), null, Date.now(), false)),
      );
      expect(getByRole("button", { name: "Copied" })).toBeTruthy();
      expect(
        getByText("Evidence & limits · 1 fact · 2 sources"),
      ).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(COPY_FLASH_MS);
      });
      expect(getByRole("button", { name: "Copy Markdown" })).toBeTruthy();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
      vi.useRealTimers();
    }
  });

  it("offers File task beside Copy Markdown, and none without an asset", () => {
    const withAsset = render(
      <ExecutiveInsightRow insight={insightFixture} asset="meadow.example" rank={1} />,
    ).container;
    fireEvent.click(withAsset.querySelector("summary")!);
    expect(
      within(withAsset).getByRole("button", {
        name: "File task for Expand pages already earning search demand",
      }),
    ).toBeInTheDocument();

    const withoutAsset = render(
      <ExecutiveInsightRow insight={insightFixture} rank={1} />,
    ).container;
    fireEvent.click(withoutAsset.querySelector("summary")!);
    expect(
      within(withoutAsset).queryByRole("button", { name: /^File task/ }),
    ).toBeNull();
  });

  it("offers File task on the closed row until the finding is filed", () => {
    const client = new QueryClient();
    client.setQueryData(["tasks-live"], { live: true, reason: null });
    const { container } = rtlRender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ExecutiveInsightRow insight={insightFixture} asset="meadow.example" rank={1} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(within(container).getByRole("button", { name: "File task for Expand pages already earning search demand" }));
    expect(details.open).toBe(false);
    const composer = within(screen.getByRole("dialog", { name: "File a task" }));
    expect((composer.getByLabelText("Title") as HTMLInputElement).value).toBe("Expand pages already earning search demand");
    expect((composer.getByLabelText("Description") as HTMLTextAreaElement).value).toContain("Captured impressions: 1,003");
    fireEvent.click(composer.getByRole("button", { name: "Cancel" }));

    const filed = render(
      <MemoryRouter>
        <ExecutiveInsightRow
          insight={insightFixture}
          asset="meadow.example"
          rank={1}
          handoff={{ taskId: "md-9k1", status: "open", kind: "finding", key: "search-opportunity", closedAt: null }}
        />
      </MemoryRouter>,
    ).container;
    expect(within(filed.querySelector("summary")!).queryByRole("button", { name: /^File task/ })).toBeNull();
  });

  it("exposes compact mark and dismiss controls without conflating them with alert resolution", () => {
    const onToggleMarked = vi.fn();
    const onDismiss = vi.fn();
    const { getByRole } = render(
      <ExecutiveInsightRow
        insight={insightFixture}
        rank={2}
        onToggleMarked={onToggleMarked}
        onDismiss={onDismiss}
      />,
    );

    fireEvent.click(getByRole("article").querySelector("summary")!);
    fireEvent.click(getByRole("button", { name: "Mark" }));
    fireEvent.click(getByRole("button", { name: "Dismiss" }));

    expect(onToggleMarked).toHaveBeenCalledOnce();
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(getByRole("article").getAttribute("data-insight-kind")).toBe(
      "recommendation",
    );
    expect(getByRole("article")).toHaveAttribute(
      "data-insight-tone",
      "recommendation",
    );
    expect(getByRole("article").className).toContain("border-l-warn");
    expect(getByRole("article").textContent).toContain("Why it matters:");
  });
});

/** An agent acts on the copied section, so a finding's own text must stay data
 * inside it. */
describe("the task handoff command", () => {
  const markdownOf = (overrides: Partial<ExecutiveInsight>, asset = "meadow.example") =>
    executiveInsightMarkdown({ ...insightFixture, ...overrides }, asset);
  const taskOf = (markdown: string) => JSON.parse(markdown.match(/`{3,}json\n([\s\S]*?)\n`{3,}/)![1]!);
  const metadataOf = (markdown: string) => taskOf(markdown).metadata;

  it("keeps shell metacharacters as JSON data", () => {
    const hostile = 'best "protein" powder, `whoami` $(id); rm -rf ~ — cheap\'s';
    const markdown = markdownOf({ title: hostile, key: hostile });
    expect(taskOf(markdown).title).toBe(hostile);
    expect(taskOf(markdown).labels).toContain("key:best-protein-powder-whoami-id-rm-rf-cheap-s");
    expect(metadataOf(markdown).noticeos_key).toBe(hostile);
  });

  it("omits filing when a key contains control or format characters", () => {
    expect(markdownOf({ key: "chia\n  pudding\u202erm -rf ~" })).not.toContain("## File this task");
  });

  it("opens a fence the title's own backticks cannot escape", () => {
    const markdown = markdownOf({ title: "how to write ``` in markdown" });

    expect(markdown).toContain("````json");
    expect(markdown).toContain("\n````\n");
  });

  it("refuses to name a repo for something that is not an asset id", () => {
    expect(markdownOf({}, "")).not.toContain("## File this task");
    expect(markdownOf({}, "not an id; rm -rf ~")).not.toContain("## File this task");
  });

  it("files a finding under its card key, which is also its rule id", () => {
    const markdown = executiveInsightMarkdown(insightFixture, "meadow.example");

    expect(markdown).toContain("## File this task");
    expect(taskOf(markdown)).toMatchObject({
      title: "Expand pages already earning search demand", priority: 2,
      labels: ["noticeos-handoff", "asset:meadow.example", "rule:search-opportunity", "key:search-opportunity"],
      metadata: { noticeos_source: "noticeos-handoff", noticeos_asset: "meadow.example", noticeos_kind: "finding",
        noticeos_rule: "search-opportunity", noticeos_key: "search-opportunity" },
    });
    expect(taskOf(markdown).description).toContain("Recommendation on meadow.example. Captured impressions: 1,003.");
    expect(markdown.split("## File this task")[1]).not.toContain("Several pages earn impressions");
  });

  it("carries the finding's page as an evidence link, kept whole beside the clipped summary", () => {
    const prefill = taskHandoffPrefill(
      findingTaskHandoff(insightFixture, "meadow.example", undefined, "http://tower.local:5173/assets/meadow.example"),
    )!;
    expect(prefill.title).toBe("Expand pages already earning search demand");
    expect(prefill.description).toContain(
      "High-impression pages: 12. Evidence: http://tower.local:5173/assets/meadow.example Window: 2026-05-01",
    );
    expect(
      taskHandoffPrefill(findingTaskHandoff(insightFixture, "meadow.example", undefined, "javascript:alert(1)"))!.description,
    ).not.toContain("Evidence:");
  });

  it("ranks a warning above the context it sits next to", () => {
    expect(
      executiveInsightMarkdown(
        { ...insightFixture, kind: "warning" },
        "meadow.example",
      ),
    ).toContain('"priority": 1');
    expect(
      executiveInsightMarkdown(
        { ...insightFixture, kind: "insight" },
        "meadow.example",
      ),
    ).toContain('"priority": 3');
  });

  it("omits the section for a vintage finding or an unattributed one", () => {
    expect(
      executiveInsightMarkdown({ ...insightFixture, key: "" }, "meadow.example"),
    ).not.toContain("## File this task");
    expect(executiveInsightMarkdown(insightFixture)).not.toContain("bd create");
    expect(executiveInsightMarkdown(insightFixture)).toContain("## Limitation");
  });
});

describe("ExecutiveFindingsList decisions live in the OS", () => {
  const second: ExecutiveInsight = {
    ...insightFixture,
    key: "traffic-warning",
    kind: "warning",
    title: "Organic clicks fell against a stable baseline",
  };
  const snapshot: ExecutiveSnapshot = {
    schemaVersion: 1,
    asset: "meadow.example",
    generatedAt: "2026-07-29T06:00:00.000Z",
    windowStart: "2026-05-01",
    windowEnd: "2026-07-29",
    sourceArchiveCount: 12,
    items: [insightFixture, second],
    suppressedItems: [],
    searchQueries: null,
    searchPages: null,
    productUse: null,
    searchIntelligence: null,
    serpPanel: null,
    methodology: ["Derived from archived GA4/GSC reports."],
  };

  it("starts as one focused decision plus a compact, fully identified queue", async () => {
    const { container } = render(
      <ExecutiveFindingsList
        snapshot={snapshot}
        handoffTasks={[
          {
            kind: "finding",
            key: "search-opportunity",
            taskId: "md-ux1",
            status: "open",
            closedAt: null,
          },
        ]}
        onWatch={vi.fn()}
      />,
      { wrapper: MemoryRouter },
    );

    const rows = [...container.querySelectorAll("article")];
    const disclosures = rows.map(
      (row) => row.querySelector(":scope > details") as HTMLDetailsElement,
    );
    expect(disclosures).toHaveLength(2);
    expect(disclosures[0]!.open).toBe(true);
    expect(disclosures[1]!.open).toBe(false);
    expect(disclosures[0]!.getAttribute("name")).toBe(
      "current-findings-meadow.example",
    );
    expect(disclosures[1]!.getAttribute("name")).toBe(
      "current-findings-meadow.example",
    );

    const groups = [...container.querySelectorAll<HTMLElement>("[data-finding-group]")];
    expect(groups.map((group) => group.dataset.findingGroup)).toEqual(["warning", "recommendation"]);
    expect(groups[1]!.querySelector("h3")?.textContent).toBe("Recommendation1");
    expect(groups[1]!.contains(rows[1]!)).toBe(true);
    const closedSummary = disclosures[1]!.querySelector("summary")!;
    expect(closedSummary.tagName).toBe("SUMMARY");
    expect(closedSummary.textContent).not.toContain("Recommendation");
    expect(closedSummary.textContent).toContain("Priority 2");
    expect(closedSummary.textContent).toContain(
      "Expand pages already earning search demand",
    );
    expect(closedSummary.textContent).toContain("1,003");
    expect(closedSummary.textContent).toContain("high confidence");
    expect(closedSummary.textContent).toContain("md-ux1");

    fireEvent.click(closedSummary);
    await waitFor(() => expect(disclosures[1]!.open).toBe(true));
    expect(rows[1]!.textContent).toContain(
      "Several pages earn impressions but capture few clicks.",
    );
    expect(rows[1]!.textContent).toContain(
      "Improving these pages can grow qualified discovery.",
    );
    expect(rows[1]!.textContent).toContain("Copy Markdown");
    expect(rows[1]!.textContent).toContain("Watch outcome");
    expect(rows[1]!.textContent).toContain(
      "Evidence & limits · 1 fact · 2 sources",
    );
  });

  it("answers a dismissal with Undo instead of a reversibility sentence", async () => {
    const onDecide = vi.fn().mockResolvedValue(undefined);
    const { container, getAllByRole } = render(
      <>
        <AppToaster />
        <ExecutiveFindingsList snapshot={snapshot} onDecide={onDecide} />
      </>,
    );

    fireEvent.click(getAllByRole("button", { name: "Dismiss" })[0]!);
    expect(onDecide).toHaveBeenLastCalledWith("traffic-warning", "dismissed");
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(onDecide).toHaveBeenLastCalledWith("traffic-warning", null);
    await waitFor(() =>
      expect(container.querySelectorAll("[data-insight-dismissed]")).toHaveLength(0),
    );
    expect(getAllByRole("button", { name: "Dismiss" })).toHaveLength(2);
  });

  it("puts a mark back when its dismissal is undone, and stays dismissed when that does not save", async () => {
    const onDecide = vi.fn().mockResolvedValue(undefined);
    toast.dismiss();
    const { container, getAllByRole, getByRole } = render(
      <>
        <AppToaster />
        <ExecutiveFindingsList snapshot={snapshot} onDecide={onDecide} />
      </>,
    );
    fireEvent.click(getAllByRole("button", { name: "Mark" })[0]!);
    fireEvent.click(getAllByRole("button", { name: "Dismiss" })[0]!);
    // It is sent once the mark is saved.
    await waitFor(() => expect(onDecide).toHaveBeenLastCalledWith("traffic-warning", "dismissed"));
    onDecide.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(onDecide).toHaveBeenLastCalledWith("traffic-warning", "marked");
    expect(container.querySelector("[data-insight-marked]")).toBeInTheDocument();
    await waitFor(() => expect(getByRole("button", { name: "Review 1 dismissed" })).toBeInTheDocument());
  });

  it("writes mark, dismiss, and restore through the decisions API", async () => {
    const onDecide = vi.fn().mockResolvedValue(undefined);
    const { getAllByRole, getByRole, container } = render(
      <ExecutiveFindingsList snapshot={snapshot} onDecide={onDecide} />,
    );

    fireEvent.click(getAllByRole("button", { name: "Mark" })[0]!);
    expect(onDecide).toHaveBeenLastCalledWith("traffic-warning", "marked");
    await waitFor(() =>
      expect(
        container.querySelector("[data-insight-marked]"),
      ).toBeInTheDocument(),
    );

    fireEvent.click(getAllByRole("button", { name: "Dismiss" })[0]!);
    expect(onDecide).toHaveBeenLastCalledWith("traffic-warning", "dismissed");

    fireEvent.click(await waitFor(() => getByRole("button", { name: /Review 1 dismissed/ })));
    fireEvent.click(getByRole("button", { name: "Restore" }));
    expect(onDecide).toHaveBeenLastCalledWith("traffic-warning", null);
  });

  it("renders the stored decisions", () => {
    const { container, getByRole } = render(
      <ExecutiveFindingsList
        snapshot={snapshot}
        recordedDecisions={[
          {
            kind: "finding",
            key: "traffic-warning",
            status: "dismissed",
            decidedAt: "2026-07-28T06:00:00.000Z",
            updatedAt: "2026-07-28T06:00:00.000Z",
          },
        ]}
        onDecide={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(getByRole("button", { name: /Review 1 dismissed/ })).toBeTruthy();
    expect(container.querySelectorAll("[data-insight-kind]")).toHaveLength(1);
  });

  it("rolls a dismissal back when the write fails", async () => {
    const onDecide = vi.fn().mockRejectedValue(new Error("offline"));
    const { getAllByRole, queryByRole } = render(
      <ExecutiveFindingsList snapshot={snapshot} onDecide={onDecide} />,
    );

    fireEvent.click(getAllByRole("button", { name: "Dismiss" })[0]!);
    await waitFor(() =>
      expect(queryByRole("button", { name: /Review 1 dismissed/ })).toBeNull(),
    );
    expect(getAllByRole("button", { name: "Dismiss" })).toHaveLength(2);
  });

  it("lifts this browser's old preferences into the OS exactly once", async () => {
    const onDecide = vi.fn().mockResolvedValue(undefined);
    window.localStorage.setItem(
      "noticeos:property-findings:meadow.example",
      JSON.stringify({
        marked: ["search-opportunity"],
        dismissed: ["traffic-warning"],
      }),
    );

    render(<ExecutiveFindingsList snapshot={snapshot} onDecide={onDecide} />);

    await waitFor(() => expect(onDecide).toHaveBeenCalledTimes(2));
    expect(onDecide).toHaveBeenCalledWith("search-opportunity", "marked");
    expect(onDecide).toHaveBeenCalledWith("traffic-warning", "dismissed");
    await waitFor(() =>
      expect(
        window.localStorage.getItem("noticeos:property-findings:meadow.example"),
      ).toBeNull(),
    );
  });

  it("never re-lifts old preferences over decisions the OS already holds", async () => {
    const onDecide = vi.fn().mockResolvedValue(undefined);
    window.localStorage.setItem(
      "noticeos:property-findings:meadow.example",
      JSON.stringify({ marked: ["search-opportunity"], dismissed: [] }),
    );

    render(
      <ExecutiveFindingsList
        snapshot={snapshot}
        recordedDecisions={[
          {
            kind: "finding",
            key: "traffic-warning",
            status: "dismissed",
            decidedAt: "2026-07-28T06:00:00.000Z",
            updatedAt: "2026-07-28T06:00:00.000Z",
          },
        ]}
        onDecide={onDecide}
      />,
    );

    await waitFor(() => expect(onDecide).not.toHaveBeenCalled());
  });

  // The join is the handoff's own `noticeos_key`, carried in the task's
  // metadata and photographed into the task snapshot.
  describe("a finding shows the task somebody filed from it", () => {
    const filed = (over: Partial<HandoffTask> = {}): HandoffTask => ({
      kind: "finding",
      key: "traffic-warning",
      taskId: "md-1w2",
      status: "open",
      closedAt: null,
      ...over,
    });

    it("marks an open task with its id, quietly enough not to rival the severity", () => {
      const { container } = render(
        <ExecutiveFindingsList snapshot={snapshot} handoffTasks={[filed()]} />,
        { wrapper: MemoryRouter },
      );

      const marker = container.querySelector('[data-handoff-task="open"]')!;
      expect(marker).toBeInTheDocument();
      expect(marker.textContent).toContain("md-1w2");
      expect(marker.tagName).toBe("A");
      expect(marker).toHaveAttribute("href", "/tasks/md-1w2");
      expect(marker.className).toContain("bg-muted");
      expect(marker.className).not.toMatch(/text-(error|warn|info|ok)/);
      const rows = [...container.querySelectorAll("article")];
      expect(rows.find((r) => r.getAttribute("data-insight-filed") === "open")!.textContent)
        .toContain("Organic clicks fell against a stable baseline");
      expect(rows.filter((r) => r.hasAttribute("data-insight-filed"))).toHaveLength(1);
    });

    it("records closure without claiming shipment or resolution", () => {
      const { container } = render(
        <ExecutiveFindingsList
          snapshot={snapshot}
          handoffTasks={[filed({ status: "closed", closedAt: "2026-07-28T09:00:00.000Z" })]}
        />,
        { wrapper: MemoryRouter },
      );

      const marker = container.querySelector('[data-handoff-task="closed"]')!;
      expect(marker).toBeInTheDocument();
      expect(marker.textContent).toContain("md-1w2");
      expect(marker.getAttribute("title")).toContain("not proof of shipment or outcome");
      expect(marker.className).not.toContain("text-ok");
      expect(container.querySelectorAll("article")).toHaveLength(2);
      expect(container.querySelector("[data-insight-dismissed]")).toBeNull();
    });

    it("leaves an unfiled finding with no trace of the register", () => {
      const { container } = render(
        <ExecutiveFindingsList
          snapshot={snapshot}
          handoffTasks={[filed({ key: "search-opportunity" })]}
        />,
        { wrapper: MemoryRouter },
      );

      const rows = [...container.querySelectorAll("article")];
      const untouched = rows.find(
        (r) => r.textContent?.includes("Organic clicks fell against a stable baseline"),
      )!;
      expect(untouched.querySelector("[data-handoff-task]")).toBeNull();
      expect(untouched.hasAttribute("data-insight-filed")).toBe(false);
    });

    it("renders nothing at all when the register could not be asked", () => {
      // `null` is a snapshot the poller never wrote this field into, an asset
      // that is not a spoke, or a `bd` that failed, never "nothing is filed".
      const { container } = render(
        <ExecutiveFindingsList snapshot={snapshot} handoffTasks={null} />,
      );

      expect(container.querySelector("[data-handoff-task]")).toBeNull();
    });

    it("shows each of two findings about one search its own task", () => {
      const scope = { query: "weekly meal plan" };
      const items = snapshot.items.map((item) => ({ ...item, scope }));
      const task = (rule: string, taskId: string) => filed({ kind: "query", key: scope.query, rule, taskId });
      const { container } = render(
        <ExecutiveFindingsList
          snapshot={{ ...snapshot, items }}
          handoffTasks={items.map((item, index) => task(item.key, `md-${index}`))}
        />,
        { wrapper: MemoryRouter },
      );

      for (const [index, item] of items.entries()) {
        const row = [...container.querySelectorAll("article")].find((article) => article.textContent?.includes(item.title))!;
        expect([...row.querySelectorAll("[data-handoff-task]")].map((marker) => marker.textContent)).toEqual([expect.stringContaining(`md-${index}`)]);
      }
    });

    it("shows the task closed last, also when an older one is keyed by the finding", () => {
      const scope = { query: "weekly meal plan" };
      const newer = { kind: "query" as const, key: scope.query, rule: "traffic-warning", taskId: "md-2" };
      const shown = (tasks: HandoffTask[]) => {
        const { container, unmount } = render(
          <ExecutiveFindingsList
            snapshot={{ ...snapshot, items: snapshot.items.map((item) => item.key === "traffic-warning" ? { ...item, scope } : item) }}
            handoffTasks={tasks}
          />,
          { wrapper: MemoryRouter },
        );
        const markers = [...container.querySelectorAll("[data-handoff-task]")].map((marker) => marker.textContent);
        unmount();
        return markers;
      };
      const older = filed({ taskId: "md-1", status: "closed", closedAt: "2026-07-20T09:00:00.000Z" });

      expect(shown([older, filed({ ...newer, status: "closed", closedAt: "2026-07-28T09:00:00.000Z" })])).toEqual([expect.stringContaining("md-2")]);
      expect(shown([older, filed(newer)])).toEqual([expect.stringContaining("md-2")]);
      // Open work says more than a newer close.
      expect(shown([{ ...older, status: "open", closedAt: null }, filed({ ...newer, status: "closed", closedAt: "2026-07-28T09:00:00.000Z" })]))
        .toEqual([expect.stringContaining("md-1")]);
    });

    it("never borrows a query decision's task for a finding that shares its key", () => {
      const { container } = render(
        <ExecutiveFindingsList
          snapshot={snapshot}
          handoffTasks={[filed({ kind: "query", taskId: "md-9zz" })]}
        />,
      );

      expect(container.querySelector("[data-handoff-task]")).toBeNull();
    });
  });
});

describe("ExecutiveFindingsList reaches what the eight-card cut dropped", () => {
  const shown: ExecutiveInsight[] = Array.from({ length: 8 }, (_, index) => ({
    ...insightFixture,
    key: `shown-${index}`,
    title: `Shown finding ${index + 1}`,
  }));
  const capped: ExecutiveSnapshot = {
    schemaVersion: 1,
    asset: "meadow.example",
    generatedAt: "2026-07-31T06:00:00.000Z",
    windowStart: "2026-07-25",
    windowEnd: "2026-07-28",
    sourceArchiveCount: 89,
    items: shown,
    suppressedItems: [
      {
        key: "distant-demand-cluster/water-intake-calculator",
        kind: "discovery",
        title: "56,500 monthly searches sit past the near-win band on /water-intake-calculator",
      },
      {
        key: "llm-grounding-traffic",
        kind: "discovery",
        title: "9.0% of captured search impressions are machine grounding",
      },
      {
        key: "feature-usage-calculation_complete",
        kind: "insight",
        title: "The calculator is completing meaningful user jobs",
      },
    ],
    searchQueries: null,
    searchPages: null,
    productUse: null,
    searchIntelligence: null,
    serpPanel: null,
    methodology: ["Derived from archived GA4/GSC reports."],
  };

  it("counts the suppressed findings and discloses their titles", () => {
    const { container, getByText } = render(
      <ExecutiveFindingsList snapshot={capped} />,
    );

    const reveal = container.querySelector<HTMLDetailsElement>(
      "[data-suppressed-findings]",
    );
    expect(reveal).not.toBeNull();
    expect(reveal!.querySelector("summary")?.textContent).toBe(
      "3 more below the top 8",
    );
    expect(reveal!.open).toBe(false);

    fireEvent.click(reveal!.querySelector("summary")!);
    expect(reveal!.open).toBe(true);
    for (const item of capped.suppressedItems) {
      expect(getByText(item.title)).toBeTruthy();
    }
    expect(reveal!.querySelector("p")).toBeNull();
  });

  it("mentions a suppressed finding without offering it as one to act on", () => {
    const { container, getAllByRole } = render(
      <ExecutiveFindingsList snapshot={capped} onDecide={vi.fn()} />,
    );

    expect(getAllByRole("button", { name: "Mark" })).toHaveLength(8);
    expect(
      container.querySelector("[data-suppressed-findings] button"),
    ).toBeNull();
  });

  it("says nothing when the cut dropped nothing", () => {
    const { container } = render(
      <ExecutiveFindingsList snapshot={{ ...capped, suppressedItems: [] }} />,
    );

    expect(container.querySelector("[data-suppressed-findings]")).toBeNull();
  });

  it("counts one dropped finding in the singular", () => {
    const { container } = render(
      <ExecutiveFindingsList
        snapshot={{ ...capped, suppressedItems: capped.suppressedItems.slice(0, 1) }}
      />,
    );

    expect(
      container.querySelector("[data-suppressed-findings] summary")?.textContent,
    ).toBe("1 more below the top 8");
  });
});

describe("like-for-like performance tones", () => {
  it("steps positive and negative intensity symmetrically", () => {
    expect(performanceTone(0)).toBe("neutral");
    expect(performanceTone(5)).toBe("positive-subtle");
    expect(performanceTone(12)).toBe("positive");
    expect(performanceTone(25)).toBe("positive-strong");
    expect(performanceTone(-5)).toBe("negative-subtle");
    expect(performanceTone(-12)).toBe("negative");
    expect(performanceTone(-25)).toBe("negative-strong");
  });

  it("keeps the directional color when a caller supplies TV-size text", () => {
    const { container } = render(
      <DeltaChip
        value={37}
        tone="positive-strong"
        className="text-wall-detail"
      />,
    );
    const chip = container.querySelector('[data-tone="positive-strong"]');
    expect(chip?.className).toContain("text-wall-detail");
    expect(chip?.className).toContain(
      "data-[tone=positive-strong]:text-trend-positive",
    );
  });

  it("draws a change that rounds to zero like no change, without an arrow or a colour", () => {
    const chip = (value: number, print: (size: number) => string) => {
      const { container } = render(<DeltaChip value={value} render={print} tone={performanceTone(value)} />);
      return container.querySelector("[data-tone]")!;
    };
    const whole = (size: number) => `${Math.round(size)}%`;
    const points = (size: number) => `${size.toFixed(1)} pts`;
    const zero = chip(0, whole);
    for (const value of [-0.4, 0.4]) expect(chip(value, whole).outerHTML).toBe(zero.outerHTML);
    expect(chip(-0.04, points).outerHTML).toBe(chip(0, points).outerHTML);
    // A change its caller can still print keeps both.
    const small = chip(-0.4, points);
    expect(small).toHaveAttribute("data-tone", "negative-subtle");
    expect(small.innerHTML).not.toBe(chip(0.4, points).innerHTML);
  });
});

const signupsDrop: AttentionItem = {
  id: 1,
  asset: "meadow.example",
  assetDisplayName: "Meadow Board",
  severity: "warn",
  kind: "anomaly",
  message: "22 in last24h (avg7d 39.3, P(<=22)~=0.0020)",
  firedAt: hoursAgo(2),
  metric: "signups",
  ruleId: "flow-poisson-low",
  ruleInputs: {
    metric: "signups",
    observed: 22,
    baselinePerDay: 39.285714285714285,
    alpha: 0.01,
    pLowerTail: 0.001958382423585121,
  },
  correlatedChanges: [],
  occurrences: 1,
  firstFiredAt: hoursAgo(2),
};

// The pure answers /alerts and Home read about one open alert. The rows that
// draw them are tested there.
describe("lib/attention — one alert's handoff and grouping", () => {
  it("files the translated headline against the firing, never the rule alone", () => {
    // The key is `flags.id`: one rule fires many times on one asset, and only
    // the flag id names the firing the operator was looking at.
    expect(alertTaskHandoff(signupsDrop)).toEqual({
      asset: "meadow.example",
      kind: "alert",
      key: String(signupsDrop.id),
      rule: signupsDrop.ruleId,
      title: "Signups well below normal — 22 vs ~39/day",
      summary: expect.stringContaining("From the Notice alert for meadow.example"),
      priority: 2,
    });
    expect(alertTaskHandoff({ ...signupsDrop, severity: "error" }).priority).toBe(1);
    expect(alertTaskHandoff(signupsDrop).title).not.toContain("avg7d");
  });

  it("reads a row standing for several assets as a group, with their names as one hover", () => {
    const member = (id: number, asset: string, assetDisplayName: string) => ({ id, asset, assetDisplayName, firedAt: hoursAgo(24) });
    const group: AttentionItem = {
      ...signupsDrop,
      members: [member(41, "ferns.example", "Fern Index"), member(42, "acorn.example.net", "Acorn Atlas")],
    };
    expect(isGrouped(group)).toBe(true);
    expect(memberNames(group)).toBe("Fern Index, Acorn Atlas");
    expect(isGrouped(signupsDrop)).toBe(false);
    expect(memberNames(signupsDrop)).toBeUndefined();
    expect(isGrouped({ ...signupsDrop, members: [member(41, "ferns.example", "Fern Index")] })).toBe(false);
  });
});

describe("DataSourceIcons — one status per source, told apart by glyph", () => {
  const everyState: SourceReading[] = ([
    ["nightly-report", "Nightly report", "working"],
    ["gsc", "Google Search Console", "failing"],
    ["bing-webmaster", "Bing Webmaster Tools", "overdue"],
    ["posthog", "PostHog", "collecting"],
    ["uptime", "Uptime", "unknown"],
    ["ga4", "Google Analytics 4", "not-connected"],
    ["clarity", "Microsoft Clarity", "not-using"],
    ["dataforseo", "DataForSEO", "not-applicable"],
  ] as const).map(([id, label, kind]) => ({ id, label, kind, site: null, provider: null, detail: null, observedAt: null }));
  const classNames = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLElement>("*")].map((node) =>
      typeof node.className === "string"
        ? node.className
        : (node.getAttribute("class") ?? ""),
    );

  it("leaves no arbitrary pixel value on a mark", () => {
    const { container } = render(<DataSourceIcons sources={everyState} />);
    for (const className of classNames(container)) {
      expect(className).not.toMatch(/\[\d+(\.\d+)?px\]/);
    }
    expect(classNames(container).join(" ")).toContain("text-mark-degraded");
  });

  it("keeps active sources and marks only the ones that are waiting or need attention", () => {
    const { container } = render(<DataSourceIcons sources={everyState} />);
    const marks = [...container.querySelectorAll("[role='img']")];
    expect(marks).toHaveLength(5);
    expect(marks.map((m) => m.getAttribute("aria-label"))).toEqual([
      "Nightly report: Working",
      "Google Search Console: Failing",
      "Bing Webmaster Tools: Overdue",
      "PostHog: Collecting",
      "Uptime: Unknown",
    ]);
    const shapes = marks.map(
      (mark) =>
        mark.querySelector("[data-state-mark]")?.getAttribute("data-state-mark") ??
        null,
    );
    expect(shapes).toEqual([null, "bang", "clock", "pending", "unknown"]);
    expect(new Set(shapes).size).toBe(shapes.length);
  });

  it("wears the same tone as the status chip: red for Failing, amber for Overdue", () => {
    const { container } = render(<DataSourceIcons sources={everyState} />);
    const box = (id: string) => container.querySelector(`[data-source="${id}"]`)!;
    expect(box("nightly-report")).toHaveClass("text-connected");
    expect(box("gsc")).toHaveClass("text-error");
    expect(box("bing-webmaster")).toHaveClass("text-warn");
    expect(box("uptime")).toHaveClass("border-dashed");
    expect(box("gsc")).toHaveAttribute("data-connection", "failing");
  });
});

describe("AgeBadge amber threshold", () => {
  it("renders fresh (muted) below 2× cadence", () => {
    const { container } = render(
      <AgeBadge iso={hoursAgo(3)} cadenceHours={24} nowMs={NOW} />,
    );
    const badge = container.querySelector("span");
    expect(badge?.className).toContain("text-secondary-foreground");
    expect(badge?.className).not.toContain("text-warn");
    expect(badge?.textContent).toContain("3h");
  });

  it("turns amber past 2× cadence", () => {
    const { container } = render(
      <AgeBadge iso={hoursAgo(72)} cadenceHours={24} nowMs={NOW} />,
    );
    expect(container.querySelector("span")?.className).toContain("text-warn");
  });

  it("marks a last-good value after a failed fetch", () => {
    const { container } = render(
      <AgeBadge iso={hoursAgo(1)} cadenceHours={24} nowMs={NOW} lastGood />,
    );
    expect(container.textContent).toContain("last-good");
  });

  it("says a lane that never reported never reported", () => {
    const { container } = render(
      <AgeBadge iso={null} cadenceHours={24} nowMs={NOW} />,
    );
    const badge = container.querySelector("span");
    expect(badge?.textContent).toBe("never");
    expect(badge?.textContent).not.toContain("—");
    expect(badge?.getAttribute("data-age-state")).toBe("never");
    expect(badge?.getAttribute("title")).toBe(
      "Never reported — nothing has ever arrived from this source",
    );
    expect(badge?.className).toContain("text-warn");
    expect(badge?.textContent).not.toContain("ago");
  });

  it("keeps an unreadable timestamp distinct from a lane that never reported", () => {
    const { container } = render(
      <AgeBadge iso="not-a-timestamp" cadenceHours={24} nowMs={NOW} />,
    );
    const badge = container.querySelector("span");
    expect(badge?.textContent).toBe("unknown");
    expect(badge?.getAttribute("data-age-state")).toBe("unreadable");
    expect(badge?.getAttribute("title")).toBe(
      "The stored timestamp for this source could not be read",
    );
  });

  it("keeps its ordinary title once an age exists", () => {
    const { container } = render(
      <AgeBadge iso={hoursAgo(3)} cadenceHours={24} nowMs={NOW} />,
    );
    const badge = container.querySelector("span");
    expect(badge?.getAttribute("data-age-state")).toBe("aged");
    expect(badge?.getAttribute("title")).toBe("Data age");
  });
});

describe("StateChip — tone maps to a palette token (no bare state prose)", () => {
  it("generic affirmative is neutral, declined is slate, and na is muted", () => {
    const { getByText } = render(
      <>
        <StateChip tone="affirmative" label="Enabled" subject="collection:example.com" />
        <StateChip tone="declined" label="Paused" subject="collection:other.example" />
        <StateChip tone="na" label="Retired" subject="lifecycle:example.com" />
      </>,
    );
    expect(getByText("Enabled").className).toContain("text-foreground");
    expect(getByText("Enabled")).toHaveAttribute("data-status-for", "collection:example.com");
    expect(getByText("Retired")).toHaveAttribute("data-status-for", "lifecycle:example.com");
    expect(getByText("Paused").className).toContain("text-info");
    expect(getByText("Retired").className).toContain("text-secondary-foreground");
  });
});

describe("ProgressRing — n of m discrete steps", () => {
  const segments = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-segment]")].map((el) =>
      el.getAttribute("data-segment"),
    );

  it("draws one arc per item and fills exactly the done ones", () => {
    const { container } = render(
      <ProgressRing done={2} total={4} title="Setup 2 of 4" />,
    );
    expect(segments(container)).toEqual(["done", "done", "pending", "pending"]);
  });

  it("draws an empty ring at 0 and a full one at m", () => {
    const empty = render(<ProgressRing done={0} total={4} title="Setup 0 of 4" />);
    expect(segments(empty.container)).toEqual([
      "pending",
      "pending",
      "pending",
      "pending",
    ]);
    const full = render(<ProgressRing done={4} total={4} title="Setup 4 of 4" />);
    expect(segments(full.container)).toEqual(["done", "done", "done", "done"]);
  });

  it("clamps a fraction outside its own range instead of drawing past the ring", () => {
    const over = render(<ProgressRing done={9} total={3} title="over" />);
    expect(segments(over.container)).toEqual(["done", "done", "done"]);
    const under = render(<ProgressRing done={-4} total={3} title="under" />);
    expect(segments(under.container)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
  });

  it("carries the whole sentence as its accessible name, not just a fraction", () => {
    const { getByRole } = render(
      <ProgressRing
        done={2}
        total={4}
        title="Setup 2 of 4 — still to do: Data sources, Baseline · 28 days"
      />,
    );
    expect(
      getByRole("img", {
        name: "Setup 2 of 4 — still to do: Data sources, Baseline · 28 days",
      }),
    ).toBeTruthy();
  });

  it("keeps every painted arc positive however many segments it is given", () => {
    const { container } = render(
      <ProgressRing done={5} total={12} title="5 of 12" />,
    );
    const dashes = [...container.querySelectorAll("[data-segment]")].map((el) =>
      Number(el.getAttribute("stroke-dasharray")?.split(" ")[0]),
    );
    expect(dashes).toHaveLength(12);
    for (const dash of dashes) expect(dash).toBeGreaterThan(0);
  });

  it("prints the done count only at panel size", () => {
    const small = render(<ProgressRing done={2} total={4} title="Setup 2 of 4" />);
    expect(small.container.textContent).toBe("");
    const large = render(
      <ProgressRing done={2} total={4} title="Setup 2 of 4" size="md" />,
    );
    expect(large.container.textContent).toBe("2");
  });
});

describe("SegmentBar — how a total divides", () => {
  it("sizes each segment by its share and skips the empty ones", () => {
    const { container } = render(
      <SegmentBar
        ariaLabel="4 of 7 open alerts are errors, 3 are warnings"
        segments={[
          { name: "error", value: 4, fill: "bg-error" },
          { name: "warn", value: 3, fill: "bg-warn" },
          { name: "info", value: 0, fill: "bg-info" },
        ]}
      />,
    );

    const drawn = [...container.querySelectorAll("[data-segment]")].map((el) => [
      el.getAttribute("data-segment"),
      (el as HTMLElement).style.flexGrow,
    ]);
    expect(drawn).toEqual([
      ["error", "4"],
      ["warn", "3"],
    ]);
    expect(container.querySelector('[role="img"]')!.getAttribute("aria-label")).toBe(
      "4 of 7 open alerts are errors, 3 are warnings",
    );
  });

  it("never paints a non-empty segment below its minimum width", () => {
    const { container } = render(
      <SegmentBar
        ariaLabel="1 of 121 is top priority"
        segments={[
          { name: "top", value: 1, fill: "bg-error" },
          { name: "rest", value: 120, fill: "bg-muted-foreground/30" },
        ]}
      />,
    );

    // At true proportion this would be a third of a pixel.
    const top = container.querySelector('[data-segment="top"]') as HTMLElement;
    expect(top.style.minWidth).toBe("3px");
  });

  it("renders an empty track rather than an invented split", () => {
    const { container } = render(
      <SegmentBar
        ariaLabel="Nothing open"
        segments={[
          { name: "error", value: 0, fill: "bg-error" },
          { name: "warn", value: 0, fill: "bg-warn" },
        ]}
      />,
    );

    expect(container.querySelector("[data-segment-bar]")).not.toBeNull();
    expect(container.querySelectorAll("[data-segment]")).toHaveLength(0);
  });
});

// The KnobEditor's cases are in test/knob-editor.test.tsx: they mock Sonner
// to read the Undo out of the toast, and a module mock is a file-wide fact.

/** The counts come from `serpPanelScoreboard`, so the derivation is tested
 * once and the component is tested for what it says. */
describe("SerpPanelBoard — how the panel is doing, before what each row is", () => {
  const q = (over: Partial<SerpPanelQuery> = {}): SerpPanelQuery => ({
    query: "calorie calculator",
    device: "desktop",
    label: null,
    bestRank: 2,
    bestUrl: "https://northwind.example/calories",
    aioPresent: true,
    aioCitesUs: true,
    composition: null,
    ...over,
  });

  /** Ten tracked queries: 2/3/9 in the tiers, four outside the depth, and an
   * AI-Overview column that is deliberately not fully observed. */
  const panel: SerpPanelSnapshot = {
    reportDate: "2026-08-03",
    trackedDepth: 20,
    market: null,
    queries: [
      q({ query: "a", bestRank: 1, aioPresent: true, aioCitesUs: true }),
      q({ query: "b", bestRank: 3, aioPresent: true, aioCitesUs: false }),
      q({ query: "c", bestRank: 4, aioPresent: false, aioCitesUs: false }),
      q({ query: "d", bestRank: 10, aioPresent: false, aioCitesUs: false }),
      q({ query: "e", bestRank: 11, aioPresent: null, aioCitesUs: null }),
      q({ query: "f", bestRank: 19, aioPresent: null, aioCitesUs: null }),
      q({ query: "g", bestRank: null, bestUrl: null, aioPresent: true, aioCitesUs: false }),
      q({ query: "h", bestRank: null, bestUrl: null, aioPresent: null, aioCitesUs: null }),
      q({ query: "i", bestRank: null, bestUrl: null, aioPresent: null, aioCitesUs: null }),
      q({ query: "j", bestRank: null, bestUrl: null, aioPresent: null, aioCitesUs: null }),
    ],
  };

  const statOf = (root: Element, name: string) =>
    root.querySelector(`[data-serp-panel-stat="${name}"]`)!.textContent ?? "";

  it("counts the tiers off ranks the pull actually recorded", () => {
    const board = serpPanelScoreboard(panel);
    expect(board).toEqual({
      tracked: 10,
      ranking: 6,
      top10: 4,
      top3: 2,
      aioKnown: 5,
      aioPresent: 3,
      aioCitesUs: 1,
    });
  });

  it("leads with the scoreboard and states the collection day once", () => {
    const { container } = render(<SerpPanelBoard panel={panel} />);
    const board = container.querySelector("[data-serp-panel]")!;

    expect(statOf(board, "tracked")).toContain("10");
    expect(statOf(board, "ranking")).toContain("6");
    expect(statOf(board, "top10")).toContain("4");
    expect(statOf(board, "top3")).toContain("2");
    expect(board.textContent).toContain("Aug 3, 2026");
    expect(board.textContent!.match(/Aug 3, 2026/g)).toHaveLength(1);
  });

  it("never reads a query outside the tracked depth as not ranking", () => {
    // A depth-20 pull that saw nothing says so about its own depth; rank 24
    // and genuinely absent are the same observation to it.
    const { container } = render(<SerpPanelBoard panel={panel} />);
    const unranked = container.querySelector("[data-serp-panel-unranked]")!;
    expect(unranked.textContent).toBe(">20");
    expect(unranked.getAttribute("title")).toContain("Not in the top 20");
    expect(container.textContent).not.toMatch(/not ranking|does not rank|no rank/i);
    expect(statOf(container.querySelector("[data-serp-panel]")!, "ranking")).toContain("6");
  });

  it("claims no depth when the archive recorded none", () => {
    // A legacy row without `tracked_depth`: ">20" would name a depth nobody
    // pulled to.
    const { container } = render(
      <SerpPanelBoard panel={{ ...panel, trackedDepth: null }} />,
    );
    expect(container.querySelector("[data-serp-panel-unranked]")!.textContent).toBe("—");
    expect(container.textContent).not.toContain("depth 20");
    expect(container.textContent).not.toContain("top 20");
    expect(container.textContent).toContain("inside tracked depth");
  });

  it("counts AI Overviews against what was CHECKED, never against the panel", () => {
    const { container } = render(<SerpPanelBoard panel={panel} />);
    const board = container.querySelector("[data-serp-panel]")!;
    expect(statOf(board, "aio-present")).toContain("of 5 checked");
    expect(statOf(board, "aio-present")).not.toContain("of 10");
    expect(statOf(board, "aio-cites-us")).toContain("of 3 shown");
  });

  it("says unknown rather than zero when nothing was checked at all", () => {
    const { container } = render(
      <SerpPanelBoard
        panel={{
          ...panel,
          queries: panel.queries.map((row) => ({
            ...row,
            aioPresent: null,
            aioCitesUs: null,
          })),
        }}
      />,
    );
    const board = container.querySelector("[data-serp-panel]")!;
    expect(statOf(board, "aio-present")).toContain("—");
    expect(statOf(board, "aio-present")).toContain("not checked");
    expect(statOf(board, "aio-present")).not.toMatch(/\b0\b/);
    expect(board.querySelector("[data-aio-state]")).toBeNull();
  });

  it("tells the three known AI Overview states apart by glyph, as the query rows do", () => {
    const { container } = render(<SerpPanelBoard panel={panel} />);
    expect(container.querySelector('[data-aio-state="cited"]')).not.toBeNull();
    expect(container.querySelector('[data-aio-state="uncited"]')).not.toBeNull();
    expect(container.querySelector('[data-aio-state="absent"]')).not.toBeNull();
  });

  it("orders the rows by rank, unranked last", () => {
    const { container } = render(<SerpPanelBoard panel={panel} />);
    const order = [...container.querySelectorAll("[data-serp-panel-query]")].map((el) =>
      el.getAttribute("data-serp-panel-query"),
    );
    expect(order).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]);
  });

  it("draws nothing whatsoever for an asset with no panel", () => {
    const { container } = render(<SerpPanelBoard panel={null} />);
    expect(container.querySelector("[data-serp-panel]")).toBeNull();
    expect(container.textContent).toBe("");
  });

  // Grouping is additive in both directions: a labelled panel groups, an
  // unlabelled one renders ungrouped, and a mixed one must not invent
  // a cluster for the rows that carry no label.
  const clustersOf = (root: Element) =>
    [...root.querySelectorAll("[data-serp-panel-cluster]")].map((el) =>
      el.getAttribute("data-serp-panel-cluster"),
    );

  it("groups a labelled panel by cluster, with each cluster's line from the shared scoreboard", () => {
    const labelled: SerpPanelSnapshot = {
      ...panel,
      queries: [
        q({ query: "calorie calculator", label: "Calculator seam", bestRank: 2, aioPresent: true, aioCitesUs: true }),
        q({ query: "macro calculator", label: "Calculator seam", bestRank: 9, aioPresent: false, aioCitesUs: false }),
        q({ query: "tornado kit specs", label: "Item head", bestRank: 14, aioPresent: null, aioCitesUs: null }),
        q({ query: "glue specs", label: "Item head", bestRank: null, bestUrl: null, aioPresent: true, aioCitesUs: false }),
      ],
    };
    const { container } = render(<SerpPanelBoard panel={labelled} />);
    expect(clustersOf(container)).toEqual(["Calculator seam", "Item head"]);

    // The per-cluster figures come from `serpPanelScoreboard` over that
    // cluster's rows. One of the item head's two terms was never checked for
    // an overview, so its AI clause quotes one as the denominator.
    const line = (label: string) =>
      container.querySelector(`[data-serp-panel-cluster-line="${label}"]`)!.textContent ?? "";
    expect(line("Calculator seam")).toContain("2 of 2 in top 10");
    expect(line("Calculator seam")).toContain("1 AI Overview of 2 checked");
    expect(line("Item head")).toContain("0 of 2 in top 10");
    expect(line("Item head")).toContain("1 AI Overview of 1 checked");

    expect(statOf(container.querySelector("[data-serp-panel]")!, "tracked")).toContain("4");
  });

  it("renders a panel with no labels anywhere as the single ungrouped list it always was", () => {
    const { container } = render(<SerpPanelBoard panel={panel} />);
    expect(clustersOf(container)).toEqual([""]);
    expect(container.querySelector("[data-serp-panel-cluster-line]")).toBeNull();
    expect(container.textContent).not.toMatch(/unlabelled|ungrouped|other/i);
    const order = [...container.querySelectorAll("[data-serp-panel-query]")].map((el) =>
      el.getAttribute("data-serp-panel-query"),
    );
    expect(order).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]);
  });

  it("shows a query walled on the phone and clear on the desktop as both, not one", () => {
    const split: SerpPanelSnapshot = {
      ...panel,
      queries: [
        q({ query: "how many calories", device: "mobile", bestRank: 4, aioPresent: true, aioCitesUs: false }),
        q({ query: "how many calories", device: "desktop", bestRank: 4, aioPresent: false, aioCitesUs: false }),
      ],
    };
    const { container } = render(<SerpPanelBoard panel={split} />);
    // One row: doubled rows would list the same bets twice and multiply the tiles.
    expect(container.querySelectorAll("[data-serp-panel-query]")).toHaveLength(1);
    const glyphs = [...container.querySelectorAll("[data-aio-state]")];
    expect(
      glyphs.map((el) => [
        el.getAttribute("data-aio-device"),
        el.getAttribute("data-aio-state"),
      ]),
    ).toEqual([
      ["mobile", "uncited"],
      ["desktop", "absent"],
    ]);
    expect(glyphs[0]).toHaveAttribute(
      "aria-label",
      "Phone: AI Overview shown; this product is not cited",
    );
    expect(glyphs[1]).toHaveAttribute(
      "aria-label",
      "Desktop: no AI Overview on the tracked result page",
    );
    const board = container.querySelector("[data-serp-panel]")!;
    expect(board.textContent).toContain("Aug 3, 2026 · phone & desktop · top 20 read");
    expect(board.textContent).not.toContain("US/English");
  });

  it("names the market the asset saved, never a US/English it did not choose", () => {
    const { container } = render(
      <SerpPanelBoard panel={{ ...panel, market: { locationCode: 2276, languageCode: "de" } }} />,
    );
    const board = container.querySelector("[data-serp-panel]")!;
    expect(board.textContent).toContain("Aug 3, 2026 · desktop · Germany\u00a0·\u00a0German · top 20 read");
    expect(board.textContent).not.toContain("US/English");
    expect(board.textContent).not.toContain("United States");
  });

  it("never turns one unknown into two, and never counts a term twice", () => {
    // Two terms on two devices each: one answered on both, one on neither.
    const split: SerpPanelSnapshot = {
      ...panel,
      queries: [
        q({ query: "answered", device: "mobile", bestRank: 4, aioPresent: true, aioCitesUs: false }),
        q({ query: "answered", device: "desktop", bestRank: 4, aioPresent: false, aioCitesUs: false }),
        q({ query: "unchecked", device: "mobile", bestRank: null, bestUrl: null, aioPresent: null, aioCitesUs: null }),
        q({ query: "unchecked", device: "desktop", bestRank: null, bestUrl: null, aioPresent: null, aioCitesUs: null }),
      ],
    };
    const { container } = render(<SerpPanelBoard panel={split} />);
    const board = container.querySelector("[data-serp-panel]")!;
    expect(statOf(board, "tracked")).toContain("2");
    expect(statOf(board, "ranking")).toContain("1");
    expect(statOf(board, "aio-present")).toContain("of 1 checked");
    expect(container.querySelector("[data-serp-panel-unranked]")!.textContent).toBe(">20");
    expect(container.textContent).not.toMatch(/not ranking|does not rank/i);
    const row = container.querySelectorAll("[data-serp-panel-query]")[1]!;
    expect(row.querySelector("[data-aio-state]")).toBeNull();
  });

  it("draws one mark for a term the panel read on one surface", () => {
    const { container } = render(<SerpPanelBoard panel={panel} />);
    const first = container.querySelectorAll("[data-serp-panel-query]")[0]!;
    expect(first.querySelectorAll("[data-aio-state]")).toHaveLength(1);
    expect(first.querySelector("[data-aio-state]")).toHaveAttribute(
      "aria-label",
      "AI Overview cites this product",
    );
  });

  it("shows the current top three and our slot count per device, never movement", () => {
    const composed: SerpPanelSnapshot = {
      ...panel,
      queries: [
        q({
          query: "macro calculator",
          device: "mobile",
          bestRank: 3,
          bestUrl: "https://northwind.example/macros",
          composition: {
            top3Domains: ["calc-hub.example", "calc-world.example", "northwind.example"],
            organicResults: 19,
            secondRank: null,
            secondUrl: null,
            serpFeatures: ["ai_overview", "people_also_ask"],
          },
        }),
        q({
          query: "macro calculator",
          device: "desktop",
          bestRank: 1,
          bestUrl: "https://northwind.example/macros",
          composition: {
            top3Domains: ["northwind.example", "calc-hub.example", "rival-guide.example"],
            organicResults: 20,
            secondRank: 7,
            secondUrl: "https://northwind.example/macros/protein",
            serpFeatures: ["images", "related_searches"],
          },
        }),
      ],
    };
    const { container } = render(<SerpPanelBoard panel={composed} />);
    const row = container.querySelector('[data-serp-panel-query="macro calculator"]')!;
    const lanes = row.querySelectorAll("[data-serp-composition-device]");
    expect(lanes).toHaveLength(2);

    const phone = row.querySelector('[data-serp-composition-device="mobile"]')!;
    expect(phone.querySelector("[data-serp-top-three]")?.textContent).toMatch(
      /1calc-hub\.example.*2calc-world\.example.*3northwind\.example/,
    );
    expect(phone.querySelector("[data-serp-our-slots]")?.textContent).toContain(
      "Our slots 1",
    );
    expect(phone.querySelector("[data-serp-second-slot]")).toBeNull();
    expect(phone.querySelector("[data-serp-features]")?.textContent).toContain(
      "ai overview · people also ask",
    );

    const desktop = row.querySelector('[data-serp-composition-device="desktop"]')!;
    expect(desktop.querySelector("[data-serp-our-slots]")?.textContent).toContain(
      "Our slots 2",
    );
    expect(desktop.querySelector("[data-serp-second-slot]")?.textContent).toContain(
      "second #7 /macros/protein",
    );
    expect(row.textContent).not.toMatch(/moved|movement|new|arrived|takeover/i);
  });

  it("renders no empty neighborhood for a result page the provider could not read", () => {
    const unread: SerpPanelSnapshot = {
      ...panel,
      queries: [
        q({
          query: "unread term",
          bestRank: null,
          bestUrl: null,
          aioPresent: null,
          aioCitesUs: null,
          composition: null,
        }),
      ],
    };
    const { container } = render(<SerpPanelBoard panel={unread} />);
    const row = container.querySelector('[data-serp-panel-query="unread term"]')!;
    expect(row.querySelector("[data-serp-composition]")).toBeNull();
    expect(row.textContent).not.toMatch(/0 organic|our slots 0|top three/i);
  });

  it("marks partial coverage on the count while keeping observed calls visible", () => {
    const partial: SerpPanelSnapshot = {
      ...panel,
      queries: [
        q({ query: "observed" }),
        q({
          query: "unknown",
          bestRank: null,
          bestUrl: null,
          aioPresent: null,
          aioCitesUs: null,
          providerStatus: "Internal SE Server Error.",
          providerAttempts: 1,
        }),
      ],
    };
    const { container } = render(<SerpPanelBoard panel={partial} />);
    const board = container.querySelector("[data-serp-panel]")!;
    expect(board).toHaveAttribute("data-serp-panel-degradation", "partial");
    expect(board.querySelector("[data-serp-panel-coverage]")).toHaveClass("text-warn");
    expect(board.querySelector("[data-serp-panel-coverage]")).toHaveAccessibleName(/1 of 2 calls observed/);
    expect(container.querySelector("[data-serp-panel-coverage]")?.textContent).toContain(
      "1/2",
    );
    expect(container.querySelector("[data-serp-panel-call-failure]")).not.toBeNull();
    expect(container.querySelector("[data-serp-panel-unread]")?.textContent).toBe("—");
  });

  it("keeps settled coverage visible after three attempts", () => {
    const settled: SerpPanelSnapshot = {
      ...panel,
      queries: [
        q({ query: "observed" }),
        q({
          query: "unknown one",
          bestRank: null,
          bestUrl: null,
          aioPresent: null,
          aioCitesUs: null,
          providerStatus: "Internal SE Server Error.",
          providerAttempts: 2,
        }),
        q({
          query: "unknown two",
          bestRank: null,
          bestUrl: null,
          aioPresent: null,
          aioCitesUs: null,
          providerStatus: "Internal SE Server Error.",
          providerAttempts: 1,
        }),
      ],
    };
    const { container } = render(<SerpPanelBoard panel={settled} />);
    const board = container.querySelector("[data-serp-panel]")!;
    expect(board).toHaveAttribute("data-serp-panel-degradation", "settled");
    expect(board.querySelector("[data-serp-panel-coverage]")).toHaveClass("text-warn");
    expect(board.querySelector("[data-serp-panel-coverage]")).toHaveTextContent("1/3");
    expect(board.textContent).toContain("observed");
    expect(board.textContent).toContain("unknown one");
    expect(board.textContent).toContain("unknown two");
    expect(container.querySelector("[data-serp-panel-coverage]")).toHaveAttribute(
      "aria-label",
      expect.stringContaining("after 3 attempts with exponential backoff"),
    );
  });

  it("keeps a partly-labelled panel's unlabelled terms in one trailing run", () => {
    // A cutover week with no backfill: pre-label collections have empty cells.
    const mixed: SerpPanelSnapshot = {
      ...panel,
      queries: [
        q({ query: "calorie calculator", label: "Calculator seam", bestRank: 2 }),
        q({ query: "older term", bestRank: 5 }),
        q({ query: "macro calculator", label: "Calculator seam", bestRank: 9 }),
        q({ query: "another older term", bestRank: 1 }),
      ],
    };
    const { container } = render(<SerpPanelBoard panel={mixed} />);
    expect(clustersOf(container)).toEqual(["Calculator seam", ""]);
    expect(
      container.querySelectorAll("[data-serp-panel-cluster-line]"),
    ).toHaveLength(1);
    const runOf = (label: string) =>
      [
        ...container
          .querySelector(`[data-serp-panel-cluster="${label}"]`)!
          .querySelectorAll("[data-serp-panel-query]"),
      ].map((el) => el.getAttribute("data-serp-panel-query"));
    expect(runOf("Calculator seam")).toEqual(["calorie calculator", "macro calculator"]);
    expect(runOf("")).toEqual(["another older term", "older term"]);
  });
});

// The per-surface tests assert what each surface says; these assert the shared
// component's own contract.
describe("AiOverviewGlyphs", () => {
  const marks = (root: Element | null) =>
    root === null
      ? []
      : [...root.querySelectorAll("[data-aio-state]")].map((el) => [
          el.getAttribute("data-aio-device"),
          el.getAttribute("data-aio-state"),
        ]);

  it("tells the three known states apart by weight, with no severity color", () => {
    const { container } = render(
      <AiOverviewGlyphs
        readings={[
          { device: "desktop", aioPresent: true, aioCitesUs: true },
          { device: "mobile", aioPresent: true, aioCitesUs: false },
          { device: "tablet", aioPresent: false, aioCitesUs: false },
        ]}
      />,
    );
    expect(marks(container)).toEqual([
      ["desktop", "cited"],
      ["mobile", "uncited"],
      ["tablet", "absent"],
    ]);
    expect(container.innerHTML).not.toMatch(/text-error|text-warn|text-info/);
  });

  it("holds the slot for an unanswered surface when the caller has a column to align to", () => {
    // SerpPanelBoard's case: a fixed row grid, where a collapsed pair would
    // slide the desktop mark under the phone column.
    const { container } = render(
      <AiOverviewGlyphs
        readings={[
          { device: "mobile", aioPresent: null, aioCitesUs: null },
          { device: "desktop", aioPresent: true, aioCitesUs: true },
        ]}
      />,
    );
    const slots = [...container.querySelectorAll("[data-aio-device]")];
    expect(slots.map((el) => el.getAttribute("data-aio-device"))).toEqual([
      "mobile",
      "desktop",
    ]);
    // The held slot carries no state: it is the absence of an answer.
    expect(slots[0]).not.toHaveAttribute("data-aio-state");
    expect(slots[0]).toHaveAttribute(
      "title",
      expect.stringContaining("AI Overview unknown · did not load"),
    );
  });

  it("still names the surviving surface when its partner went unanswered", () => {
    const { container } = render(
      <AiOverviewGlyphs
        readings={[
          { device: "mobile", aioPresent: null, aioCitesUs: null },
          { device: "desktop", aioPresent: true, aioCitesUs: true },
        ]}
      />,
    );
    expect(container.querySelector("[data-aio-state]")).toHaveAttribute(
      "aria-label",
      "Desktop: AI Overview cites this product",
    );
  });

  it("draws one unprefixed mark for a term read on one surface", () => {
    const { container } = render(
      <AiOverviewGlyphs
        readings={[{ device: "desktop", aioPresent: true, aioCitesUs: true }]}
      />,
    );
    expect(container.querySelector("[data-aio-state]")).toHaveAttribute(
      "aria-label",
      "AI Overview cites this product",
    );
  });

});

/** jsdom has no layout, so these assert the classes that decide the reflow;
 * the real check is a 390px browser. */
describe("phone mode — a wide table reflows instead of hiding its right half", () => {
  it("marks a stacked table and carries the rules that turn its rows into cards", () => {
    const { container } = render(
      <Table stacked>
        <TableBody>
          <TableRow>
            <TableCell label="Status">Onboarding</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    const table = container.querySelector("table")!;
    expect(table.hasAttribute("data-stacked")).toBe(true);
    const classes = table.className;
    expect(classes).toContain("@max-[40rem]:[&_tr]:block");
    expect(classes).toContain("@max-[40rem]:[&_thead]:hidden");
    expect(classes).toContain("@max-[40rem]:[&_td[data-label]]:before:content-[attr(data-label)]");
    expect(container.querySelector("td")?.getAttribute("data-label")).toBe("Status");
    // The width measured is the table's own box, not the screen.
    expect(classes).not.toContain("max-sm:");
    const box = container.querySelector("[data-table-box]")!;
    expect(box.className).toContain("@container");
    expect(table.parentElement?.className).toContain("@min-[40rem]:overflow-x-auto");
  });

  it("leaves an unstacked table scrolling inside its own box, as it always did", () => {
    const { container } = render(
      <Table>
        <TableBody>
          <TableRow>
            <TableCell>Onboarding</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    const table = container.querySelector("table")!;
    expect(table.hasAttribute("data-stacked")).toBe(false);
    expect(table.className).not.toContain("@max-[40rem]:");
    expect(container.firstElementChild?.className).toContain("overflow-x-auto");
    expect(container.querySelector("td")?.hasAttribute("data-label")).toBe(false);
  });

  // A folding row is one line until it is asked for, and the desk is
  // untouched: `max-sm:` on the fold rule, `sm:` on the summary rule.
  it("carries the rules that fold a stacked row down to its summary line", () => {
    const { container } = render(
      <Table stacked>
        <TableBody>
          <TableRow foldedWhenStacked>
            <TableCell onlyWhenStacked>ferns.example</TableCell>
            <TableCell label="Paid (USD)" foldWhenStacked>
              36.32
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    const classes = container.querySelector("table")!.className;
    expect(classes).toContain("@max-[40rem]:[&_tr[data-stack-fold]_td[data-fold]]:hidden");
    expect(classes).toContain("@min-[40rem]:[&_td[data-stack-only]]:hidden");
    const cells = [...container.querySelectorAll("td")];
    expect(cells[0]?.hasAttribute("data-stack-only")).toBe(true);
    expect(cells[1]?.hasAttribute("data-fold")).toBe(true);
    expect(container.querySelector("tr")?.hasAttribute("data-stack-fold")).toBe(true);
  });

  it("leaves a row that is not folding unmarked, so nothing hides on a short table", () => {
    const { container } = render(
      <Table stacked>
        <TableBody>
          <TableRow>
            <TableCell label="Paid (USD)">36.32</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    expect(container.querySelector("tr")?.hasAttribute("data-stack-fold")).toBe(false);
    expect(container.querySelector("td")?.hasAttribute("data-fold")).toBe(false);
  });
});

describe("phone mode — the tab strip scrolls, the page does not", () => {
  const SEVEN: TabSpec[] = [
    "overview",
    "growth",
    "alerts",
    "tasks",
    "activity",
    "sources",
    "settings",
  ].map((key, index) => ({
    key,
    to: index === 0 ? "/assets/a" : `/assets/a/${key}`,
    label: key,
    end: index === 0,
  }));

  const strip = (at: string, tabs = SEVEN) => (
    <MemoryRouter initialEntries={[at]}>
      <Tabs label="Asset sections" tabs={tabs} idBase="t" panelId="p" />
    </MemoryRouter>
  );

  it("keeps a scrolled count and status with their label without losing the tab name", () => {
    render(strip("/assets/a/sources", SEVEN.map(tab =>
      tab.key === "tasks" ? { ...tab, count: 2, glyph: <i aria-hidden>!</i> } : tab,
    )));
    const list = screen.getByRole("tablist");
    const task = screen.getByRole("tab", { name: /^tasks\s*2$/ });
    const label = within(task).getByText("tasks");
    const count = within(task).getByText("2");
    Object.defineProperties(list, { clientWidth: { value: 250 }, scrollWidth: { value: 700 } });
    Object.defineProperties(label, { offsetLeft: { value: 312 }, offsetWidth: { value: 42 } });
    Object.defineProperties(count.parentElement!, { offsetLeft: { value: 362 }, offsetWidth: { value: 40 } });

    fireEvent.scroll(list, { target: { scrollLeft: 354 } });
    expect(count).not.toBeVisible();
    expect(within(task).getByText("!")).not.toBeVisible();
    expect(task).toHaveAccessibleName(/^tasks\s*2$/);
    fireEvent.scroll(list, { target: { scrollLeft: 300 } });
    expect(count).toBeVisible();
    expect(within(task).getByText("!")).toBeVisible();
    fireEvent.scroll(list, { target: { scrollLeft: 140 } });
    expect(count).not.toBeVisible();
  });

  it("keeps the selected tab visible when the workspace narrows without navigation", () => {
    let resize: (() => void) | undefined;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    try {
      render(strip("/assets/a/settings"));
      const list = screen.getByRole("tablist", { name: "Asset sections" });
      const selected = screen.getByRole("tab", { selected: true });
      let width = 800;
      Object.defineProperty(list, "clientWidth", { get: () => width });
      Object.defineProperties(selected, { offsetLeft: { value: 600 }, offsetWidth: { value: 100 } });
      resize!();
      expect(list.scrollLeft).toBe(0);
      width = 250;
      resize!();
      expect(list.scrollLeft).toBe(450);
      expect(selected).not.toHaveFocus();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reveals the selected or keyboard-focused tab inside the strip", () => {
    const path = "/assets/a/settings";
    const view = render(strip(path));
    const list = screen.getByRole("tablist", { name: "Asset sections" });
    const tabs = within(list).getAllByRole("tab");
    Object.defineProperty(list, "clientWidth", { value: 250 });
    tabs.forEach((tab, index) => Object.defineProperties(tab, {
      offsetLeft: { value: index * 100 }, offsetWidth: { value: 100 },
    }));

    view.rerender(strip(path, SEVEN.map(tab => ({ ...tab, count: 2 }))));
    const selected = screen.getByRole("tab", { selected: true });
    expect(list.scrollLeft).toBe(450);
    selected.focus();
    fireEvent.keyDown(selected, { key: "Home" });
    expect(tabs[0]).toHaveFocus();
    expect(list.scrollLeft).toBe(0);
    expect(selected).toHaveAttribute("aria-selected", "true");
    view.rerender(strip(path, SEVEN.map(tab => ({ ...tab, count: 10 }))));
    expect(tabs[0]).toHaveFocus();
    expect(list.scrollLeft).toBe(0);
    fireEvent.keyDown(tabs[0]!, { key: "End" });
    expect(selected).toHaveFocus();
    expect(list.scrollLeft).toBe(450);
  });

  it("still lights exactly the tab the URL names", () => {
    render(strip("/assets/a/sources"));
    const selected = screen.getByRole("tab", { selected: true });
    expect(selected).toHaveAccessibleName("sources");
  });
});

describe("phone mode — the thumb floor the desk's densities are under", () => {
  it("raises every button size to 44px below `sm` and leaves the desk alone", () => {
    const { container } = render(
      <>
        <Button size="sm">Mark read</Button>
        <Button size="icon" aria-label="Open navigation" />
        <Button>Save</Button>
      </>,
    );
    const [small, icon, normal] = [...container.querySelectorAll("button")];
    expect(small!.className).toContain("h-7.5");
    expect(small!.className).toContain("max-sm:min-h-11");
    expect(icon!.className).toContain("size-9");
    expect(icon!.className).toContain("max-sm:size-11");
    expect(normal!.className).toContain("h-9");
    expect(normal!.className).toContain("max-sm:min-h-11");
  });

  /** jsdom has no layout, so what is asserted is the shape of the fix: the
   * target and the drawn chip are two elements, and the growth is given back
   * to the row. */
  it("gives the owner chip a 44px box without redrawing the chip", () => {
    const { container } = render(<OwnerChip path="config/pull.json" />);
    const target = container.querySelector("button");
    expect(target?.className).toContain("max-sm:min-h-11");
    expect(target?.className).toContain("max-sm:-my-2.5");
    expect(target?.className).not.toContain("border-border");
    const chip = target?.firstElementChild;
    expect(chip?.className).toContain("border-border");
    expect(chip?.className).toContain("text-[11px]");
    expect(chip?.className).not.toContain("min-h-11");
    expect(chip?.className).toContain("group-hover:bg-muted");
    expect(chip?.className).toContain("group-focus-visible:ring-ring");
  });

  /** The chip is capped at its container and the path breaks anywhere; the
   * padding matches the negative margin so a wrapped, taller chip keeps its
   * own slot. */
  it("wraps a long reference inside its container instead of widening it", () => {
    const path = "docs/11-integrations.md#microsoft-clarity-per-project-export-token-and-daily-quota";
    const { container } = render(<OwnerChip path={path} />);
    const target = container.querySelector("button")!;
    expect(target.className).toContain("max-w-full");
    expect(target.className).toContain("max-sm:py-2.5");
    const chip = target.firstElementChild!;
    expect(chip.className).toContain("min-w-0");
    expect(chip.className).toContain("max-w-full");
    const text = container.querySelector("[data-owner-chip-path]")!;
    expect(text.className).toContain("wrap-anywhere");
    expect(text.className).not.toContain("truncate");
    expect(text.textContent).toBe(path);
  });
});

/** The verdict is the pre-registered checks list's own chip, and the "no
 * decision recorded" state stays a chip beside it. */
describe("AlertRow — a decision-owed row names the verdict in plain words", () => {
  const ROW_NOW = Date.parse("2026-09-23T12:00:00.000Z");
  function owedFlag(verdict: string | null, decisionHome: string | null = null): FlagRecord {
    return {
      id: 41,
      firedAt: "2026-09-20T03:30:00.000Z",
      firstFiredAt: "2026-09-20T03:30:00.000Z",
      occurrences: 1,
      severity: "warn",
      kind: "anomaly",
      metric: "position",
      message: "watch window closed",
      ruleId: "watch-window-closed",
      ruleInputs: { outcome: verdict, metric: "position" },
      correlatedChanges: [],
      disposition: null,
      dispositionAt: null,
      dispositionNote: null,
      snoozeUntil: null,
      ackExpiry: null,
      resolvedAt: null,
      liveness: { state: "awaiting-decision", verdict, decisionHome },
    };
  }
  function renderRow(flag: FlagRecord) {
    return render(
      <AlertList label="Alerts">
        <AlertRow flag={flag} nowMs={ROW_NOW} assetId="northwind.example" />
      </AlertList>,
      { wrapper: MemoryRouter },
    );
  }

  it.each([
    ["kill_confirmed", "Decline confirmed", "▼"],
    ["ship_confirmed", "Improvement confirmed", "▲"],
    ["inconclusive", "No clear result", "="],
    ["unmeasurable", "Could not be measured", "?"],
  ])("shows %s as '%s' with its glyph, never the enum", (verdict, label, glyph) => {
    const { container } = renderRow(owedFlag(verdict));
    const owed = container.querySelector("[data-decision-owed]")!;
    expect(owed).toHaveTextContent(label);
    expect(owed).toHaveTextContent(glyph);
    expect(owed).toHaveTextContent("no decision recorded");
    expect(owed).not.toHaveTextContent(verdict);
    expect(container.textContent).not.toMatch(/[a-z]+_[a-z]+|verdict:/);
  });

  it("says a verdict was recorded when the store holds one the Tower has never heard of", () => {
    const { container } = renderRow(owedFlag("rolled_sideways"));
    const owed = container.querySelector("[data-decision-owed]")!;
    expect(owed).toHaveTextContent("Verdict recorded");
    expect(owed).not.toHaveTextContent("rolled_sideways");
  });

  it("names where the decision lives once one is recorded", () => {
    const { container } = renderRow(owedFlag("kill_confirmed", "ro-abc1"));
    const owed = container.querySelector("[data-decision-owed]")!;
    expect(owed).toHaveTextContent("decision: ro-abc1");
    expect(owed).not.toHaveTextContent("no decision recorded");
  });
});
