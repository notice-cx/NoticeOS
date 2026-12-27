import type { NtasksAppProps } from '@notice-cx/ntasks-ui';
import { toast } from 'sonner';
import { createContext, useContext, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { NO_CHANGE_STREAM } from './change-stream';

import type { BrowserEntry, BrowserUiRuntime } from './browser-entry';
import type { WorkspaceChoice } from './browser-session';
import type { TowerApi } from './api';
import { createOwnerStorage, createSidebarPreferences, readStored, forgetStored, storageKey } from './browser-storage';
import type { ScheduledAnswer } from './answer-queue';
import { useMutation, type UseMutationOptions, type MutateOptions, type QueryClient, type DefaultError } from '@tanstack/react-query';
import { BrowserRetiredError } from './browser-runtime';
import { demoViewer } from '@shared/demo-viewer';

export interface BrowserContextValue {
  readonly sampleTasks?: NtasksAppProps['api'];
  readonly resetSample?: () => void;
  readonly runtime: BrowserUiRuntime;
  readonly workspaceLabel: string | null;
  /** Presentation fact from the trusted session bootstrap. */
  readonly backupPreview?: true;
  readonly googleSetupRequired?: true;
  /** This server's settings name the signed-in person as its operator. */
  readonly installationOperator?: true;
  /** Captured bootstrap presentation; every administration request reauthorizes. */
  readonly workspaceRole?: WorkspaceChoice['role'];
  readonly refreshSession?: BrowserEntry['refresh'];
  /** Reads the session again and keeps this runtime and its cache unless the
   * person's own access changed (their role, their workspace, their session). */
  readonly revalidateSession?: BrowserEntry['revalidate'];
  readonly switchWorkspace?: BrowserEntry['switchWorkspace'];
  readonly logout?: BrowserEntry['logout'];
}
const BrowserContext = createContext<BrowserContextValue | null>(null);
export function BrowserRuntimeProvider({ value, children }: { value: BrowserContextValue; children: ReactNode }) {
  return <BrowserContext.Provider value={value}>{children}</BrowserContext.Provider>;
}
export function useBrowserContext(): BrowserContextValue {
  const value = useContext(BrowserContext);
  if (!value) throw new Error('A verified browser runtime is required.');
  return value;
}
export function useBrowserRuntime() { return useBrowserContext().runtime; }
/** Presentation facts only: each reads as absent outside an entry context. */
export const SamplePanels = createContext<{
  decisionPath: string;
  Tasks: ComponentType<{ children: ReactNode }>;
  Decision: ComponentType<{ href: string; later: () => void }>;
} | null>(null);
export const SampleTour = createContext<ComponentType<{ paused: boolean }> | null>(null);
export function useSampleReset() { return useContext(BrowserContext)?.resetSample; }
export function useVerifiedDemoMode() { return useContext(BrowserContext)?.runtime.owner.mode === 'demo'; }
/** Whether this is a customer server, which has some of its own default schedules. */
export function useCustomerServer() { return useContext(BrowserContext)?.runtime.owner.mode === 'hosted'; }
export function useBackupPreview() { return useContext(BrowserContext)?.backupPreview === true; }
/** The existing immutable viewer and hosted synthetic workspace share only
 * presentation restrictions. Server admission remains the write authority. */
export function useDemoReadonly() { return useVerifiedDemoMode() || demoViewer() !== null; }
/** Read-only customer scopes are known before a capabilities request. */
export function useWorkspaceReadOnlyReason(): string | null {
  const access = useContext(BrowserContext);
  if (access?.backupPreview) return "Read-only backup";
  return access?.runtime.owner.mode === "hosted" && access.workspaceRole === "viewer" ? "Your workspace role is view-only." : null;
}
/** Whether the server left account balances out of what it sent this person. */
export function useBalancesWithheld(): boolean {
  const access = useContext(BrowserContext);
  return access?.runtime.owner.mode === "hosted" && access.workspaceRole === "viewer";
}
export function useCanManageMembers() {
  const { runtime, workspaceRole, backupPreview } = useBrowserContext();
  return runtime.owner.mode === "hosted" && workspaceRole === "owner" && !backupPreview;
}
/** Whether this person may create customer workspaces on this server. It
 * comes from the server's settings, never from a role in a workspace. */
export function useInstallationOperator() {
  const access = useContext(BrowserContext);
  return access?.runtime.owner.mode === "hosted" && access.installationOperator === true && !access.backupPreview;
}
/** Whether this person has agents of their own to see and disconnect: anyone
 * signed in to a hosted workspace. A standalone installation signs no agent in. */
export function useHasConnectedAgents() {
  const access = useContext(BrowserContext);
  return access?.runtime.owner.mode === "hosted" && !access.backupPreview;
}
/** Whether this person may save a product's figures to a file: an owner, or
 * the operator of a standalone installation. */
export function useCanDownloadFigures() {
  const { runtime, workspaceRole, backupPreview } = useBrowserContext();
  const demoReadonly = useDemoReadonly();
  return !demoReadonly && !backupPreview && (runtime.owner.mode === 'standalone'
    || (runtime.owner.mode === 'hosted' && workspaceRole === 'owner'));
}
export function useCanEditWorkspace() {
  const { runtime, workspaceRole, backupPreview } = useBrowserContext();
  const demoReadonly = useDemoReadonly();
  return !demoReadonly && !backupPreview && (runtime.owner.mode === 'standalone'
    || (runtime.owner.mode === 'hosted' && (workspaceRole === 'owner' || workspaceRole === 'operator')));
}
/** Whether this person's Wall reads live visitor counts. A customer server
 * reads them only for a person who may read providers, as it does the
 * calendar; a viewer's Wall leaves the Momentum tile out. */
export function useLiveTrafficRead() {
  const { runtime } = useBrowserContext();
  const canEdit = useCanEditWorkspace();
  return runtime.owner.mode !== 'hosted' || canEdit;
}
export function useTowerApi(): TowerApi { return useBrowserRuntime().api; }
/** Whether the change stream is delivering this page's pushed reads now
 * (`shared/change-topics.ts`); their polling stops while it is. */
export function useChangesPushed(): boolean {
  const changes = useBrowserRuntime().changes ?? NO_CHANGE_STREAM;
  return useSyncExternalStore(changes.subscribe, changes.connected, changes.connected);
}
/** Mutation callbacks include optimistic rollback and per-call UI handlers.
 * They are captured with the same owner as the issuing request. */
export function useOwnerMutation<Data = unknown, Failure = DefaultError, Variables = void, Optimistic = unknown>(
  options: UseMutationOptions<Data, Failure, Variables, Optimistic>, queryClient?: QueryClient,
) {
  const runtime = useBrowserRuntime();
  const live = () => { if (runtime.guard(() => true)() !== true) throw new BrowserRetiredError(); };
  const onMutate = options.onMutate;
  const result = useMutation<Data, Failure, Variables, Optimistic>({ ...options,
    onMutate: onMutate ? async (variables, context) => { live(); const value = await onMutate(variables, context); live(); return value; } : undefined,
    onSuccess: options.onSuccess ? runtime.guard(options.onSuccess) : undefined,
    onError: options.onError ? runtime.guard(options.onError) : undefined,
    onSettled: options.onSettled ? runtime.guard(options.onSettled) : undefined,
  }, queryClient);
  const callbacks = (value?: MutateOptions<Data, Failure, Variables, Optimistic>) => value ? {
    ...value,
    onSuccess: value.onSuccess ? runtime.guard(value.onSuccess) : undefined,
    onError: value.onError ? runtime.guard(value.onError) : undefined,
    onSettled: value.onSettled ? runtime.guard(value.onSettled) : undefined,
  } : undefined;
  return { ...result,
    mutate(variables: Variables, value?: MutateOptions<Data, Failure, Variables, Optimistic>) {
      live(); result.mutate(variables, callbacks(value));
    },
    async mutateAsync(variables: Variables, value?: MutateOptions<Data, Failure, Variables, Optimistic>) {
      live();
      try { const data = await result.mutateAsync(variables, callbacks(value)); live(); return data; }
      catch (error) { live(); throw error; }
    },
  };
}
export function useOwnerAnswers() {
  const queue = useBrowserRuntime().answers;
  useSyncExternalStore(queue.subscribe, queue.snapshot, queue.snapshot);
  return useMemo(() => ({
    hides: queue.hides,
    undo: queue.undo,
    undoGroup: queue.undoGroup,
    schedule({ send, ...answer }: ScheduledAnswer) { queue.schedule({ ...answer, answer: send }); },
  }), [queue]);
}
export function useOwnerPreferences() {
  const runtime = useBrowserRuntime();
  return useMemo(() => {
    const assertActive = () => { if (runtime.guard(() => true)() !== true) throw new Error('This browser context is no longer active.'); };
    let storage: Storage | undefined;
    try { storage = runtime.owner.mode === 'demo' ? window.sessionStorage : window.localStorage; } catch { /* Browser storage is unavailable. */ }
    if (runtime.owner.mode !== 'standalone') {
      // Preferences belong to the verified person/session/workspace, while a
      // new generation relinquishes requests, drafts and undo callbacks.
      return createOwnerStorage({ ...runtime.owner, clientGeneration: 0 }, storage, assertActive, runtime.assertReadable);
    }
    return Object.freeze({
      ...createSidebarPreferences(runtime.owner, storage, assertActive, runtime.assertReadable),
      read(name: string) { runtime.assertReadable(); return readStored(storage, name); },
      write(name: string, value: string) { assertActive(); try { storage?.setItem(storageKey(name), value); } catch { /* No preference stored. */ } },
      forget(name: string) { assertActive(); forgetStored(storage, name); },
    });
  }, [runtime]);
}

/** Every displayed completion and toast action keeps the lifetime that created
 * it. This also refuses an old Undo callback saved outside the mounted tree. */
export function useOwnerToast(): typeof toast {
  const runtime = useBrowserRuntime();
  const guardedArgs = (args: unknown[]) => {
    const options = args[1];
    if (options && typeof options === 'object' && 'action' in options) {
      const action = options.action;
      if (action && typeof action === 'object' && 'onClick' in action && typeof action.onClick === 'function') {
        const onClick = action.onClick;
        return [args[0], { ...options, action: { ...action, onClick: runtime.guard((...values: unknown[]) => Reflect.apply(onClick, action, values)) } }, ...args.slice(2)];
      }
    }
    return args;
  };
  return useMemo(() => new Proxy(toast, {
    apply(target, receiver, args: unknown[]) {
      if (runtime.guard(() => true)() !== true) return undefined;
      return Reflect.apply(target, receiver, guardedArgs(args));
    },
    get(target, name, receiver) {
      const method: unknown = Reflect.get(target, name, receiver);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        if (runtime.guard(() => true)() !== true) return undefined;
        return Reflect.apply(method, target, guardedArgs(args));
      };
    },
  }), [runtime]);
}
