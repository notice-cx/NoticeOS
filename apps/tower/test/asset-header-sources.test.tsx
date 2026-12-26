// The product header's source marks while the two connection reads are on their way.

import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { ConnectionReads } from "@shared/connection-status";
import type { CardDataSource } from "@shared/wall";
import { Header } from "@/routes/asset-detail/AssetHeader";
import { everyTabPayload } from "./asset-detail-fixture";
import { render } from "./render";

const reads = vi.hoisted((): { current: ConnectionReads } => ({ current: { credentials: undefined, items: null } }));
vi.mock("@/hooks/useConnections", () => ({ useConnections: () => reads.current }));
vi.mock("@/hooks/useSiteIcons", () => ({ useSiteIcons: () => () => null, useCachedCover: () => null }));
vi.mock("@/hooks/useSiteIssues", () => ({ useSiteIssues: () => [] }));

const detail = everyTabPayload();
const source = (id: string, state: CardDataSource["state"], mapped?: boolean): CardDataSource =>
  ({ id, label: id, state, observedAt: null, ...(mapped ? { mapped } : {}) });

it("gives a source nobody set up no mark that the first answer would take away again", () => {
  const sources = [source("bing-webmaster", "needs-setup"), source("ga4", "live"), source("gsc", "needs-setup", true)];
  const header = () => <MemoryRouter><Header asset={detail.asset} integrations={{ ...detail.integrations, sources }}
    pulseReceivedAt={null} nowMs={Date.parse("2026-07-05T14:00:00.000Z")} lastGood={false} /></MemoryRouter>;
  const { container, rerender } = render(header());
  const marks = () => [...container.querySelectorAll("[data-source]")].map((mark) => `${mark.getAttribute("data-source")}: ${mark.getAttribute("data-connection")}`);
  expect(marks()).toEqual(["ga4: unknown", "gsc: unknown"]);
  reads.current = { credentials: new Map(), items: [] };
  rerender(header());
  expect(marks()).toEqual([]);
});
