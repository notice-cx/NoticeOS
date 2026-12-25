import { expect, it, vi } from "vitest";
import { withTaskPeople } from "../worker/task-people";

const account = (digit: number) => `0000000${digit}-0000-4000-8000-000000000000`;
const sender = (digit: number, key = "Notice Cloud") => `service:${key}/tower:${account(digit)}`;
const member = (digit: number, displayName: string) => ({ principalId: account(digit), displayName });

it("names each person a task records, a member who left and one without a name, and nobody else", async () => {
  const members = async () => [member(1, "Ada Example"), member(2, "Ben Example"), member(3, ""), member(4, "cleo@example.com"), member(6, "Not on this task")];
  const task = { filedBy: sender(1), assignee: sender(3), closedBy: sender(5, "Old key/2025") };
  const reply = await withTaskPeople(Response.json({ task, comments: [{ author: sender(2), text: "Done" }, { author: sender(4), text: "Thanks" },
    { author: "agent:Claude Code", text: "Built" }], actors: [{ principalId: "person:Dee", displayName: "Dee" }] }, { status: 201, headers: { "cache-control": "no-store" } }), members);
  expect(reply.status).toBe(201);
  expect(reply.headers.get("cache-control")).toBe("no-store");
  const text = await reply.text();
  expect(text).not.toContain("@example.com");
  const body = JSON.parse(text);
  expect(body.task).toEqual(task);
  expect(body.actors).toEqual([
    { principalId: "person:Dee", displayName: "Dee" },
    { principalId: sender(1), displayName: "Ada Example" },
    { principalId: sender(3), displayName: "Workspace member" },
    { principalId: sender(5, "Old key/2025"), displayName: "Former member" },
    { principalId: sender(2), displayName: "Ben Example" },
    { principalId: sender(4), displayName: "Workspace member" },
  ]);
});

it("leaves an answer as it came when it records no person, is no JSON, was refused, or the names cannot be read", async () => {
  const members = vi.fn(async () => { throw new Error("Fixture outage"); });
  for (const [body, init] of [
    [JSON.stringify({ tasks: [{ filedBy: "agent:Claude Code" }] }), {}],
    [JSON.stringify({ task: { title: `Ask /tower:${account(1)} about it` } }), {}],
    ["<svg/>", { headers: { "content-type": "image/svg+xml" } }],
    [JSON.stringify({ error: "not_found", detail: sender(1) }), { status: 404 }],
  ] as const) {
    const reply = await withTaskPeople(new Response(body, { headers: { "content-type": "application/json" }, ...init }), members);
    expect(await reply.text()).toBe(body);
  }
  expect(members).not.toHaveBeenCalled();
  const saved = JSON.stringify({ id: "abc-1", filedBy: sender(1) });
  const reply = await withTaskPeople(new Response(saved, { headers: { "content-type": "application/json" } }), members);
  expect([reply.status, await reply.text()]).toEqual([200, saved]);
  expect(members).toHaveBeenCalledOnce();
});
