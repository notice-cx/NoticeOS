import type { NtasksAppProps } from "@notice-cx/ntasks-ui";
import { createFixtureTasksApi } from "@notice-cx/ntasks-ui/fixture";
import { readAgentStats } from "@noticeos/contract/agent-stats";
import { taskChoiceOf, taskChoicesOf } from "@noticeos/contract/task-choices";
import { waitsOnPerson } from "@noticeos/contract/task-gate";
import { emptyWorkHistory, WORK_OWNER, WORK_POLL_CADENCE_HOURS, type WorkEvent, type WorkPayload, type WorkProject } from "@shared/work";
import { SAMPLE_BOARD_DAYS, sampleTasks, type Row, type Seed } from "./task-sample";
import { advanceTrailTest, buttonDecision, buttonTest, mapDecision, mapTest, stage, startTrailTest, type ReadingDay } from "./trail-test";

type Api = NonNullable<NtasksAppProps["api"]>;
type Project = Seed["projects"][number];
const key = "notice:demo:tasks:1";
const operations = ["create", "comment", "close", "respond", "choose", "dismiss", "resolve", "decline"];

function isFollowUp(row: Row) {
  return row.id === buttonDecision || row.id === buttonTest;
}

function restore(seed: Seed, now: number, fixture: Api) {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (stored?.now !== now || !Array.isArray(stored.tasks) || !Array.isArray(stored.comments)) return;
    const tasks: Row[] = [...stored.tasks, ...(stored.followUp ?? [])];
    const originals = new Set(seed.tasks.map(row => row.id));
    if (new Set(tasks.map(row => row.id)).size !== tasks.length ||
      !seed.tasks.every(original => tasks.some(row => row.id === original.id && row.project === original.project))) return;
    for (const row of tasks) {
      if (!seed.projects.some(p => p.logicalKey === row.project && row.id.startsWith(p.prefix + "-"))
        || typeof row.title !== "string" || !row.title.trim() || typeof row.description !== "string" || typeof row.status !== "string"
        || !Array.isArray(row.labels) || !row.labels.every(label => typeof label === "string")
        || !Array.isArray(row.dependencies) || !row.dependencies.every(edge => typeof edge?.id === "string")
        || (row.assignee != null && typeof row.assignee !== "string")
        || (row.choices && !taskChoicesOf(row.choices)) || (row.choice && !taskChoiceOf(row.choice))) return;
    }
    const comments: Seed["comments"] = new Map(stored.comments);
    for (const entries of comments.values()) {
      if (!Array.isArray(entries) || !entries.every(comment => typeof comment?.text === "string")) return;
    }
    // With a fixed clock, the fixture reuses its IDs after a refresh. Its
    // top-level creates append synchronously and advance a private counter.
    // Replay those in order, then replace the copies with the saved rows.
    // Child IDs already count the restored siblings under each parent.
    const roots = tasks.filter(row => !row.parent && !originals.has(row.id) && !isFollowUp(row));
    const replay = Promise.all(roots.map(({ project, title }) => fixture.createTask({ project, title })));
    seed.tasks = tasks;
    seed.comments = comments;
    // Older visits started the test without recording the agent handoff.
    const test = tasks.find(row => row.id === mapTest);
    const decision = tasks.find(row => row.id === mapDecision);
    if (test?.status === "in_progress" && test.assignee === "agent:Codex" &&
      decision?.choice?.option === "a" && decision.closedAt) {
      startTrailTest(seed, test, decision.closedAt);
    }
    return replay.then(created => created.every((row, i) => row.id === roots[i]?.id), () => false);
  } catch { /* Keep the initial board if tab storage is unavailable. */ }
}

/** The results behind the agents' totals, newest first: the closes of tasks
 * agents hold, over the days those totals count (`readAgentStats`). An
 * answered decision is the visitor's own work. */
function agentResults(closed: readonly Omit<Row, "project">[], nowMs: number): WorkEvent[] {
  return closed.flatMap(({ id, title, issueType, assignee, assigneeModel, closedAt, closeReason, resolution }): WorkEvent[] => {
    const at = Date.parse(closedAt ?? "");
    if (!closedAt || !assignee?.startsWith("agent:") || issueType === "decision" || issueType === "gate"
      || !(at > nowMs - SAMPLE_BOARD_DAYS * 86_400_000 && at <= nowMs)) return [];
    return [{ kind: "closed", taskId: id, title, by: assignee, model: assigneeModel ?? null, at: closedAt, evidence: closeReason ?? null,
      ...(resolution && resolution !== "done" ? { resolution } : {}) }];
  }).sort((a, b) => b.at.localeCompare(a.at));
}

async function projectWork(api: Api, project: Project, nowMs: number): Promise<WorkProject> {
  const board = await api.board(project.logicalKey);
  const tasks = board.tasks.filter(row => row.issueType !== "epic");
  const by = (status: string) => tasks.filter(row => row.status === status);
  const ready = tasks.filter(row => row.ready), waiting = tasks.filter(waitsOnPerson);
  const inProgress = by("in_progress"), blocked = by("blocked"), deferred = by("deferred"), recentlyClosed = by("closed");
  const agents = new Set([...inProgress, ...blocked, ...recentlyClosed].map(task => task.assignee));
  return {
    asset: project.logicalKey, prefix: project.prefix, name: project.displayName, ok: true, error: null,
    ready, waiting, inProgress, blocked, deferred, recentlyClosed, priorities: null, epics: [], history: emptyWorkHistory(),
    counts: {
      ready: ready.length, waiting: waiting.length, inProgress: inProgress.length, blocked: blocked.length,
      closedRecent: recentlyClosed.length, open: by("open").length + blocked.length, deferred: deferred.length,
      highPriority: tasks.filter(task => task.priority <= 1 && task.status !== "closed").length,
    },
    workers: [...agents].flatMap(id => !id ? [] : [{
      id, model: tasks.find(row => row.assignee === id)?.assigneeModel ?? null,
      closedRecent: recentlyClosed.filter(row => row.assignee === id).length,
      inProgress: inProgress.filter(row => row.assignee === id).length,
    }]),
    recentWork: agentResults(recentlyClosed, nowMs),
  };
}

// Only a selected change starts a dependent agent. An answer in the visitor's
// own words needs interpretation, so it cannot stand in for that choice.
function followDecisions(seed: Seed) {
  for (const task of seed.tasks) {
    if (task.status !== "blocked") continue;
    const decision = seed.tasks.find(d => d.project === task.project && d.issueType === "decision"
      && task.dependencies.some(edge => edge.type === "blocks" && edge.id === d.id));
    if (decision?.status !== "closed") continue;
    task.status = decision.choice?.option === "a" ? "in_progress" : "deferred";
    task.updatedAt = decision.closedAt;
    if (task.status === "in_progress") {
      task.startedAt = decision.closedAt;
      task.lastActivityAt = decision.closedAt;
      if (task.id === mapTest && decision.closedAt) startTrailTest(seed, task, decision.closedAt);
    }
  }
}

export function createSampleWork(changed: () => void, nowMs: number) {
  const readAt = new Date(nowMs).toISOString();
  const listeners = new Set<() => void>();
  function notify() {
    changed();
    for (const listener of listeners) listener();
  }
  let generation = 0;
  function open(resume: boolean) {
    const version = ++generation;
    const seed = sampleTasks(nowMs);
    const fixture = createFixtureTasksApi({ now: () => nowMs, workspaces: [{
      workspaceId: "d8daabdb-8f14-48ae-89ec-111111111111", name: "Demo", role: "member",
      seed, members: [], invitations: [],
    }] });
    const replayed = resume ? restore(seed, nowMs, fixture) : undefined;
    // An answer starts or parks the follow-up immediately. Neither is available to
    // claim, so show the linked task's actual status instead of a readiness prediction.
    const capabilities = async () => ({ ...(await fixture.capabilities()), operations, decisionImpact: false });
    async function write<T>(perform: () => Promise<T>) {
      if (version !== generation) throw new Error("This demo has been reset.");
      const result = await perform();
      if (version !== generation) return result;
      followDecisions(seed);
      // A previous release replays every unfamiliar root as a visitor-created
      // task. Keep the generated pair separate so a rollback preserves its ID sequence.
      try {
        sessionStorage.setItem(key, JSON.stringify({
          now: nowMs, tasks: seed.tasks.filter(row => !isFollowUp(row)),
          followUp: seed.tasks.filter(isFollowUp), comments: [...seed.comments],
        }));
      } catch { /* This visit still works in memory. */ }
      notify();
      return result;
    }
    function answer(id: string, project: string, shown: string | null | undefined, perform: () => Promise<void>) {
      if (version !== generation) return Promise.reject(new Error("This demo has been reset."));
      const row = seed.tasks.find(task => task.id === id && task.project === project);
      if (!row || (shown ?? null) !== (row.proposalVersion ?? null)) return Promise.reject(new Error("Check the current decision first."));
      if (row.status === "closed") return Promise.reject(new Error("This decision already has an answer."));
      return write(perform);
    }
    // The pinned UI reads these presentation options from the injected API.
    const api: Api & { rememberWorkspace: false; sampleNow: number } = {
      ...fixture, rememberWorkspace: false, sampleNow: nowMs, capabilities,
      createTask: (...args) => write(async () => {
        if (replayed && !await replayed) throw new Error("Reset this demo before adding more tasks.");
        return fixture.createTask(...args);
      }),
      comment: (...args) => write(() => fixture.comment(...args)),
      closeTask: (...args) => write(() => fixture.closeTask(...args)),
      choose: (...args) => answer(args[0], args[1], args[4]?.proposalVersion, () => fixture.choose(...args)),
      respond: (...args) => answer(args[0], args[1], args[3]?.proposalVersion, () => fixture.respond(...args)),
      dismiss: (...args) => answer(args[0], args[1], args[3]?.proposalVersion, () => fixture.dismiss(...args)),
      resolveGate: (...args) => answer(args[0], args[1], args[3]?.proposalVersion, () => fixture.resolveGate(...args)),
      declineGate: (...args) => answer(args[0], args[1], args[2]?.proposalVersion, () => fixture.declineGate!(...args)),
    };
    const catalog = seed.projects;
    const projects = () => Promise.all(catalog.map(project => projectWork(api, project, nowMs)));
    const json = Response.json.bind(Response);
    async function request({ pathname, searchParams }: URL, init?: RequestInit): Promise<Response | undefined> {
      if (!/^\/api\/(?:work|tasks|gates)(?:\/|$)/u.test(pathname)) return;
      const method = init?.method ?? "GET";
      const bad = () => json({ error: "This task action is unavailable." }, { status: 400 });
      try {
        if (method === "GET") {
          if (pathname === "/api/work") return json({
            generatedAt: readAt, capturedAt: readAt, pollCadenceHours: WORK_POLL_CADENCE_HOURS, owner: WORK_OWNER,
            historyDays: 0, projects: await projects(),
          } satisfies WorkPayload);
          if (pathname === "/api/tasks/capabilities") return json(await capabilities());
          if (pathname === "/api/tasks/projects") return json({ projects: catalog });
          if (pathname === "/api/tasks/service") return json({ connected: true, writable: true, origin: null,
            projects: catalog.map(project => ({ asset: project.logicalKey, prefix: project.prefix, project })) });
          const project = searchParams.get("project");
          if (pathname === "/api/tasks/agent-stats") {
            const boards = catalog.filter(p => !project || p.logicalKey === project).map(p => ({
              project: p.logicalKey, tasks: seed.tasks.filter(row => row.project === p.logicalKey && row.assignee?.startsWith("agent:")),
            }));
            return json({ readAt, projects: boards.length, broken: [], stats: readAgentStats(boards, nowMs) });
          }
          if (pathname === "/api/tasks" && project) {
            const board = await api.board(project);
            const statuses = searchParams.get("status")?.split(",");
            return json({ ...board, tasks: board.tasks.filter(row => !statuses || statuses.includes(row.status)) });
          }
          const id = /^\/api\/tasks\/([^/]+)$/u.exec(pathname)?.[1];
          if (id?.includes("-")) return json(await api.task(id, project ?? seed.tasks.find(row => row.id === id)?.project ?? ""));
        }
        if (method !== "POST" || typeof init?.body !== "string") return;
        const body = JSON.parse(init.body);
        if (!body || typeof body !== "object" || Array.isArray(body) || ("project" in body && "projectId" in body)) return bad();
        const project = catalog.find(p => p.logicalKey === body.project || p.projectId === body.projectId)?.logicalKey;
        if (!project) return bad();
        if (pathname === "/api/tasks") {
          if (typeof body.title !== "string" || (body.labels && !Array.isArray(body.labels))) return bad();
          return json(await api.createTask({ ...body, project }));
        }
        const match = /^\/api\/(tasks|gates)\/([^/]+)\/([a-z]+)$/u.exec(pathname);
        if (!match) return;
        const id = match[2]!;
        switch (match[1] + "/" + match[3]) {
          case "tasks/choose": await api.choose(id, project, body.option, body.note, body); break;
          case "tasks/respond": if (!body.response?.trim()) return bad(); await api.respond(id, project, body.response, body); break;
          case "tasks/dismiss": await api.dismiss(id, project, body.reason, body); break;
          case "tasks/comments": if (!body.text?.trim()) return bad(); await api.comment(id, project, body.text); break;
          case "tasks/close": if (!body.reason?.trim()) return bad(); await api.closeTask(id, project, body.reason, body); break;
          case "gates/resolve": await api.resolveGate(id, project, body.reason, body); break;
          case "gates/decline": await api.declineGate!(id, project, body); break;
          default: return;
        }
        return json({ ok: true });
      } catch { return bad(); }
    }
    return {
      api, request, projects,
      stage: () => stage(seed),
      advance: (day: ReadingDay) => write(async () => advanceTrailTest(seed, day, readAt)),
    };
  }
  let active = open(true);
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    stage: () => active.stage(),
    advance: (day: ReadingDay) => active.advance(day),
    get api() { return active.api; },
    projects: () => active.projects(),
    request: (url: URL, init?: RequestInit) => active.request(url, init),
    reset() {
      try { sessionStorage.removeItem(key); } catch { /* This visit only used memory. */ }
      active = open(false);
      notify();
    },
  };
}
