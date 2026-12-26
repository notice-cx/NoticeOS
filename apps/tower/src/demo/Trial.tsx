import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, ArrowUpRight, Check, CircleCheck, Clock3, FastForward, Flag, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ProductCover } from "@/components/ProductCover";
import { AgentMark } from "@/components/AgentMark";
import { taskPath } from "@/lib/task-path";
import { mapOpens } from "../../../../scripts/trail-notes-observations.mjs";
import type { createSampleWork } from "./work";
import { buttonDecision, handoff, mapDecision, mapTest, reading, trail, type ReadingDay } from "./trail-test";
import map from "./route-map.svg?no-inline";
import "../../public/brand/trial.css";

export const Trial = createContext<ReturnType<typeof createSampleWork> | null>(null);
const path = (id: string) => taskPath(id, trail);
const fmt = (n: number) => n.toLocaleString("en-US");
export const panels = { Decision: MapDecision, Tasks: TrialTasks, decisionPath: taskPath(mapDecision, trail) };

function MapDecision({ href, later }: { href: string; later: () => void }) {
  return (
    <section aria-labelledby="today-title" className="trail-test trial-home">
      <div className="trial-intro">
        <div className="trial-kicker">
          <Clock3 size={16} /> Your decision <b>Trail Notes</b>
        </div>
        <h2 id="today-title">Should the map come first on Bluff Trail?</h2>
        <p>
          Hikers now scroll past three stops to find the map preview. Codex suggests moving it above the
          directions.
        </p>
        <div className="trial-acts">
          <Button asChild>
            <Link to={href} state={{ returnTo: "/" }}>
              Review decision <ArrowRight />
            </Link>
          </Button>
          <Button variant="ghost" onClick={later}>
            Leave pending
          </Button>
        </div>
      </div>
      <div className="trial-proof">
        <ProductCover id={trail} name="Trail Notes" className="trial-art" />
        <div className="trial-bars">
          <h3>Readers who opened the full map</h3>
          {(
            [
              ["Before redesign", 80],
              ["After redesign", 60],
            ] as const
          ).map(([l, v]) => (
            <div key={l} className="trial-row">
              <span>{l}</span>
              <div>
                <i style={{ width: v + "%" }} />
              </div>
              <strong>{v}%</strong>
            </div>
          ))}
          <Link to={path("tn-done")}>
            10,000 readers per 28-day period <ArrowUpRight size={14} />
          </Link>
        </div>
      </div>
    </section>
  );
}
function Trend({ days }: { days: ReadingDay }) {
  const readersPerWeek = reading(7).readers;
  const obs = [0, 7, 14, 21, 28]
    .filter((d) => d <= days)
    .map((d, i) => (d ? (100 * mapOpens.slice(0, d).reduce((a, b) => a + b, 0)) / (readersPerWeek * i) : 60));
  const x = (i: number) => i * 25,
    y = (v: number) => (67 - v) * 12;
  const ly = obs.map((v, i) => x(i) + "," + y(v)).join(" ");
  return (
    <div
      className="trial-plot"
      role="img"
      aria-label={
        "Cumulative map opens starting at 60%. " +
        obs
          .slice(1)
          .map((v, i) => "Day " + (i + 1) * 7 + " " + Number(v.toFixed(1)) + "%")
          .join(", ")
      }
    >
      <div className="trial-lines">
        {[66, 63, 60].map((v) => (
          <div className={"trial-tick tick" + v} key={v} style={{ top: y(v) + "%" }}>
            <span>{v}%</span>
            {v === 66 && <em>Goal</em>}
          </div>
        ))}
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" width="100%" height="100%">
          <defs>
            <linearGradient id="map-opens-fill" x1="0" x2="0" y1="0" y2="1">
              <stop stopColor="currentColor" stopOpacity=".28" />
              <stop offset="1" stopColor="currentColor" stopOpacity=".01" />
            </linearGradient>
          </defs>
          <polygon points={"0,100 " + ly + " " + x(obs.length - 1) + ",100"} fill="url(#map-opens-fill)" />
          <polyline
            points={ly}
            stroke="currentColor"
            vectorEffect="non-scaling-stroke"
            strokeLinejoin="round"
            fill="none"
            strokeWidth="2.8"
          />
        </svg>
        {obs.map((v, i) => (
          <span key={i} className="trial-point" style={{ top: y(v) + "%", left: x(i) + "%" }}>
            {i === obs.length - 1 && <b>{Number(v.toFixed(1))}%</b>}
          </span>
        ))}
        {["Before", "Day 7", "Day 14", "Day 21", "Day 28"].map((v, i) => (
          <span key={v} data-on={i === obs.length - 1} style={{ left: x(i) + "%" }} className="trial-time">
            {v}
          </span>
        ))}
      </div>
    </div>
  );
}
function Result({ day }: { day: ReadingDay }) {
  const r = reading(day),
    early = r.verdict === "early";
  const met = r.verdict === "met";
  return (
    <div className="trial-result">
      <div className="trial-trend">
        <div className="trial-result-heading">
          <h3>Readers who opened the full map</h3>
          <span className={"trial-verdict " + (early ? "" : r.verdict)}>
            {early ? <Clock3 size={15} /> : <Flag size={15} />}
            {early ? "Day 7 of 28" : met ? "Goal met" : "Goal missed"}
          </span>
        </div>
        <div className="trial-stat">
          <b>{r.openPct}%</b>
          <span>
            {fmt(r.total)} of {fmt(r.readers)} readers
          </span>
        </div>
        <Trend days={day} />
      </div>
      {early ? (
        <div className="trial-strip trial-early">
          <div>
            <strong>21 days left</strong>
            <p>
              More readers are opening the map than before the test. Wait for all 28 days before deciding whether
              to keep the change.
            </p>
          </div>
        </div>
      ) : (
        <>
          <div className={"trial-strip trial-" + r.verdict}>
            <div>
              <strong>
                {met
                  ? "The test reached its 66% goal"
                  : fmt(r.target - r.total) + " readers short of the 66% goal"}
              </strong>
              <p>
                {fmt(Math.abs(r.total - 6000))} {r.total < 6000 ? "fewer" : "more"} readers opened the map than in
                the previous 28 days. This comparison alone can’t tell us why.
              </p>
            </div>
          </div>
          <Link to={path(buttonDecision)} className="trial-next">
            <div>
              <small>Notice recommends</small>
              <strong>Test a larger “Open full map” button on phones</strong>
            </div>
            <ArrowRight size={20} />
          </Link>
        </>
      )}
    </div>
  );
}
type Layout = "original" | "first" | "button";
function Guide({ layout, open }: { layout: Layout; open?: () => void }) {
  const directions = (
    <i className="trial-directions">
      <b>Directions</b>1. Start at the beach. 2. Follow the bluff trail. 3. Stop at the overlook.
    </i>
  );
  const action = <i className={layout === "button" ? "trial-button" : "trial-link"}>Open full map</i>;
  return (
    <i className="trial-guide" aria-hidden={open ? undefined : true}>
      {layout === "original" && directions}
      <i>
        <b>Route map</b>
        <img src={map} alt="Route from the beach to the overlook" />
        {open ? (
          <button type="button" onClick={open}>
            {action}
          </button>
        ) : (
          action
        )}
      </i>
      {layout !== "original" && directions}
    </i>
  );
}

function Change() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [full, setFull] = useState(false);
  return (
    <div className="trial-change">
      <div className="trial-verified">
        <CircleCheck size={19} />
        <b>The map now comes first</b>
      </div>
      <div className="trial-preview">
        <div className="trial-notes">
          {handoff.map(({ name, text }) => (
            <div key={name}>
              <AgentMark name={name} />
              <div>
                <strong>{name === "Claude" ? "Claude Code" : name}</strong>
                <p>{text}</p>
              </div>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={() => {
            setFull(false);
            dialog.current?.showModal();
          }}
        >
          <Guide layout="first" />
          Open the changed guide <ArrowUpRight size={14} />
        </button>
        <dialog ref={dialog} className="trial-dialog" aria-label="Bluff Trail guide">
          <div>
            <strong>Bluff Trail {full ? "map" : "guide"}</strong>
            <Button aria-label="Close guide" size="icon" variant="ghost" onClick={() => dialog.current?.close()}>
              <X />
            </Button>
          </div>
          {full ? (
            <>
              <img src={map} alt="Beach to bluff to overlook" />
              <p>Beach → Bluff → Overlook</p>
              <Button onClick={() => setFull(false)}>Back to directions</Button>
            </>
          ) : (
            <Guide layout="first" open={() => setFull(true)} />
          )}
        </dialog>
      </div>
      <div className="trial-window">
        <span>Test started</span>
        <i />
        <span>Day 7</span>
        <i />
        <span>Day 28</span>
      </div>
    </div>
  );
}

export function useTrial() {
  const work = useContext(Trial)!;
  const stage = useSyncExternalStore(work.subscribe, work.stage);
  return { stage, advance: work.advance };
}

export function Jump() {
  const { stage, advance } = useTrial();
  if (stage !== 0 && stage !== 7) return null;
  const day = stage === 0 ? 7 : 28;
  return (
    <Button
      className="trial-advance"
      size="sm"
      onClick={async () => {
        await advance(day);
      }}
    >
      <FastForward size={14} />
      Jump to day {day}
    </Button>
  );
}

// Keep the embedded board in charge of edits, keyboard navigation, the answer
// queue and Undo. Its public data attributes also anchor the guided tour.
// If a target is absent, the task still has its ordinary Markdown evidence.
function TrialTasks({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  const project = new URLSearchParams(search).get("project");
  const id = pathname.split("/").at(-1);
  const { stage } = useTrial();
  const enabled =
    (!project || project === trail) && (id === mapDecision || id === buttonDecision || id === mapTest);
  const host = useRef<HTMLDivElement>(null);
  const [nodes, setNodes] = useState<HTMLElement[]>([]);
  const day = id === mapTest && typeof stage === "number" ? stage : 0;
  useLayoutEffect(() => {
    const root = host.current;
    if (!root || !enabled) return;
    function locate() {
      const page = root?.querySelector("[data-task-page]");
      const next = page
        ? [
            ...page.querySelectorAll<HTMLElement>(
              ":scope > div:not([data-task-side]), [data-decision] [data-choice-option], [data-task-choice]",
            ),
          ]
        : [];
      setNodes((old) => (old.length === next.length && old.every((el, i) => el === next[i]) ? old : next));
    }
    const observer = new MutationObserver(locate);
    observer.observe(root, { childList: true, subtree: true });
    locate();
    return () => observer.disconnect();
  }, [enabled, pathname, search, day]);
  const body = nodes.find((n) => n.parentElement?.hasAttribute("data-task-page"));
  const answer = nodes.find((n) => n.hasAttribute("data-task-choice"));
  const choices = nodes.filter((n) => n.hasAttribute("data-choice-option"));
  const comparing = choices.length === 2 && (id === mapDecision || id === buttonDecision);
  const approved = id === mapDecision && answer?.dataset.taskChoice === "a" && typeof stage === "number";
  const test = id === mapTest && typeof stage === "number";
  const next = id === buttonDecision;
  const visible = enabled && body?.isConnected && (comparing || approved || test);

  return (
    <div className="contents" ref={host}>
      <div key={day} className="contents">
        {children}
      </div>
      {visible &&
        createPortal(
          <article
            className="trail-test trial-inset"
            data-stage={comparing ? "ask" : approved ? "sent" : "day" + day}
          >
            {comparing ? (
              <div className="trial-why">
                <div className="trial-inline">
                  {!next && <AgentMark name="Codex" />}
                  <b>{next ? "Notice recommends a follow-up test" : "Codex suggests a 28-day test"}</b>
                </div>
                {next ? (
                  <p>
                    The map is at the top, but the link is still small. Will a larger button help more phone
                    readers open the full map?
                  </p>
                ) : (
                  <p>
                    The share of readers who open the full map fell from <strong>80%</strong> to{" "}
                    <strong>60%</strong>. Can putting the preview first bring it up to <strong>66%</strong>?
                  </p>
                )}
              </div>
            ) : approved ? (
              <div className="trial-save">
                <div className="trial-verified">
                  <Check size={20} />
                  <b>You approved the 28-day test</b>
                </div>
                <h3>{stage === 28 ? "The results are in" : "Codex started the Bluff Trail test"}</h3>
                <p>
                  {stage === 28
                    ? "See how many readers opened the map and what Notice recommends next."
                    : "Claude Code picked up the change. You can now check the updated guide and follow the results."}
                </p>
                <Button asChild>
                  <Link to={path(mapTest)}>
                    View test <ArrowRight />
                  </Link>
                </Button>
              </div>
            ) : day ? (
              <Result day={day} />
            ) : (
              <Change />
            )}
          </article>,
          body,
        )}
      {visible &&
        comparing &&
        choices.map((node) => {
          const first = node.dataset.choiceOption === "a";
          const layout = next ? (first ? "button" : "first") : first ? "first" : "original";
          return createPortal(<Guide layout={layout} />, node, layout);
        })}
    </div>
  );
}
