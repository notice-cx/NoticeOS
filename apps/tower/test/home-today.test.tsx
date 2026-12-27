import { render, screen } from "./render";
import { MemoryRouter } from "react-router-dom";
import { expect, it } from "vitest";
import type { WallIssue } from "@/lib/wall-issues";
import { Today } from "@/routes/home/Today";

const problem = (over: Partial<WallIssue>): WallIssue => ({
  site: "System", line: "Backup failed — last complete backup Dec 19", severity: "error", assets: ["os.example"], conditions: [], ...over,
} as WallIssue);

function draw(issue: WallIssue) {
  return render(
    <MemoryRouter>
      <Today rows={[]} failed={false} outdated={false} late={false} issues={[issue]} destination={() => "/alerts"} nowMs={Date.parse("2026-12-20T12:00:00Z")} systemId="os.example" />
    </MemoryRouter>,
  );
}

it("leads with the problem once, its figures in a sentence under it", () => {
  draw(problem({}));
  expect(screen.getByRole("heading", { name: "Backup failed" })).toBeInTheDocument();
  expect(screen.getByText("Last complete backup Dec 19.")).toBeInTheDocument();
});

it("keeps a failed recovery's figures beside what to do about it", () => {
  draw(problem({ site: "Light Brief", line: "Revert decision needed — Clicks down 31%", assets: ["brief.example"], conditions: ["open-flags", "rollback-failure"] }));
  expect(screen.getByRole("heading", { name: "Revert decision needed" })).toBeInTheDocument();
  expect(screen.getByText("Clicks down 31%. Recovery failed. Check the affected product before making another change.")).toBeInTheDocument();
});

it("shows a product's picture beside its problem, and none for the System", () => {
  const { container, unmount } = draw(problem({}));
  expect(container.querySelector("[data-product-cover]")).toBeNull();
  unmount();
  const product = draw(problem({ site: "Light Brief", line: "No nightly report for 2 days", assets: ["brief.example"] }));
  expect(product.container.querySelector("[data-product-cover] [data-property-favicon='brief.example']")).not.toBeNull();
  expect(product.container).not.toHaveTextContent("2 days.");
});
