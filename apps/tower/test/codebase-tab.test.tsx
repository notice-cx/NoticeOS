import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "./render";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssetDetailPayload } from "@shared/asset-detail";
import { AssetDetailRoute } from "@/routes/AssetDetailRoute";
import { everyTabPayload } from "./asset-detail-fixture";
import { codebaseReport, NO_CODEBASE } from "./codebase-fixture";
import { loadAssetTabs } from "./lazy-code";
import { stubJsonFetch } from "./stub-fetch";
import { TASK_SERVICE_KEY } from "@/hooks/useTaskService";
import { TASK_PROJECTS_PATH } from "@shared/tasks";
import { releaseAnnotationNote } from '@noticeos/contract/release-annotations';
import { timelineAnnotations } from '@/routes/asset-detail/shared';

vi.mock("@/hooks/useTaskSource", () => import("./task-source-mock"));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

/**
 * The Codebase tab as drawn: the answer, five figures, the chart with its
 * visitors, the findings each with Make a task, and before the first report
 * the ways to send one filled in for this site.
 */

const NOW = Date.parse("2026-07-05T14:00:00.000Z");

function renderCodebase(payload: AssetDetailPayload, connected = true) {
  stubJsonFetch(payload);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["tasks-live"], { live: true, reason: null });
  client.setQueryData(TASK_SERVICE_KEY, { required: true, connected });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/assets/meadow.example/codebase"]}>
        <Routes>
          <Route path="/assets/:id/:tab?" element={<AssetDetailRoute />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeAll(loadAssetTabs);

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("Codebase tab with reports", () => {
  it('aligns dense release markers across code, users and collected product behavior using the page range', async () => {
    const payload = everyTabPayload();
    payload.metrics = [{ name: 'plans_created', last24h: 4, avg7d: 3, total: 100,
      series: [{ t: '2026-07-03', v: 2 }, { t: '2026-07-05', v: 4 }] }];
    payload.annotations.items = [1, 2].map(n => ({ id: n, at: `2026-07-03T1${n}:00:00Z`, kind: 'external', ref: String(n).repeat(40),
      note: releaseAnnotationNote({ source: 'releases.jsonl', sequence: n, id: String(n).repeat(64), commit: String(n).repeat(40), recordedAt: `2026-07-03T1${n}:00:00Z`, supersedes: [], counts: { added: 1, changed: 2, removed: 0, total: 3 } }) }));
    const { container } = renderCodebase(payload);
    const chart = await waitFor(() => { const node = container.querySelector<HTMLElement>('[data-codebase-chart]'); expect(node).not.toBeNull(); return node!; });
    fireEvent.click(within(chart).getByRole('button', { name: 'Visitors' }));
    fireEvent.click(within(chart).getByRole('button', { name: 'Product use' }));
    const charts = chart.querySelectorAll('[data-hero-chart]');
    expect(charts).toHaveLength(3);
    for (const one of charts) expect(within(one as HTMLElement).getByRole('button', { name: /2 events on/ })).toBeInTheDocument();
    fireEvent.click(within(charts[2] as HTMLElement).getByRole('button', { name: /2 events on/ }));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Deployment unconfirmed');
    expect(screen.getByRole('tooltip')).toHaveTextContent('Pages: 1 added, 2 changed, 0 removed');
    expect(screen.getByRole('tooltip')).toHaveTextContent('Recorded 11:00 AM UTC');
    expect(screen.getByRole('tooltip')).not.toHaveTextContent('1'.repeat(40));
    expect(screen.getByRole('tooltip')).not.toHaveTextContent('2026-07-03T');
    fireEvent.keyDown(screen.getByRole('tooltip'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '90d' }));
    expect(chart).toHaveTextContent('Dates in UTC');
    expect(within(chart).getAllByRole('img', { name: /over the last 90 days$/ })).toHaveLength(3);
  });

  it('keeps absent behavior unavailable and places markers in the requested reporting calendar', async () => {
    const payload = everyTabPayload(); payload.metrics = [];
    renderCodebase(payload);
    fireEvent.click(await screen.findByRole('button', { name: 'Product use' }));
    expect(screen.getByText('No product behavior has been reported.')).toBeInTheDocument();
    const items = [{ id: 1, at: '2026-07-03T01:00:00Z', kind: 'deploy' as const, ref: 'a'.repeat(40), note: 'New release' }];
    expect(timelineAnnotations(items, 'America/Los_Angeles')[0]?.date).toBe('2026-07-02');
    expect(timelineAnnotations(items, 'UTC')[0]?.date).toBe('2026-07-03');
  });
  it("opens on the answer, then five figures with their change and meaning", async () => {
    const { container } = renderCodebase(everyTabPayload());
    const answer = await waitFor(() => {
      const node = container.querySelector<HTMLElement>("[data-codebase-answer]");
      expect(node).not.toBeNull();
      return node!;
    });
    expect(answer.querySelector("h2")?.textContent).toMatch(/^The code grew 5\.2% in 28 days/);
    const labels = [...container.querySelectorAll("[data-kpi]")].map((node) => node.getAttribute("data-kpi"));
    expect(labels).toEqual([
      "Lines of code", "Repeated code", "Unused code", "Hard-to-change functions", "Test coverage by size",
      "Build", "Tests", "Vulnerable packages",
    ]);
    const lines = container.querySelector<HTMLElement>('[data-kpi="Lines of code"]')!;
    expect(lines.textContent).toContain("48,210");
    expect(within(lines).getByLabelText("5.2% up vs Jun 7, 28 days before")).toBeInTheDocument();
    const unused = container.querySelector<HTMLElement>('[data-kpi="Unused code"]')!;
    expect(unused.textContent).toContain("9 files, 44 shared pieces");
    expect(container.querySelector('[data-kpi="Test coverage by size"]')!.textContent).toContain("1.0×the code");
    fireEvent.click(within(container.querySelector<HTMLElement>('[data-kpi="Repeated code"]')!).getByRole("button", { name: "About Repeated code" }));
    expect(await screen.findByRole("tooltip")).toBeVisible();
  });

  it("shows Not measured with the report's own reason", async () => {
    const payload = everyTabPayload();
    const report = codebaseReport("meadow.example", "2026-07-05", { code_lines: 900, files: 12 });
    report.byLanguage = [{ language: "Go", files: 12, code_lines: 900 }];
    report.unmeasured = { unused_files: "Unused code is checked in JavaScript, TypeScript and Python only." };
    report.findings = { duplicates: [], complexFunctions: [], unused: [], largestFiles: [] };
    payload.codebase = { history: [], latest: { date: "2026-07-05", revision: 1, receivedAt: "2026-07-05T03:13:00.000Z", report } };
    const { container } = renderCodebase(payload);
    const unused = await waitFor(() => {
      const node = container.querySelector<HTMLElement>('[data-kpi="Unused code"]');
      expect(node).not.toBeNull();
      return node!;
    });
    expect(unused.textContent).toContain("Not measured");
    expect(unused.textContent).toContain("Unused code is checked in JavaScript, TypeScript and Python only.");
    expect(container.querySelector("[data-codebase-answer] h2")?.textContent).toBe("The code has 900 lines.");
  });

  it("offers one setup link instead of unavailable filing buttons when Ntasks is disconnected", async () => {
    const { container } = renderCodebase(everyTabPayload(), false);
    const link = await screen.findByRole("link", { name: /Connect Ntasks to create tasks/ });
    expect(link).toHaveAttribute("href", TASK_PROJECTS_PATH);
    expect(container.querySelector("[data-codebase-findings] [data-file-task]")).toBeNull();
  });

  it("draws visitors under the code's chart on request, and every finding offers Make a task", async () => {
    const { container } = renderCodebase(everyTabPayload());
    const chart = await waitFor(() => {
      const node = container.querySelector<HTMLElement>("[data-codebase-chart]");
      expect(node).not.toBeNull();
      return node!;
    });
    expect(chart.querySelectorAll("[data-hero-chart]")).toHaveLength(1);
    fireEvent.click(within(chart).getByRole("button", { name: "Visitors" }));
    expect(chart.querySelectorAll("[data-hero-chart]")).toHaveLength(2);
    const findings = container.querySelector<HTMLElement>("[data-codebase-findings]")!;
    expect(within(findings).getByText("src/a.ts and src/b.ts")).toBeInTheDocument();
    expect(within(findings).getByText("complexity 41")).toBeInTheDocument();
    expect(within(findings).getByRole("button", { name: "Make a task for src/a.ts and src/b.ts" })).toBeInTheDocument();
    expect(within(findings).getByRole("button", { name: "Make a task for left-pad" })).toBeInTheDocument();
    expect(container.querySelector("[data-codebase-languages]")?.textContent).toContain("TypeScript");
  });
});

describe("Codebase tab checks from the asset's workflow", () => {
  it("shows the build and tests as passed or failed and the vulnerable packages as a count, with Make a task", async () => {
    const payload = everyTabPayload();
    const report = codebaseReport("meadow.example", "2026-07-05", { code_lines: 900, build_passed: 1, tests_passed: 0, vulnerable_dependencies: 3 });
    payload.codebase = { history: [], latest: { date: "2026-07-05", revision: 1, receivedAt: "2026-07-05T03:13:00.000Z", report } };
    const { container } = renderCodebase(payload);
    const checks = await waitFor(() => {
      const node = container.querySelector<HTMLElement>("[data-codebase-checks]");
      expect(node).not.toBeNull();
      return node!;
    });
    expect(checks.querySelector('[data-kpi="Build"]')!.textContent).toContain("Passed");
    const tests = checks.querySelector<HTMLElement>('[data-kpi="Tests"]')!;
    expect(tests.textContent).toContain("Failed");
    expect(checks.querySelector('[data-kpi="Vulnerable packages"]')!.textContent).toContain("3");
    fireEvent.click(within(tests).getByRole("button", { name: "About Tests" }));
    expect(await screen.findByRole("tooltip")).toBeVisible();
    const findings = container.querySelector<HTMLElement>("[data-codebase-findings]")!;
    expect(within(findings).getByText("3 packages have a known vulnerability")).toBeInTheDocument();
    expect(within(findings).getByRole("button", { name: "Make a task for vulnerable packages" })).toBeInTheDocument();
  });

  it("reads each check the workflow did not send as Not measured, with no task", async () => {
    const payload = everyTabPayload();
    const report = codebaseReport("meadow.example", "2026-07-05", { code_lines: 900 });
    report.unmeasured = { vulnerable_dependencies: "The workflow sent no package audit." };
    payload.codebase = { history: [], latest: { date: "2026-07-05", revision: 1, receivedAt: "2026-07-05T03:13:00.000Z", report } };
    const { container } = renderCodebase(payload);
    const checks = await waitFor(() => {
      const node = container.querySelector<HTMLElement>("[data-codebase-checks]");
      expect(node).not.toBeNull();
      return node!;
    });
    expect(checks.querySelectorAll("[data-codebase-unmeasured]")).toHaveLength(3);
    expect(checks.querySelector('[data-kpi="Vulnerable packages"]')!.textContent).toContain("The workflow sent no package audit.");
    const findings = container.querySelector<HTMLElement>("[data-codebase-findings]")!;
    expect(findings.querySelector("[data-codebase-vulnerable]")).toBeNull();
    expect(within(findings).getByText("Not measured · The workflow sent no package audit.")).toBeInTheDocument();
  });
});

describe("Codebase tab test checks", () => {
  async function testChecks(checks: { name: string }[] | undefined) {
    const payload = everyTabPayload();
    const report = codebaseReport("meadow.example", "2026-07-05", { code_lines: 900 });
    if (checks) report.checks = checks;
    payload.codebase = { history: [], latest: { date: "2026-07-05", revision: 1, receivedAt: "2026-07-05T03:13:00.000Z", report } };
    const { container } = renderCodebase(payload);
    return waitFor(() => {
      const node = container.querySelector<HTMLElement>("[data-codebase-test-checks]");
      expect(node).not.toBeNull();
      return node!;
    });
  }

  it("lists each check the site's workflow reported", async () => {
    const section = await testChecks([{ name: "unit tests" }, { name: "browser journeys" }]);
    expect(section.dataset.codebaseTestChecks).toBe("listed");
    expect(within(section).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["unit tests", "browser journeys"]);
  });

  it("tells a reported empty list apart from a report that named no checks", async () => {
    const none = await testChecks([]);
    expect(none.dataset.codebaseTestChecks).toBe("none");
    expect(none.textContent).toContain("None. The workflow that sends this report says it runs no test checks.");
    cleanup();
    const unknown = await testChecks(undefined);
    expect(unknown.dataset.codebaseTestChecks).toBe("unknown");
    expect(unknown.textContent).toContain("Not reported.");
    expect(within(unknown).queryByRole("listitem")).toBeNull();
  });
});

describe("Codebase tab before the first report", () => {
  it("names the ways to send one, filled in for this asset", async () => {
    const payload = everyTabPayload();
    payload.codebase = NO_CODEBASE;
    const { container } = renderCodebase(payload);
    await waitFor(() => expect(container.querySelector("[data-codebase-setup]")).not.toBeNull());
    expect(container.querySelector("[data-codebase-answer] h2")?.textContent).toBe("The code has not been measured yet.");
    expect(container.querySelectorAll("[data-kpi]")).toHaveLength(0);
    const workflow = container.querySelector("[data-codebase-workflow]")!.textContent!;
    expect(workflow).toContain('asset: "meadow.example"');
    expect(workflow).toContain("ingest-url: ${{ secrets.NOTICEOS_INGEST_URL }}");
    expect(screen.getByRole("button", { name: "Central pull · coming later" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Local command" }));
    expect(container.querySelector("[data-codebase-command]")?.textContent)
      .toBe("pnpm os:codebase-report -- --asset meadow.example --repo /path/to/your/code");
  });
});
