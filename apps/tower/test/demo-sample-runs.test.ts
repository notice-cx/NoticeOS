import { expect, it } from "vitest";
import { readReport } from "@/demo/Workspace";

const RUN = "backup@2026-10-10T04:00:00.000Z/1";
const READS = {
  "/api/workflows": { workflows: [{ id: "backup" }], selectedRun: null },
  [`/api/workflows?run=${encodeURIComponent(RUN)}`]: { selectedRun: { id: RUN, state: "failed" }, backup: { runId: RUN } },
};
const read = (search: string) => readReport(READS, new URL(`/api/workflows${search}`, "https://demo.example")).json();

it("opens a listed run beside the full list, and no run for an unknown one", async () => {
  expect(await read(`?run=${encodeURIComponent(RUN)}`)).toEqual({
    workflows: [{ id: "backup" }], selectedRun: { id: RUN, state: "failed" }, backup: { runId: RUN },
  });
  for (const search of ["", "?run=backup%40unknown"]) expect(await read(search)).toEqual(READS["/api/workflows"]);
});
