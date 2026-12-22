import { isTaskId, type LiveTask, type LiveTaskDetail, type LiveTasksPayload } from "@shared/tasks";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LogIn } from "lucide-react";
import { useCallback, useState } from "react";
import { useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useNtasksSignIn } from "@/hooks/useNtasksSignIn";
import { TASK_SERVICE_KEY } from "@/hooks/useTaskService";
import { useBrowserRuntime, useOwnerPreferences, useOwnerToast, useTowerApi } from "@/lib/browser-context";
import { heldSentence, keepApp, keptApp, startSignIn } from "@/lib/ntasks-sign-in";

/**
 * Starts the person's sign-in to Ntasks from this page, and comes back here.
 * The installation first asks Ntasks for the Tower's app at this page's
 * address, registering it there the first time, so the first sign-in from
 * any address is the same one press; this browser keeps that app for the
 * address. A refusal is shown as a toast and starts nothing. Resolves false
 * when nothing started.
 */
export function useBeginNtasksSignIn(): () => Promise<boolean> {
  const signIn = useNtasksSignIn();
  const { owner } = useBrowserRuntime();
  const workspaceSession = owner.mode === "hosted" ? `${owner.workspaceId}/${owner.sessionId}` : undefined;
  const api = useTowerApi();
  const storage = useOwnerPreferences();
  const queryClient = useQueryClient();
  const { pathname, search, hash } = useLocation();
  const toast = useOwnerToast();
  const returnTo = `${pathname}${search}${hash}`;
  return useCallback(async () => {
    try {
      if (signIn.kind === "local") throw new Error("Tasks here do not live in Ntasks.");
      const origin = signIn.kind === "unconfigured" ? signIn.origin : signIn.app.origin;
      const { clientId, held } = await api.registerNtasksApp();
      keepApp(storage, origin, { clientId, held });
      // The first registration is saved with the connection: every surface reads its client id.
      if (signIn.kind === "unconfigured" || signIn.app.clientId !== clientId) {
        await queryClient.invalidateQueries({ queryKey: TASK_SERVICE_KEY });
      }
      window.location.assign(await startSignIn({ origin, clientId }, { towerOrigin: window.location.origin, returnTo, held, workspaceSession }));
      return true;
    } catch (error) {
      toast.error("Not signed in to Ntasks", { description: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }, [signIn, api, storage, queryClient, returnTo, toast, workspaceSession]);
}

/**
 * The button that signs this browser in to Ntasks while it is not: Ntasks takes
 * decisions only from a person, never from the installation's credential.
 */
export function SignInToNtasks({ size = "sm", className }: { size?: "sm" | "default"; className?: string }) {
  const signIn = useNtasksSignIn();
  const { owner } = useBrowserRuntime();
  const begin = useBeginNtasksSignIn();
  const storage = useOwnerPreferences();
  const [starting, setStarting] = useState(false);
  if (signIn.kind === "local" || signIn.kind === "signed-in") return null;
  async function press() {
    setStarting(true);
    if (!(await begin())) setStarting(false);
  }
  const button = (
    <Button type="button" size={size} className={className} disabled={starting} onClick={() => void press()}>
      <LogIn aria-hidden />
      Sign in to Ntasks
    </Button>
  );
  const origin = signIn.kind === "unconfigured" ? signIn.origin : signIn.app.origin;
  const kept = keptApp(storage, origin);
  if (!kept?.held || owner.mode === "hosted" && (signIn.kind === "unconfigured" || kept.clientId !== signIn.app.clientId)) return button;
  return (
    <div className="flex basis-full flex-col items-start gap-2">
      {button}
      <p className="m-0 text-sm text-muted-foreground" data-ntasks-address-held>{heldSentence(window.location.origin)}</p>
    </div>
  );
}

/** Whether a task waits for a person's answer, by the rule the Ntasks pages offer one. */
function waitsForPerson(task: Pick<LiveTask, "status" | "issueType" | "awaitType" | "labels" | "ready" | "choice">): boolean {
  if (task.status === "closed" || task.status === "deferred") return false;
  if (task.issueType === "gate" || task.awaitType != null) return (task.awaitType ?? "human") === "human";
  return task.choice == null && task.issueType !== "epic" && task.labels.includes("human") && task.ready;
}

/** The page's request for a person: one task's address, or a list of what waits for them. Null on every other page. */
function requestPage(pathname: string, search: string): { kind: "task"; id: string } | { kind: "list" } | null {
  const page = pathname.replace(/^\/tasks\/?|\/+$/gu, "");
  if (page === "focus" || page === "" && new URLSearchParams(search).get("view") === "waiting") return { kind: "list" };
  return isTaskId(page) ? { kind: "task", id: page } : null;
}

/**
 * A hosted workspace reads and edits tasks with its saved connection, so its
 * pages work before this person signs in to Ntasks. Only an answer needs
 * their own sign-in: this asks for it where one is waiting, and draws nothing
 * on any other page. `token` authorizes the read as the Ntasks pages do.
 */
export function SignInToAnswer({ token }: { token: () => string | null | Promise<string | null> }) {
  const signIn = useNtasksSignIn();
  const { pathname, search } = useLocation();
  const page = requestPage(pathname, search);
  const path = page === null ? null : page.kind === "list" ? "/api/home" : `/api/tasks/${page.id}`;
  const waiting = useQuery({
    queryKey: ["ntasks-waits-for-person", path],
    queryFn: async ({ signal }) => {
      const read = async <T,>(address: string): Promise<T | null> => {
        const answer = await fetch(address, { signal, headers: { accept: "application/json", authorization: `Bearer ${await token()}` } });
        if (answer.status === 404) return null;
        if (!answer.ok) throw new Error(`GET ${address} failed: ${answer.status}`);
        return await answer.json() as T;
      };
      if (path !== "/api/home") {
        const found = await read<LiveTaskDetail>(path!);
        return found !== null && waitsForPerson(found.task);
      }
      const home = await read<{ asks: unknown[] }>(path);
      if (home !== null) return home.asks.length > 0;
      // A person who reaches only some projects has no workspace-wide Home, so each of their projects answers.
      const catalog = await read<{ projects: { projectId: string }[] }>("/api/tasks/projects");
      const boards = (catalog?.projects ?? []).map(async ({ projectId }) => {
        const board = await read<LiveTasksPayload>(`/api/tasks?${new URLSearchParams({ project: projectId })}`);
        return board !== null && board.tasks.some(waitsForPerson);
      });
      // The first waiting request is enough, whatever the other projects answer or however long they take.
      const found = new Promise<true>((resolve) => {
        for (const board of boards) board.then((waits) => { if (waits) resolve(true); }, () => {});
      });
      return await Promise.race([found, Promise.allSettled(boards).then(async () => (await Promise.all(boards)).some(Boolean))]);
    },
    enabled: path !== null && (signIn.kind === "signed-out" || signIn.kind === "unconfigured"),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  if (page === null || waiting.data !== true || signIn.kind === "local" || signIn.kind === "signed-in") return null;
  return (
    <section aria-label="Sign in to answer" data-ntasks-sign-in-to-answer
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-border px-[clamp(0.75rem,2.4vw,2rem)] py-3">
      <p className="m-0 text-sm text-foreground">
        {page.kind === "task" ? "This task is waiting for you. Sign in to Ntasks to approve or answer it."
          : "Sign in to Ntasks to approve or answer these requests."}
      </p>
      <SignInToNtasks />
    </section>
  );
}

/** Who is signed in to Ntasks in this browser, and the way out. */
export function NtasksSignedInAs() {
  const signIn = useNtasksSignIn();
  if (signIn.kind !== "signed-in") return null;
  return (
    <span className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-ntasks-signed-in>
      {signIn.name ? <span>Ntasks: <span className="font-medium text-foreground">{signIn.name}</span></span> : null}
      <Button type="button" size="sm" variant="outline" onClick={() => signIn.session.signOut()}>Sign out of Ntasks</Button>
    </span>
  );
}
