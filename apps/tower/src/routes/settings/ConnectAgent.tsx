import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { TASK_SOURCES_PATH } from '@shared/task-source';
import { CopyCommand } from '@/components/CopyCommand';
import { Button } from '@/components/ui/button';
import { useTaskService } from '@/hooks/useTaskService';
import { useWall } from '@/hooks/useWall';
import { useBrowserContext, useCanEditWorkspace } from '@/lib/browser-context';
import { SettingsPanel } from '@/routes/settings/SettingsPanel';
import { agentConnectCommands } from '../../../../../scripts/agent-access.mjs';

/** `id` is also the word that starts the client in a terminal. */
const CLIENTS = [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }] as const;

/** From the workspace to a first answer in the person's own agent. Notice and
 * Ntasks are two connections with a sign-in each, so each step says what its
 * connection gives the agent. */
export function ConnectAgent() {
  const [client, setClient] = useState<(typeof CLIENTS)[number]>(CLIENTS[0]);
  const { workspaceLabel } = useBrowserContext();
  const canEdit = useCanEditWorkspace();
  const { data: wall } = useWall();
  const tasks = useTaskService().data;
  const notice = agentConnectCommands('notice', window.location.origin);
  const ntasks = tasks?.connected && tasks.origin ? agentConnectCommands('ntasks', tasks.origin) : null;
  if (!notice) return null;
  return <SettingsPanel id="connect" title="Connect an agent">
    <div role="group" aria-label="Your agent" className="mb-4 flex flex-wrap gap-2">{CLIENTS.map(entry => <Button key={entry.id}
      type="button" variant={entry === client ? 'outline' : 'ghost'} aria-pressed={entry === client}
      className={entry === client ? 'bg-accent-soft text-accent-text' : undefined} onClick={() => setClient(entry)}>{entry.label}</Button>)}</div>
    <p className="mb-5 max-w-prose text-sm text-muted-foreground">Install {client.label} on this computer first, and sign in to it with your own account.</p>
    <ol className="space-y-5">
      <Step title="Connect Notice" detail="Lets your agent read your product reports and data. Run this in a terminal, then select Allow in your browser.">
        <CopyCommand block command={notice[client.id]} label={`the Notice command for ${client.label}`} mark={{ 'data-connect': 'notice' }} />
      </Step>
      {canEdit && wall?.assets.length === 0 ? <Step title="Add a product" detail="Your agent answers from the products in this workspace.">
        <Button asChild variant="outline"><Link to="/assets/new">Add a product</Link></Button>
      </Step> : <Step title="Ask a first question" detail={`Type ${client.id} in the terminal and press Enter. When it has started, paste this question.`}>
        <CopyCommand block wrap command={firstQuestion(workspaceLabel)} label="the first question" mark={{ 'data-connect': 'question' }} />
      </Step>}
      {ntasks ? <Step title="Connect Ntasks" detail="Ntasks is where your tasks are kept. Lets your agent find tasks, take them on and close them. You sign in there as a member of the Ntasks workspace; its owner can invite you.">
        <CopyCommand block command={ntasks[client.id]} label={`the Ntasks command for ${client.label}`} mark={{ 'data-connect': 'ntasks' }} />
      </Step> : canEdit && tasks?.connected === false ? <Step title="Connect Ntasks" detail="Ntasks is where your tasks are kept. Set it up for this workspace first.">
        <Button asChild variant="outline"><Link to={TASK_SOURCES_PATH}>Set up Ntasks</Link></Button>
      </Step> : null}
    </ol>
  </SettingsPanel>;
}

/** A name that does nothing in a terminal, where the question can be pasted by
 * mistake: inside its double quotes a shell acts on $, backticks, \, " and !. */
const PLAIN_NAME = /^[\p{L}\p{M}\p{N} .,:'&()/+_-]+$/u;

function firstQuestion(workspace: string | null): string {
  return `Use Notice${workspace && PLAIN_NAME.test(workspace) ? ` and my workspace "${workspace}"` : ''}. Which of my products changed most in the last 28 days, and which numbers show it?`;
}

function Step({ title, detail, children }: { title: string; detail: string; children: ReactNode }) {
  return <li className="space-y-2">
    <h3 className="text-sm font-medium">{title}</h3>
    <p className="max-w-prose text-sm text-muted-foreground">{detail}</p>
    {children}
  </li>;
}
