import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "./render";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsPayload, TaskHubSpoke } from "@shared/settings";
import { READ_ONLY_DEPLOYMENT, READ_ONLY_TASKS_HINT, type TasksCapabilities, type TaskServiceStatus } from "@shared/tasks";
import type { NewTask } from "@/lib/api";
import type { ExecutiveInsight } from "@shared/asset-detail";

/** The composer and copied MCP fields describe the same task. */

const lane = vi.hoisted(() => ({
  calls: [] as NewTask[],
  keys: [] as (string | undefined)[],
  fail: null as string | null,
  capability: { live: true, reason: null } as TasksCapabilities,
  service: { connected: true, origin: "https://ntasks.example.com", projects: [], required: true } as TaskServiceStatus,
  serviceReads: 0,
  servicePending: null as Promise<TaskServiceStatus> | null,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchTasksCapabilities: async () => lane.capability,
    fetchTaskService: async () => { lane.serviceReads += 1; return lane.servicePending ?? lane.service; },
    fetchTaskProjects: async () => [],
    createTask: async (input: NewTask, key?: string) => {
      lane.calls.push(input);
      lane.keys.push(key);
      if (lane.fail) throw new Error(lane.fail);
      return { id: "md-9zz", project: input.project };
    },
  };
});

const settings = vi.hoisted(() => ({ data: undefined as SettingsPayload | undefined, isPending: false }));
vi.mock("@/hooks/useSettings", () => ({
  useSettings: () => settings,
}));

const toasts = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toasts }));

import {
  FileTaskButton,
  TaskComposer,
  type TaskComposerPrefill,
} from "@/components/TaskComposer";
import { taskHandoffPrefill, taskHandoffSection } from "@/lib/task-handoff";
import { alertTaskHandoff } from "@/lib/attention";
import { findingTaskHandoff } from "@/components/ExecutiveInsightRow";
import { RECOMMENDATION_RECHECK } from "@shared/recommendation-validity";
import { resetTaskSourceMock, taskSourceMock } from "./task-source-mock";

vi.mock("@/hooks/useTaskSource", () => import("./task-source-mock"));

const SPOKES: TaskHubSpoke[] = [
  { asset: "meadow.example", prefix: "md", database: "md", repo: "../meadow.example" },
  { asset: "root-os", prefix: "ro", database: "ro", repo: "." },
];

afterEach(() => {
  resetTaskSourceMock();
  settings.data = undefined;
  settings.isPending = false;
  lane.calls.length = 0;
  lane.keys.length = 0;
  lane.fail = null;
  lane.capability = { live: true, reason: null };
  lane.service = { connected: true, origin: "https://ntasks.example.com", projects: [], required: true };
  lane.serviceReads = 0;
  lane.servicePending = null;
  toasts.success.mockClear();
  toasts.error.mockClear();
});

/** Where the router actually is, so the toast's Open link is asserted by its
 * effect rather than by reading the handler back. */
function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function renderComposer(prefill: TaskComposerPrefill | null = null) {
  const onClose = vi.fn();
  const onFiled = vi.fn();
  const result = render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/assets/meadow.example"]}>
        <Where />
        <TaskComposer
          open
          onClose={onClose}
          prefill={prefill}
          onFiled={onFiled}
          projects={SPOKES}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...result, onClose, onFiled };
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const fileTask = () => screen.getByRole("button", { name: "File task" });

it("waits for the project roster before filing while preserving the linked draft", async () => {
  const client = new QueryClient();
  settings.isPending = true;
  const compose = () => <QueryClientProvider client={client}><MemoryRouter>
    <TaskComposer open onClose={vi.fn()} prefill={{ project: "meadow.example", title: "Review the saved report" }} />
  </MemoryRouter></QueryClientProvider>;
  const view = render(compose());
  fireEvent.change(field("Title"), { target: { value: "Review the revised report" } });
  expect(fileTask()).toBeDisabled();
  fireEvent.keyDown(field("Title"), { key: "Enter" });
  expect(lane.calls).toEqual([]);
  expect(screen.queryByText("Choose the product whose repo this task belongs to.")).toBeNull();

  settings.data = { taskHub: { spokes: SPOKES } } as SettingsPayload;
  settings.isPending = false;
  view.rerender(compose());
  expect(field("Title")).toHaveValue("Review the revised report");
  expect(field("Project")).toHaveValue("meadow.example");
  expect(fileTask()).toBeEnabled();
  fireEvent.click(fileTask());
  await waitFor(() => expect(lane.calls).toEqual([expect.objectContaining({ project: "meadow.example", title: "Review the revised report" })]));
  client.clear();
});

it("refuses a project removed from the roster while its task form is open", async () => {
  const client = new QueryClient();
  const compose = (projects: TaskHubSpoke[]) => <QueryClientProvider client={client}><MemoryRouter>
    <TaskComposer open onClose={vi.fn()} prefill={{ project: "meadow.example", title: "Review the saved report" }} projects={projects} />
  </MemoryRouter></QueryClientProvider>;
  const view = render(compose(SPOKES));
  expect(field("Project").value).toBe("meadow.example");
  view.rerender(compose(SPOKES.filter(row => row.asset !== "meadow.example")));
  fireEvent.click(fileTask());
  expect(lane.calls).toEqual([]);
  expect(await screen.findByText("Choose the product whose repo this task belongs to.")).toBeInTheDocument();
  client.clear();
});

describe('hosted composer fields', () => {
  it('waits for the mapped project, preserves typing and never guesses from a matching product name', async () => {
    lane.capability = { live: true, writable: true, reason: null, projectSelection: true, operations: ['create'] };
    const client = new QueryClient();
    const asset = 'meadow';
    const mapped = { logicalKey: 'meadow-web', prefix: 'md', displayName: 'Meadow', projectId: crypto.randomUUID() };
    const other = { logicalKey: asset, prefix: 'ot', displayName: 'Different product', projectId: crypto.randomUUID() };
    client.setQueryData(['task-projects'], [other, mapped]);
    const metadata = { noticeos_source: 'noticeos-handoff', noticeos_kind: 'finding', noticeos_asset: asset, noticeos_key: 'observed' };
    const prefill = { project: asset, title: 'Check the change', metadata };
    const view = render(<QueryClientProvider client={client}><MemoryRouter>
      <TaskComposer open onClose={vi.fn()} prefill={prefill} />
    </MemoryRouter></QueryClientProvider>);
    try {
      await waitFor(() => expect(lane.serviceReads).toBeGreaterThan(0));
      expect(field('Project').value).toBe('');
      fireEvent.change(field('Title'), { target: { value: 'Recheck this change' } });
      const setMapping = (project: typeof mapped | null) =>
        client.setQueryData(['task-service'], { ...lane.service, projects: [{ asset, prefix: 'md', project }] });
      await act(async () => { setMapping(mapped); });
      await waitFor(() => expect(field('Project').value).toBe(mapped.logicalKey));
      expect(field('Title').value).toBe('Recheck this change');
      await act(async () => { setMapping(null); });
      await waitFor(() => expect(field('Project').value).toBe(''));
      fireEvent.change(field('Project'), { target: { value: mapped.logicalKey } });
      await act(async () => { setMapping(other); });
      expect(field('Project').value).toBe(mapped.logicalKey);
      fireEvent.click(fileTask());
      await waitFor(() => expect(lane.calls).toHaveLength(1));
      expect(lane.calls[0]).toMatchObject({ project: mapped.logicalKey, title: 'Recheck this change', metadata });
    } finally {
      view.unmount();
      client.clear();
    }
  });
  it('retains linked labels/metadata and ordinary fields in a selected hosted project', async () => {
    lane.capability = { live: true, writable: true, reason: null, projectSelection: true, operations: ['create', 'update', 'comment', 'close'] };
    const metadata = { noticeos_source: 'noticeos-handoff', noticeos_kind: 'finding', noticeos_asset: 'meadow.example', noticeos_key: 'observed' };
    renderComposer({ project: 'meadow.example', title: 'Linked finding', labels: ['noticeos'], acceptance: 'Observed result', metadata });
    await waitFor(() => expect(fileTask()).toBeEnabled());
    expect(screen.queryByText('Unavailable in this workspace.')).toBeNull();
    fireEvent.change(field('Parent epic'), { target: { value: 'md-parent' } });
    fireEvent.click(fileTask());
    await waitFor(() => expect(lane.calls).toHaveLength(1));
    expect(lane.calls[0]).toMatchObject({ project: 'meadow.example', title: 'Linked finding', parent: 'md-parent',
      labels: ['noticeos'], acceptance: '- [ ] Observed result', metadata });
  });
  it('does not dispatch linked content through read-only hosted permission', async () => {
    lane.capability = { live: true, writable: false, reason: null, projectSelection: true, operations: ['create'] };
    renderComposer({ project: 'meadow.example', title: 'Linked finding', labels: ['noticeos'], metadata: { noticeos_kind: 'finding' } });
    await screen.findByText(READ_ONLY_TASKS_HINT);
    expect(fileTask()).toBeDisabled(); expect(lane.calls).toEqual([]);
  });
});

/** Read the copied task fields as an MCP client would. */
function parseCommand(markdown: string) {
  return JSON.parse(markdown.match(/`{3,}json\n([\s\S]*?)\n`{3,}/)![1]!) as Omit<NewTask, 'project'>;
}

describe("a finding with an estimate", () => {
  const finding = (revenue?: ExecutiveInsight["revenue"]): ExecutiveInsight => ({
    key: "search-striking-distance", kind: "recommendation", title: "Move “weekly meal plan” into the top results",
    summary: "", whyItMatters: "", primary: { value: "700", label: "Captured impressions" }, confidence: "high",
    windowStart: "2026-07-01", windowEnd: "2026-07-28", evidence: [], sources: ["gsc/page-query"], caveat: "",
    traffic: { unit: "sessions", perMonth: 950, basis: "How it was reached." }, ...(revenue ? { revenue } : {}),
  });

  it("starts the form at its dollars and says so in the task", () => {
    const handoff = findingTaskHandoff(finding({ perMonth: 38, currency: "USD", rate: 0.04 }), "meadow.example")!;
    renderComposer(taskHandoffPrefill(handoff));
    expect(field("Predicted change, a month").value).toBe("38");
    expect(taskHandoffPrefill(handoff)!.description).toContain("Estimated change: ≈ $38 a month.");
    // `create_task` has no such field: a copied task states the estimate in words.
    expect(parseCommand(taskHandoffSection(handoff).join("\n"))).not.toHaveProperty("valuePerMonth");
  });

  it("gives the form no dollars for another currency, or for visits alone", () => {
    const euros = findingTaskHandoff(finding({ perMonth: 38, currency: "EUR", rate: 0.04 }), "meadow.example")!;
    expect(taskHandoffPrefill(euros)).not.toHaveProperty("valuePerMonth");
    expect(taskHandoffPrefill(euros)!.description).toContain("≈ €38 a month");
    const visits = findingTaskHandoff(finding(), "meadow.example")!;
    expect(taskHandoffPrefill(visits)).not.toHaveProperty("valuePerMonth");
    expect(taskHandoffPrefill(visits)!.description).toContain("Estimated change: ≈ 950 visits a month.");
  });
});

describe("a finding about one search or one page", () => {
  const finding: ExecutiveInsight = {
    key: "search-striking-distance", kind: "recommendation", title: "Move “weekly meal plan” into the top results",
    summary: "", whyItMatters: "", primary: { value: "700", label: "Captured impressions" }, confidence: "high",
    windowStart: "2026-07-01", windowEnd: "2026-07-28", evidence: [], sources: ["gsc/page-query"], caveat: "",
  };
  const filed = (scope?: ExecutiveInsight["scope"]) => taskHandoffPrefill(findingTaskHandoff({ ...finding, ...(scope ? { scope } : {}) }, "meadow.example"))!.metadata;

  it.each([
    [{ query: "weekly meal plan" }, "query", "weekly meal plan"], [{ page: "/meal-plan" }, "page", "/meal-plan"], [undefined, "finding", finding.key],
  ] as const)("files %j as a %s task and keeps its rule", (scope, kind, key) => {
    expect(filed(scope)).toMatchObject({ noticeos_kind: kind, noticeos_key: key, noticeos_rule: finding.key });
  });
});

describe("the composer's prefill is the copied MCP task", () => {
  const cases = [
    {
      name: "a finding",
      handoff: findingTaskHandoff({
        key: "search-opportunity",
        kind: "recommendation",
        title: "Expand pages already earning search demand",
        summary: "Several pages earn impressions but capture few clicks.",
        whyItMatters: "Improving these pages can grow qualified discovery.",
        primary: { value: "1,003", label: "Captured impressions" },
        confidence: "high",
        windowStart: "2026-05-01",
        windowEnd: "2026-07-29",
        evidence: [],
        sources: ["gsc/search-analytics"],
        caveat: "Search demand does not prove that every page merits expansion.",
      }, "meadow.example")!,
    },
    {
      name: "an alert row",
      handoff: alertTaskHandoff({
        id: 412,
        asset: "meadow.example",
        assetDisplayName: "Meadow Board",
        severity: "warn",
        kind: "anomaly",
        message: "22 in last24h (avg7d 39.3, P(<=22)~=0.0020)",
        firedAt: "2026-09-01T09:00:00.000Z",
        metric: "signups",
        ruleId: "metric-drop",
        ruleInputs: null,
        correlatedChanges: [],
        occurrences: 1,
        firstFiredAt: "2026-09-01T09:00:00.000Z",
      }),
    },
    {
      name: "a query containing shell metacharacters",
      handoff: {
        asset: "meadow.example",
        kind: "query" as const,
        key: "it's `rm -rf /` $(whoami)",
        rule: "recover",
        title: "Act on “it's `rm -rf /` $(whoami)”",
        summary: "A query nobody should ever have typed.",
        priority: 1,
      },
    },
  ];

  for (const { name, handoff } of cases) {
    it(`files the copied task for ${name}`, async () => {
      const command = taskHandoffSection(handoff).join("\n");
      const parsed = parseCommand(command);
      const prefill = taskHandoffPrefill(handoff)!;

      expect(prefill.title).toBe(parsed.title);
      expect(prefill.labels).toEqual(parsed.labels);
      expect(prefill.metadata).toEqual(parsed.metadata);
      expect(prefill.type).toBe(parsed.type);
      expect(prefill.priority).toBe(parsed.priority);
      expect(prefill.description).toBe(parsed.description);
      expect(command).toContain(JSON.stringify(prefill.project));
      renderComposer(prefill);
      fireEvent.click(fileTask());
      await waitFor(() => expect(lane.calls).toHaveLength(1));
      expect(lane.calls[0]).toEqual({ project: prefill.project, ...parsed });
    });
  }

  it("preserves the complete review context in the copied command and submitted draft after shortening the summary", async () => {
    const applicabilityReview = `${RECOMMENDATION_RECHECK} Analysis saved 2026-08-05T12:00:00.000Z. ${"This source's collection is not proof that the advice is current. ".repeat(8)}Exact linked task md-review was recorded closed, not shipped or resolved.`;
    const handoff = { ...cases[0]!.handoff, title: "Review saved advice ".repeat(20), summary: "Long saved summary. ".repeat(50), applicabilityReview };
    const copied = parseCommand(taskHandoffSection(handoff).join("\n"));
    const prefill = taskHandoffPrefill(handoff)!;
    expect(prefill.title.length).toBeLessThanOrEqual(110);
    expect(prefill.description.indexOf(applicabilityReview)).toBeGreaterThan(0);
    expect(prefill.description.indexOf(applicabilityReview)).toBeLessThanOrEqual(301 + `Evidence: ${window.location.origin}/assets/meadow.example `.length);
    expect(prefill.description).toContain(applicabilityReview);
    expect(copied.description).toBe(prefill.description);
    renderComposer(prefill);
    expect(field("Description").value).toBe(copied.description);
    fireEvent.click(fileTask());
    await waitFor(() => expect(lane.calls).toHaveLength(1));
    expect(lane.calls[0]!.description).toBe(copied.description);
    expect(JSON.parse(JSON.stringify(lane.calls[0])).description).toContain(applicabilityReview);
  });

  it("keeps distinct identities when discovery labels collide", () => {
    const keys = ["meal plan, weekly", "meal plan weekly", "  Meal  Plan Weekly  ", "https://example.com/a?b=1&c=2"];
    const prefills = keys.map(key => taskHandoffPrefill({ ...cases[0]!.handoff, key, rule: "Exact Rule, A" })!);
    expect(prefills[0]!.labels).toEqual(prefills[1]!.labels);
    prefills.forEach((prefill, index) => {
      const copied = parseCommand(taskHandoffSection({ ...cases[0]!.handoff, key: keys[index]!, rule: "Exact Rule, A" }).join("\n"));
      expect(copied.metadata).toEqual(prefill.metadata);
      expect(copied.metadata!.noticeos_key).toBe(keys[index]);
      expect(copied.metadata!.noticeos_rule).toBe("Exact Rule, A");
    });
  });

  it.each(["x".repeat(2049), "bad\nkey", "bad\u202ekey", " "])("omits an identity that cannot round-trip: %s", key => {
    const handoff = { ...cases[0]!.handoff, key };
    expect(taskHandoffPrefill(handoff)).toBeNull();
    expect(taskHandoffSection(handoff)).toEqual([]);
  });

  it("keeps a source evidence URL for every handoff and preserves an explicit deep link", () => {
    for (const kind of ['query', 'page', 'finding', 'alert'] as const) {
      const handoff = { ...cases[0]!.handoff, kind, summary: 'Long summary. '.repeat(50) };
      const prefill = taskHandoffPrefill(handoff)!;
      expect(prefill.description).toContain(`Evidence: ${window.location.origin}/assets/meadow.example`);
      const evidenceUrl = 'https://tower.example.test/assets/meadow.example/search?query=meal%20plan#evidence';
      const linked = { ...handoff, evidenceUrl };
      expect(taskHandoffPrefill(linked)!.description).toContain(`Evidence: ${evidenceUrl}`);
      expect(parseCommand(taskHandoffSection(linked).join("\n")).description).toBe(taskHandoffPrefill(linked)!.description);
    }
  });

  it("copies evidence into the current Cloud workspace without carrying the current page parameters", () => {
    const meta = document.createElement("meta");
    meta.name = "notice-cloud";
    document.head.append(meta);
    const original = window.location.href;
    try {
      const handoff = cases[0]!.handoff;
      window.history.replaceState(null, "", "/east/alerts?filter=latest#report");
      const copied = parseCommand(taskHandoffSection(handoff).join("\n"));
      expect(copied.description).toContain(`Evidence: ${window.location.origin}/east/assets/meadow.example`);
      expect(copied.description).not.toContain("filter=latest");
      for (const path of ["/system", "/demo", "/tasks/signed-in", "/"]) {
        window.history.replaceState(null, "", path);
        expect(taskHandoffPrefill(handoff)!.description).not.toContain("Evidence:");
      }
    } finally {
      meta.remove();
      window.history.replaceState(null, "", original);
    }
  });

  it("names the alert kind and keys on the firing", () => {
    const prefill = taskHandoffPrefill(cases[1]!.handoff)!;
    expect(prefill.metadata.noticeos_kind).toBe("alert");
    expect(prefill.metadata.noticeos_key).toBe("412");
    expect(prefill.metadata.noticeos_rule).toBe("metric-drop");
    expect(prefill.labels).toEqual([
      "noticeos-handoff",
      "asset:meadow.example",
      "rule:metric-drop",
      "key:412",
    ]);
  });

  it("drops both the command and the prefill where it cannot name a repo", () => {
    const unnamed = { ...cases[0]!.handoff, asset: "" };
    expect(taskHandoffSection(unnamed)).toEqual([]);
    expect(taskHandoffPrefill(unnamed)).toBeNull();
  });
});

describe("TaskComposer", () => {
  const prefill = taskHandoffPrefill({
    asset: "meadow.example",
    kind: "finding",
    key: "search-opportunity",
    rule: "search-opportunity",
    title: "Expand pages already earning search demand",
    summary: "From the NoticeOS finding for meadow.example (Recommendation): expand them.",
    priority: 2,
  })!;

  it("opens on the prefill: title, project, priority, locked labels, and what it links to", () => {
    renderComposer(prefill);

    expect(field("Title").value).toBe("Expand pages already earning search demand");
    expect(field("Project").value).toBe("meadow.example");
    // The board's own words, never a P-number.
    expect(field("Priority").value).toBe("2");
    expect(screen.queryByText("P2")).toBeNull();

    for (const label of prefill.labels) {
      const chip = document.querySelector(`[data-composer-locked-label="${label}"]`);
      expect(chip).not.toBeNull();
      // Locked: no remove control on a handoff label, because the join it carries
      // is what puts the filed task back on the row that raised it.
      expect(chip!.querySelector("button")).toBeNull();
    }

    expect(document.querySelector('[data-composer-linked="finding"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("noticeos_source");
  });

  // A prefill carrying the legacy handoff grammar (reindex_*) still says what it
  // links to.
  it("reads the kind of a handoff written under the old grammar", () => {
    renderComposer({ project: "meadow.example", title: "Old handoff", metadata: { reindex_kind: "query", reindex_key: "meal plan" } });
    expect(document.querySelector('[data-composer-linked="query"]')).not.toBeNull();
  });

  it("files exactly what the prefill describes, metadata included", async () => {
    const { onClose, onFiled } = renderComposer(prefill);
    fireEvent.click(fileTask());

    await waitFor(() => expect(lane.calls).toHaveLength(1));
    expect(lane.calls[0]).toEqual({
      project: "meadow.example",
      title: "Expand pages already earning search demand",
      type: "task",
      priority: 2,
      labels: prefill.labels,
      description: prefill.description,
      metadata: prefill.metadata,
    });

    expect(toasts.success).toHaveBeenCalledWith("Filed md-9zz", expect.anything());
    expect(onFiled).toHaveBeenCalledWith({ id: "md-9zz", project: "meadow.example" });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("opens the task's own page from the toast", async () => {
    renderComposer(prefill);
    expect(screen.getByTestId("where").textContent).toBe("/assets/meadow.example");
    fireEvent.click(fileTask());
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());

    // `/tasks/:id` is where every other task id in the Tower leads.
    const options = toasts.success.mock.calls[0]?.[1] as {
      action: { label: string; onClick: () => void };
    };
    expect(options.action.label).toBe("Open");
    options.action.onClick();
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("/tasks/md-9zz"),
    );
  });

  it("carries the operator's own edits and their extra labels", async () => {
    renderComposer(prefill);

    fireEvent.change(field("Title"), { target: { value: "Rewrite the recipes hub" } });
    fireEvent.change(field("Type"), { target: { value: "chore" } });
    fireEvent.change(field("Priority"), { target: { value: "0" } });
    fireEvent.change(field("Parent epic"), { target: { value: "md-1w2" } });
    fireEvent.change(screen.getByLabelText("Done when"), {
      target: { value: "The hub ranks for its own name." },
    });
    fireEvent.change(field("Labels"), { target: { value: "content" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(fileTask());

    await waitFor(() => expect(lane.calls).toHaveLength(1));
    expect(lane.calls[0]).toMatchObject({
      title: "Rewrite the recipes hub",
      type: "chore",
      priority: 0,
      parent: "md-1w2",
      acceptance: "- [ ] The hub ranks for its own name.",
      labels: [...prefill.labels, "content"],
    });
  });

  it("keeps what the operator typed when the row behind it re-renders", () => {
    // A row builds its prefill fresh on every render, so an effect keyed on
    // the prefill object would reset the form whenever anything above it
    // re-rendered and throw the operator's typing away mid-sentence.
    const client = new QueryClient();
    const compose = (p: TaskComposerPrefill) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TaskComposer open onClose={vi.fn()} prefill={p} projects={SPOKES} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { rerender } = render(compose({ ...prefill }));

    fireEvent.change(field("Title"), { target: { value: "My own words" } });
    rerender(compose({ ...prefill }));

    expect(field("Title").value).toBe("My own words");
  });

  it("opens a new task on title, project and priority, with the rest under More", () => {
    renderComposer({ project: "root-os" });
    expect(field("Title")).toHaveFocus();
    expect(field("Project").value).toBe("root-os");
    expect(screen.queryByLabelText("Type")).toBeNull();
    expect(screen.queryByLabelText("Description")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(field("Type").value).toBe("task");
    expect(screen.getByLabelText("Done when")).toBeInTheDocument();
  });

  it("files with Enter from the title", async () => {
    renderComposer({ project: "root-os" });
    fireEvent.change(field("Title"), { target: { value: "Backups keep a year" } });
    fireEvent.keyDown(field("Title"), { key: "Enter" });
    await waitFor(() => expect(lane.calls).toHaveLength(1));
    expect(lane.calls[0]).toMatchObject({ project: "root-os", title: "Backups keep a year", priority: 2 });
  });

  it("opens More by itself when a handoff filled what lives there", () => {
    renderComposer(prefill);
    expect(screen.getByRole("button", { name: "More" })).toHaveAttribute("aria-expanded", "true");
    expect(field("Type")).toBeInTheDocument();
  });

  it("refuses to file without a project, and says so on the field", async () => {
    renderComposer(null);
    fireEvent.change(field("Title"), { target: { value: "Something worth doing" } });
    fireEvent.click(fileTask());

    expect(
      await screen.findByText("Choose the product whose repo this task belongs to."),
    ).toBeInTheDocument();
    expect(lane.calls).toHaveLength(0);
  });

  it("refuses to file without a title", async () => {
    renderComposer(null);
    fireEvent.change(field("Project"), { target: { value: "root-os" } });
    fireEvent.click(fileTask());

    expect(
      await screen.findByText("A task needs a title somebody could read cold."),
    ).toBeInTheDocument();
    expect(lane.calls).toHaveLength(0);
  });

  it("refuses an epic that belongs to another spoke", async () => {
    renderComposer(prefill);
    fireEvent.change(field("Parent epic"), { target: { value: "ro-l1ed" } });
    fireEvent.click(fileTask());

    expect(
      await screen.findByText("An epic in meadow.example starts with `md-`."),
    ).toBeInTheDocument();
    expect(lane.calls).toHaveLength(0);
  });

  it("shows bd's own refusal rather than a wording invented here", async () => {
    lane.fail = "bd: unknown parent md-nope";
    const { onClose } = renderComposer(prefill);
    fireEvent.click(fileTask());

    expect(await screen.findByText("bd: unknown parent md-nope")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("sends the same draft again under the same retry key, and an edited one under a new key", async () => {
    lane.fail = "The answer was lost.";
    renderComposer(prefill);
    const file = async (attempt: number) => {
      fireEvent.click(fileTask());
      await waitFor(() => expect(lane.keys).toHaveLength(attempt));
      await waitFor(() => expect(fileTask()).toBeEnabled());
    };
    await file(1);
    await file(2);
    fireEvent.change(field("Title"), { target: { value: "Another title" } });
    await file(3);

    const [first, again, edited] = lane.keys;
    expect(first).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/);
    expect(again).toBe(first);
    expect(lane.calls[1]).toEqual(lane.calls[0]);
    expect(edited).not.toBe(first);
    expect(lane.calls[2]).not.toHaveProperty("idempotencyKey");
  });
});

describe("FileTaskButton", () => {
  const render1 = (props: Parameters<typeof FileTaskButton>[0], client = new QueryClient()) => {
    return { client, ...render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <FileTaskButton {...props} />
          <Where />
        </MemoryRouter>
      </QueryClientProvider>,
    ) };
  };

  it("opens the composer, and mounts no form until it does", async () => {
    render1({ prefill: null, projects: SPOKES });

    expect(screen.queryByRole("dialog")).toBeNull();
    const trigger = screen.getByRole("button", { name: "File task" });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "File a task" })).toBeInTheDocument();
  });

  it("is disabled with what to do where nothing can write", () => {
    const client = new QueryClient();
    client.setQueryData(["tasks-live"], { live: false, reason: READ_ONLY_DEPLOYMENT });
    render1({ prefill: null, projects: SPOKES }, client);

    const button = screen.getByRole("button", { name: "File task" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", READ_ONLY_TASKS_HINT);
  });

  it("keeps filing available through the live lane before the snapshot connection answers", async () => {
    taskSourceMock.connected = null;
    const onOpen = vi.fn();
    render1({ prefill: null, projects: SPOKES, onOpen });
    await waitFor(() => expect(screen.getByRole("button", { name: "File task" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "File task" }));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("keeps the read-only hint when a disconnected service is cached on a nonwritable lane", () => {
    const client = new QueryClient();
    client.setQueryData(["tasks-live"], { live: false, reason: READ_ONLY_DEPLOYMENT });
    client.setQueryData(["task-service"], { connected: false, origin: null, projects: null, required: true });
    render1({}, client);
    const button = screen.getByRole("button", { name: "File task" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", READ_ONLY_TASKS_HINT);
    expect(lane.serviceReads).toBe(0);
  });

  it("blocks filing without Ntasks and identifies where to connect it", async () => {
    lane.service = { connected: false, origin: null, projects: null, required: true };
    const onOpen = vi.fn();
    render1({ projects: SPOKES, onOpen });
    const button = screen.getByRole("button", { name: "File task" });
    await waitFor(() => expect(button).toHaveAttribute("title", expect.stringContaining("Settings → Task projects")));
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    const setup = screen.getByRole("link", { name: "Connect Ntasks" });
    expect(setup).toHaveAttribute("href", "/settings/task-projects");
    fireEvent.click(setup);
    expect(screen.getByTestId("where")).toHaveTextContent("/settings/task-projects");
  });

  it("blocks an open composer when a delayed service response reports no connection, keeping the draft", async () => {
    let answer!: (status: TaskServiceStatus) => void;
    lane.servicePending = new Promise(resolve => { answer = resolve; });
    const { client } = render1({ projects: SPOKES, prefill: { project: "meadow.example", title: "Review the report" } });
    const trigger = screen.getByRole("button", { name: "File task" });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "File a task" });
    const title = within(dialog).getByLabelText("Title");
    fireEvent.change(title, { target: { value: "Review the revised report" } });
    await act(async () => answer({ connected: false, origin: null, projects: null, required: true }));
    const submit = within(dialog).getByRole("button", { name: "File task" });
    await waitFor(() => expect(submit).toBeDisabled());
    expect(within(dialog).getByRole("link", { name: "Settings → Task projects" })).toHaveAttribute("href", "/settings/task-projects");
    fireEvent.click(submit);
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.keyDown(title, { key: "Enter", ctrlKey: true });
    expect(lane.calls).toEqual([]);
    expect(title).toHaveValue("Review the revised report");

    await act(async () => { client.setQueryData(["task-service"], { connected: true, origin: "https://ntasks.example.com", projects: [], required: true }); });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(lane.calls).toEqual([expect.objectContaining({ title: "Review the revised report" })]));
  });

  it("names what it is filing, so a table of them does not read as one button", () => {
    render1({ prefill: null, subject: "/recipes" });
    expect(
      screen.getByRole("button", { name: "File task for /recipes" }),
    ).toBeInTheDocument();
  });
});
