// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { handleTasksRequest } from "../vite/task-lane";
import { TaskServiceAppRefused, TaskServiceUnavailable, type TaskService, type TaskServiceCall } from "../../../scripts/task-service.mjs";

// The Tower's task routes while tasks live in Ntasks (vite/task-service-lane.ts).
// Ntasks is a scripted TaskService here.

const PROJECT = { projectId: "8b3adafa-0d35-8bd9-b981-7a238b7cf410", logicalKey: "example.com", displayName: "Example", prefix: "ex" };
const BOARD = { project: "example.com", prefix: "ex", repo: "", readAt: "2026-11-06T10:00:00.000Z", closedSince: "2026-10-30",
  tasks: [{ id: "ex-1", title: "From Ntasks", status: "open" }], epics: [], actors: [] };
const DETAIL = { project: "example.com", prefix: "ex", repo: "", readAt: "2026-11-06T10:00:00.000Z", task: { id: "ex-1" }, comments: [], actors: [], proposal: "[]" };

let cacheDir: string;
beforeEach(async () => { cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "task-service-lane-")); });
afterEach(async () => { await fs.rm(cacheDir, { recursive: true, force: true }); });

/** A task service that answers `answer(call)`; `down` makes every call unanswered. */
function ntasks(answer: (call: TaskServiceCall) => { status: number; body: unknown },
  state: { down: boolean; reason?: string; connected: boolean; unknown?: boolean; appClientId?: string; register?: (redirectUri: string) => { clientId: string; held: boolean } } = { down: false, connected: true }) {
  const calls: TaskServiceCall[] = [];
  const registered: string[] = [];
  const service: TaskService = {
    connected: async () => state.connected,
    backend: async () => state.unknown ? "unknown" : state.connected ? "ntasks" : "none",
    origin: async () => "https://ntasks.example.com",
    appClientId: async () => state.appClientId ?? null,
    async registerApp(redirectUri) {
      registered.push(redirectUri);
      if (!state.register) throw new Error("no registration here");
      return state.register(redirectUri);
    },
    home: async () => ({ backend: await service.backend(), origin: state.connected ? "https://ntasks.example.com" : null }),
    async call(call) {
      calls.push(call);
      if (state.down) throw new TaskServiceUnavailable(state.reason ?? "network");
      return answer(call);
    },
    async projects() {
      if (state.down) throw new TaskServiceUnavailable("network");
      return [PROJECT];
    },
    tool: async () => { throw new Error("no tools here"); },
    workspaceId: async () => "w-example",
  };
  return { service, calls, state, registered };
}

function request(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  return { method, url, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? "" : JSON.stringify(body) };
}
function lane(service: TaskService) {
  return (req: ReturnType<typeof request>) => handleTasksRequest(req, {
    taskService: service, taskCacheDir: cacheDir,
    readProjects: async () => [{ asset: "example.com", prefix: "ex", repo: "", database: "ex", cwd: cacheDir }],
    now: () => new Date("2026-11-06T12:00:00.000Z"),
  });
}

it("reads a site's board from its Ntasks project and keeps the copy", async () => {
  const { service, calls } = ntasks(() => ({ status: 200, body: { ...BOARD, project: "example.com-in-ntasks" } }));
  const reply = await lane(service)(request("GET", "/api/tasks?project=example.com"));
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({ project: "example.com", readAt: BOARD.readAt, tasks: BOARD.tasks });
  expect(reply.body.cached).toBeUndefined();
  expect(calls).toEqual([{ method: "GET", path: `/api/tasks?project=${PROJECT.projectId}` }]);
  const narrowed = await lane(service)(request("GET", "/api/tasks?project=example.com&status=closed&closedDays=15"));
  expect(narrowed.status).toBe(200);
  expect(calls[1]).toEqual({ method: "GET", path: `/api/tasks?project=${PROJECT.projectId}&status=closed&closedDays=15` });
});

it("shows the kept copy, with the time Ntasks read it, while Ntasks cannot be reached", async () => {
  const { service, state } = ntasks(call => ({ status: 200, body: call.path.startsWith("/api/tasks/") ? DETAIL : BOARD }));
  const read = lane(service);
  await read(request("GET", "/api/tasks?project=example.com"));
  await read(request("GET", "/api/tasks/ex-1"));
  state.down = true;
  const board = await read(request("GET", "/api/tasks?project=example.com"));
  expect(board.status).toBe(200);
  expect(board.body).toMatchObject({ readAt: BOARD.readAt, tasks: BOARD.tasks, cached: { reason: "https://ntasks.example.com did not answer (network)." } });
  const detail = await read(request("GET", "/api/tasks/ex-1"));
  expect(detail.body).toMatchObject({ readAt: DETAIL.readAt, task: { id: "ex-1" }, cached: { reason: expect.any(String) } });
  const never = await read(request("GET", "/api/tasks?project=example.com&status=open"));
  expect(never).toMatchObject({ status: 503, body: { error: "task_service_unreachable" } });
});

it("sends a change to Ntasks with the project's id and answers only what Ntasks answered", async () => {
  const { service, calls } = ntasks(call => call.method === "POST" && call.path === "/api/tasks"
    ? { status: 201, body: { id: "ex-2" } } : { status: 404, body: { error: "not_found" } });
  const send = lane(service);
  const created = await send(request("POST", "/api/tasks", { project: "example.com", title: "New", labels: [] }, { "idempotency-key": "create-12345678" }));
  expect(created).toEqual({ status: 201, body: { id: "ex-2" } });
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/tasks", body: { title: "New", projectId: PROJECT.projectId }, idempotencyKey: "create-12345678", onBehalfOf: "tower" });

  const sent = calls.length;
  expect((await send(request("PATCH", "/api/tasks/ex-1", { claim: true }))).status).toBe(405);
  for (const action of ["close", "comments"]) {
    expect((await send(request("POST", "/api/tasks/ex-1/" + action, {}))).status).toBe(404);
  }
  expect(calls).toHaveLength(sent);

});

it("says a change may have been saved unless it never reached Ntasks", async () => {
  const { service, state } = ntasks(() => ({ status: 201, body: { id: "ex-2" } }));
  const file = (headers = {}) => lane(service)(request("POST", "/api/tasks", { project: "example.com", title: "New" }, headers));
  await file(); // the project list is known from here on
  state.down = true;
  for (const reason of ["network", "timeout", "invalid-response", "ingest"]) {
    state.reason = reason;
    expect(await file({ "idempotency-key": "create-12345678" }), reason).toMatchObject({ status: 503,
      body: { detail: expect.stringMatching(/may have been saved\. Send it again unchanged; Ntasks saves it only once\.$/) } });
    expect(await file(), reason).toMatchObject({ status: 503,
      body: { detail: expect.stringMatching(/may have been saved; reload before sending it again\.$/) } });
  }
  state.reason = "not-connected";
  expect(await file({ "idempotency-key": "create-12345678" })).toMatchObject({ status: 503,
    body: { detail: expect.stringMatching(/Nothing was saved\.$/) } });
});

it("shows Ntasks's own sentence when a decision is refused for not coming from a person, and blames the credential otherwise", async () => {
  const PERSON_ONLY = "Only a person signed in to Ntasks answers a decision, approves an approval or disputes one. Answer it in the Ntasks web app.";
  const credentialError = { status: 502, body: { error: "task_service_refused", detail: expect.stringContaining("credential") } };
  let refusal: { status: number; body: unknown } = { status: 403, body: { error: "insufficient_scope", detail: PERSON_ONLY } };
  const { service } = ntasks(() => refusal);
  const send = lane(service);
  for (const [url, body] of [["/api/tasks/ex-1/respond", { response: "Yes" }], ["/api/tasks/ex-1/choose", { option: "a" }],
    ["/api/tasks/ex-1/dismiss", {}], ["/api/tasks/ex-1/dispute", {}], ["/api/gates/ex-1/resolve", {}]] as const) {
    expect(await send(request("POST", url, body)), url).toEqual({ status: 403, body: { error: "insufficient_scope", detail: PERSON_ONLY } });
  }

  // A route the credential should reach: the credential is what to fix.
  refusal = { status: 403, body: { error: "insufficient_scope", detail: "this route needs tasks:write" } };
  const closed = await send(request("POST", "/api/tasks", { project: "example.com", title: "New" }));
  expect(closed).toEqual(credentialError);
  expect(JSON.stringify(closed)).not.toContain("this route needs tasks:write");
  for (const answer of [{ status: 401, body: { error: "unauthorized" } }, { status: 403, body: { error: "forbidden", detail: "origin refused" } }]) {
    refusal = answer;
    const rejected = await send(request("POST", "/api/tasks/ex-1/choose", { option: "a" }));
    expect(rejected, String(answer.status)).toEqual(credentialError);
    if ("detail" in answer.body) expect(JSON.stringify(rejected)).not.toContain(answer.body.detail);
  }
});

it("names the Tower's client id in Ntasks, for a person's sign-in, only once one is saved", async () => {
  const saved = ntasks(() => ({ status: 200, body: {} }), { down: false, connected: true, appClientId: "tower-client" });
  expect((await lane(saved.service)(request("GET", "/api/tasks/service"))).body).toMatchObject({ connected: true, app: { clientId: "tower-client", workspaceId: "w-example" },
    projects: [{ asset: "example.com", project: { projectId: PROJECT.projectId } }] });
  const none = ntasks(() => ({ status: 200, body: {} }));
  expect((await lane(none.service)(request("GET", "/api/tasks/service"))).body).toMatchObject({ connected: true, app: null });
});

it("registers the Tower for the origin the browser is on, and says plainly why Ntasks refused", async () => {
  const at = { origin: "https://tower.example.com", host: "tower.example.com" };
  const fine = ntasks(() => ({ status: 200, body: {} }), { down: false, connected: true, register: () => ({ clientId: "tower-registered", held: true }) });
  expect(await lane(fine.service)(request("POST", "/api/tasks/service/app", {}, at))).toEqual({ status: 200, body: { clientId: "tower-registered", held: true } });
  expect(fine.registered).toEqual(["https://tower.example.com/tasks/signed-in"]);
  expect((await lane(fine.service)(request("POST", "/api/tasks/service/app", {}))).status).toBe(400);

  const refused = ntasks(() => ({ status: 200, body: {} }), { down: false, connected: true,
    register: () => { throw new TaskServiceAppRefused("invalid_redirect_uri", 400); } });
  const reply = await lane(refused.service)(request("POST", "/api/tasks/service/app", {}, at));
  expect(reply).toMatchObject({ status: 502, body: { error: "ntasks_registration_refused", code: "invalid_redirect_uri" } });
  expect(reply.body.detail).toContain("https://tower.example.com/tasks/signed-in");
  const unanswered = ntasks(() => ({ status: 200, body: {} }), { down: false, connected: true,
    register: () => { throw new TaskServiceUnavailable("timeout"); } });
  expect((await lane(unanswered.service)(request("POST", "/api/tasks/service/app", {}, at)))).toMatchObject({ status: 503, body: { error: "task_service_unreachable" } });
  const elsewhere = ntasks(() => ({ status: 200, body: {} }), { down: false, connected: false, register: () => ({ clientId: "never", held: false }) });
  expect((await lane(elsewhere.service)(request("POST", "/api/tasks/service/app", {}, at))).status).toBe(409);
  expect(elsewhere.registered).toEqual([]);
});

it("names a site with no Ntasks project instead of reading another", async () => {
  const { service } = ntasks(() => ({ status: 200, body: BOARD }));
  const reply = await handleTasksRequest(request("GET", "/api/tasks?project=shop.example"), { taskService: service, taskCacheDir: cacheDir,
    readProjects: async () => [{ asset: "shop.example", prefix: "shop", repo: "" }] });
  expect(reply).toMatchObject({ status: 404, body: { error: "unmapped_project", detail: "No Ntasks project has the prefix shop" } });
});

it.each([
  ["GET", "/api/tasks?project=example.com", undefined],
  ["GET", "/api/tasks/projects", undefined],
  ["POST", "/api/tasks", { project: "example.com", title: "New" }],
])("answers %s %s as not connected while no task service is connected", async (method, url, body) => {
  const { service, calls } = ntasks(() => ({ status: 200, body: BOARD }), { down: false, connected: false });
  const reply = await lane(service)(request(method, url, body));
  expect(reply).toMatchObject({ status: 409, body: { error: "task_service_not_connected" } });
  expect(calls).toEqual([]);
});

it("refuses reads and changes while the ingest has never said where the tasks live", async () => {
  const { service, calls } = ntasks(() => ({ status: 200, body: BOARD }), { down: false, connected: false, unknown: true });
  const change = await lane(service)(request("POST", "/api/tasks", { project: "example.com", title: "New" }));
  expect(change).toMatchObject({ status: 503, body: { error: "task_service_unknown" } });
  const read = await lane(service)(request("GET", "/api/tasks?project=example.com"));
  expect(read).toMatchObject({ status: 503, body: { error: "task_service_unknown" } });
  expect(calls).toEqual([]);
});

it("does not pass off a read Ntasks answered with something else as a board", async () => {
  const { service } = ntasks(() => ({ status: 200, body: [] }));
  expect(await lane(service)(request("GET", "/api/tasks?project=example.com"))).toMatchObject({ status: 502, body: { error: "task_service_invalid" } });
});

it("shows who closed a task and how, from the close Ntasks records", async () => {
  const closed = { id: "ex-1", title: "Done", status: "closed", metadata: {}, closedAt: "2026-11-06T09:00:00.000Z",
    closedBy: "service:noticeos/claude", closedModel: "claude-opus-5-5", resolution: "wont-do", duplicateOf: null };
  const { service } = ntasks(() => ({ status: 200, body: { ...BOARD, tasks: [closed] } }));
  const reply = await lane(service)(request("GET", "/api/tasks?project=example.com"));
  expect((reply.body.tasks as { metadata: Record<string, unknown> }[])[0]!.metadata).toMatchObject({
    noticeos_closed_by: "service:noticeos/claude", noticeos_closed_at: closed.closedAt, noticeos_closed_model: "claude-opus-5-5", noticeos_resolution: "wont-do" });
});
