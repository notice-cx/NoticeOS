// @vitest-environment node
import { expect, it } from "vitest";
import { isHostedStoredRead, towerOperation } from "../../../scripts/workspace-operations.mjs";
import { demoRequestPolicy, validateDemoViewer } from "../shared/demo-viewer";
import { STORED_READ_PATHS } from "../worker/stored-read-route";

const viewer = validateDemoViewer({ version: 1, synthetic: true, release: "1".repeat(40), scenarioHash: "2".repeat(64),
  workspaceId: "11111111-1111-4111-8111-111111111111", cutoff: "2026-09-15T12:00:00.000Z", generatedAt: null });
const request = (path: string, method = "GET") => new Request(`https://tower.example${path}`, { method });

// A path missing from either list answers 403 there, and the part of the page
// that reads it shows an error only in a hosted workspace or the demo.
it.each([...STORED_READ_PATHS, "/api/assets/example.com", "/api/assets/example.com/brief"])("hosted workspaces and the demo allow GET %s, and only GET", async (path) => {
  expect(isHostedStoredRead(request(path)), "hosted allow-list").toBe(true);
  expect(await towerOperation(request(path)), "hosted permission").toMatchObject({ kind: "workspace", action: expect.any(String) });
  expect(demoRequestPolicy(viewer, "GET", path), "demo allow-list").toBe("read");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    expect(isHostedStoredRead(request(path, method)), `hosted ${method}`).toBe(false);
    expect(demoRequestPolicy(viewer, method, path), `demo ${method}`).toBe("refuse");
  }
});
