/** The task tools of NoticeOS's MCP endpoint (hosted-mcp.mts), as their
 * names, arguments and descriptions, and the guides the endpoint serves. The
 * public demo lists these tools and runs each in its own Ntasks
 * (demo-ntasks.mts); an installation's tasks live in Ntasks, whose own MCP
 * endpoint serves its task tools, so a standalone endpoint lists none.
 */
import { HANDOFF_LABEL, TASK_HANDOFF_METADATA_FIELDS, TASK_HANDOFF_METADATA_LIMITS,
  TASK_HANDOFF_KINDS } from '../packages/contract/src/task-metadata.mjs';
import { createHash } from 'node:crypto';
import { agentConnectCommands } from './agent-access.mjs';
import { GATE_REASON_MAX } from '../packages/contract/src/task-gate.mjs';
import { TASK_CHOICE_KEYS, TASK_CHOICE_LIMITS } from '../packages/contract/src/task-choices.mjs';
import { TASK_RESOLUTIONS } from '../packages/contract/src/task-resolution.mjs';
import { TASK_CARD_LIMITS, TASK_MEASURABILITIES, TASK_REVENUE_FAMILIES } from '../packages/contract/src/task-card.mjs';
import { TASK_CHANGE_CLASSES } from '../packages/contract/src/task-change-class.mjs';

const STATUSES = ['open', 'in_progress', 'blocked', 'deferred', 'closed'] as const;
const TYPES = ['task', 'bug', 'feature', 'epic', 'chore', 'decision'] as const;
const DEPENDENCY_TYPES = ['blocks', 'related', 'discovered-from'] as const;
/** How many tasks one create_tasks call files. */
const BATCH = 25;
/** How many tasks one list_tasks page holds by default. */
const PAGE = 50;
/** The days of closed tasks a list reads by default, and at most. */
const CLOSED_DAYS = 7;
const CLOSED_HISTORY_DAYS = 56;
const TASK_LIMITS = Object.freeze({ identifier: 128, title: 512, body: 8192, comment: 4096, reason: 2048, rows: 200, labels: 32, links: 32 });
const MAINTENANCE_ACTIONS = ['answer', 'declined', 'owner_performed', 'completed', 'obsolete', 'superseded', 'duplicate', 'routine', 'release'] as const;
/** An idempotency key: retrying a call with the same key never repeats its change. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u;

/** The rules for a task's card and change_class: NoticeOS's own, so they hold
 * wherever the installation's tasks live, Ntasks included. */
export const INSTALLATION_TASK_RULES: readonly string[] = Object.freeze([
  '- Work meant to change money carries a card: the predicted change in USD a month, how likely it pays off, the operator\'s review minutes and your build minutes, the days until the ledger shows it, how it is measured, and the state and date to give up on it; the card a task closes with is kept as the prediction its outcome is graded against.',
  '- change_class names the kind of change a task makes, one of content-data, copy, template, feature and infra, which the autonomy ladder and the likelihood priors are kept by.',
]);

/** How to write a task that reads cold, said to every agent the task tools
 * reach (hosted-mcp.mts puts it in the server's instructions). The one copy:
 * AGENTS.md and config/beads.README.md point here. Lint checks the shape;
 * this is the content. */
export const TASK_QUALITY: readonly string[] = Object.freeze([
  'Writing a task: a stranger must be able to act on it without this conversation.',
  '- title: the outcome, in plain language.',
  '- description: plain labelled lines, unwrapped: WHAT, WHY with the numbers, WHERE as pointers that resolve in a repo (file paths, commits, doc sections), FIX. A bug also has a "## Steps to Reproduce" section.',
  '- acceptance: the proof that completes it, provable the day the work lands. Never "watch for N days": close on today\'s proof and name where a recurrence would show.',
  '- Implementation evidence cites the repo, commits and tests, never a session summary or temporary file. An existing owner answer cites its task comment or explicitly linked conversation, with the exact proposal and scope.',
  ...INSTALLATION_TASK_RULES,
  '- Work only a person can do (a decision, a credential, an admin step) carries the human label and is written for that person: the ask as the description\'s first line, technical notes last. When the person picks between options, pass them as choices: a question and two to six options keyed a, b, c… in order, each a one-line label with an optional detail, exactly one marked recommended. The Tower shows one button per option. A step that must wait for approval uses request_human_approval.',
  '- Too big for one working session: an epic with session-sized children. Three or more related tasks share an epic. depends_on only for a real blocking edge; related for the rest. Work waiting on a date is deferred with the reason.',
  '- Found work, including debt (two copies of one rule, a hardcoded value with a canonical source, half-done work), is a task, never a TODO comment, a list in a doc or a memory note. Claim before you build; close with the commit hash.',
  '- Before filing, search with list_tasks query for the title\'s key words, with no project to search every project. Work already filed gets a comment, never a second task; of two tasks already filed for one piece of work, close the later as duplicate with duplicate_of.',
  '- When nothing shipped, close_task takes a resolution: wont-do when the work will not be done, duplicate with duplicate_of when another task holds it, cant-reproduce when a bug does not happen again, already-handled when other work did it, no-longer-needed for a retired request; the reason still cites the evidence: what decided it, the other task\'s id, what was tried, or what handled it.',
  '- Human requests show the decision, one recommendation, the practical consequence and what proceeds after the answer. Reversible wording under established copy rules, internal refactoring, test repairs and backlog organization belong to agents within authorized work.',
  '- Production access (reads included), spending, external messages, destructive actions and material business or policy commitments require explicit action-specific owner approval. Credentials, prerequisites and old approvals never grant a new action. Retiring a gate grants no permission.',
]);

/** What the task tools gained lately, first in the guide so an agent that
 * read an earlier version learns the new tools and arguments without a
 * refusal: oldest first, each one line opening with its date, at most three
 * (a new entry drops the first). */
export const WHATS_CHANGED: readonly string[] = Object.freeze([
  '2026-10-21: create_task, create_tasks and update_task take card, what the work is worth, and change_class; update_task takes null to take either off; get_task and list_tasks return them as card and changeClass.',
  '2026-10-21: close_task as done keeps the task\'s card as it stood, with the commit its reason names, and get_task returns it as cardShipped; update_task then refuses a card for that task.',
  '2026-11-03: reconcile_task supports answer_mode relayed for local Claude Code sessions and quoted task comments, owner_performed for the owner’s completed action, and no-longer-needed for retirement. Relayed approvals close immediately and can be disputed on Tasks.',
]);

/** How a session starts, said in every session's instructions. */
export const TASK_START = 'Notice tasks and asset reports across your workspaces. Start with list_workspaces; every other tool takes a workspace from it. A tool that takes an idempotency_key: reuse the key when retrying it. On every create_task, create_tasks, claim_task and close_task, pass model: the name of the model you run as. The task records it beside your name, and the Agents page groups work by model; missing or unrecognized models share Other. Use get_agent_stats for activity statistics without individual task details.';
/** Said only where the panel tools are offered. */
export const PANEL_RULE = 'For an asset\'s search, traffic and product data, use get_panel then query_panel, never a provider\'s API, and cite the panel version you read.';
/** The order of task work, in the tools' own names. */
export const TASK_WORKFLOW: readonly string[] = Object.freeze([
  '1. list_workspaces, then list_projects: a project is one repository or asset, and its prefix starts each of its task ids.',
  '2. list_tasks with ready: true and no project for work nothing blocks anywhere; assignee: "me" for what you hold. get_task reads one with its comments before you choose.',
  '3. claim_task the moment you start, naming your model.',
  '4. comment_on_task with progress and evidence as the work moves.',
  '5. close_task with what shipped and its evidence (the commit hash or URL), naming your model.',
  '6. Found work goes to create_task, or create_tasks for several, in the project that owns it.',
  '7. A decision, credential or admin step only a person can do: label the task human, with choices when the person picks one option. A step that must wait for approval: request_human_approval. The owner may answer on Tasks or in conversation, including a local Claude Code session recorded as a relay.',
  '8. reconcile_task records the owner answer, takes off the human label and returns the task to agents, preserving the selected choice. Claim it to carry on, then close_task with the implementation commit. A person answering a decision directly on Tasks closes it on the answer instead.',
  '9. Use get_task then reconcile_task to record an existing owner answer and its exact scope; do not ask the owner to close the task or release an old assignment. For an answer received directly from the owner in your chat, set answer_mode: direct, include the exact question, reply and chat source, and map a decision-card selection with option when its label differs from the stored choice. This records your relay, not independent authentication. Other sources require verification. Match short replies to the proposal the owner saw. Apply a clearly scoped batch answer only to its named tasks. If ambiguous, ask one clarification only for the ambiguity.',
  '10. With concrete evidence and a plain explanation, reconcile_task may close completed outcomes, obsolete requests, explicitly superseded decisions or duplicates that retain complete scope elsewhere; routine work loses its human label. Code existing does not prove a business decision was approved. Keep history; update_task can reopen a closed task.',
  '11. Assignments are reservations: investigate an old assignment, verify its holder is no longer working and preserve progress before reconcile_task action release. Age alone never proves abandonment.',
  '12. When the owner declines an approval gate, use reconcile_task on the gate with action: declined, its current proposal, the exact owner response, owner identity, original source and full requested scope. For a direct chat answer include answer_mode: direct and the exact question with the action, environment and verification. This closes the gate as wont-do, records the declined action on its task, and leaves remaining authorized work available. The declined action must not happen. Retiring an obsolete gate also grants no permission and does not block the remaining work. Other open approvals still block closing.',
  '13. Relayed answers use answer_mode: relayed, the exact question, response, owner, scope and source claude-code:session/<session id> or comment:<id> preserving the relay. The approval closes immediately, is marked as relayed by the admitted agent, and the owner can Dispute it to reopen the gate and flag the recorder. No independent transcript authentication is claimed. Numbered batch replies require approval_item and a source comment preserving the item number. Owner-performed actions use action: owner_performed with the exact completed result in response, owner, scope and source; use answer_mode: relayed for an agent comment quoting that result. This closes as done, records approved and owner-performed, grants no new permission and preserves prior approval events. Obsolete and superseded requests close as no-longer-needed; only declined approvals close as wont-do.',
  '14. list_tasks accepts closed_days from 1 to 56 (default 7) to audit earlier closed gates before changing them. Preserve actual declines and each source event.',
  '15. Direct answers require an https:// or codex://threads/ conversation source and the human owner field. A comment:<id> source is for a source-verified answer authored by the owner with their exact response; an agent comment quoting an owner is a relay, not an owner-authored source. Preserve the original chat link for a direct relay. A changed proposal requires checking the actual question the owner saw; never replace their words to pass validation.',
  'These tools are the task interface: never run bd, bv or br in a project folder.',
]);
/** What get_task_guide names in its description and the instructions point at. */
export const TASK_GUIDE_TOOL = 'get_task_guide';

/** A guide's Markdown under `title`, with a version that changes whenever its body does. */
function versionedGuide(title: string, lines: readonly string[]): { readonly version: string; readonly guide: string } {
  const body = lines.join('\n');
  const version = createHash('sha256').update(body).digest('hex').slice(0, 12);
  return Object.freeze({ version, guide: `# ${title}\n\nGuide version ${version}; `
    + `list_workspaces returns the current one as guideVersion.\n\n${body}\n` });
}

/** The whole guide as Markdown, with a version that changes whenever its
 * text does (list_workspaces returns it too). The server's instructions are a
 * part of it (taskInstructions). */
export function taskGuide(panels: boolean): { readonly version: string; readonly guide: string } {
  return versionedGuide('Working with Notice tasks', ['## What changed', '', ...WHATS_CHANGED.map(entry => `- ${entry}`), '', '## Start', '', TASK_START, '',
    '## Workflow', '', ...TASK_WORKFLOW, '', '## Writing a task', '', ...TASK_QUALITY,
    ...(panels ? ['', '## Asset data', '', PANEL_RULE] : [])]);
}

/** Every session's instructions: the guide's start, its panel rule where the
 * panel tools are offered, and its rules for writing a task. */
export function taskInstructions(panels: boolean): string {
  return [panels ? `${TASK_START} ${PANEL_RULE}` : TASK_START,
    `${TASK_GUIDE_TOOL} returns these rules with the full workflow and what changed lately, at any time; list_workspaces returns `
      + 'its version as guideVersion, so read it again when that changes.', '', ...TASK_QUALITY].join('\n');
}

/** Where Ntasks serves its MCP endpoint, under its address. */
export const NTASKS_MCP_PATH = '/api/mcp';
const INSTALLATION_RULES_INTRO = 'Ntasks\'s guide holds the rules for writing a task. Tasks for this installation also follow these:';
const ASSET_START = 'Notice asset reports for this installation. Start with list_workspaces; every other tool here takes a workspace from it.';

/** Where the tasks are while they live in Ntasks at `origin` (null while the
 * ingest cannot say), said in place of the task rules, which Ntasks's own guide holds. */
export function ntasksTaskHome(origin: string | null): string {
  const endpoint = origin === null ? `the Ntasks address shown on the Tower's Settings → Task projects, followed by ${NTASKS_MCP_PATH}`
    : `${origin}${NTASKS_MCP_PATH}`;
  return `This installation's tasks live in Ntasks${origin === null ? '' : ` at ${origin}`}, and this server has no task tools. `
    + `Connect to Ntasks's MCP endpoint, ${endpoint}, for every task tool, and read the get_task_guide it serves before task work.`;
}

/** Where the tasks are while a standalone installation has no task service connected. */
export const NO_TASK_SERVICE = 'This installation has no task service connected, so it has no tasks and this server has no task tools. '
  + 'Connect Ntasks in the Tower under Settings → Task projects.';

/** Where the tasks are while a standalone installation's ingest has never said. */
export const TASK_HOME_UNKNOWN = 'The installation\'s ingest did not answer, so it is unknown whether its tasks live in Ntasks, and this server has no task tools. '
  + 'get_task_guide returns where they live once the ingest answers.';

/** The guide while no task service is connected, or `tasks` says why there are no tasks here. */
export function noTasksGuide(panels: boolean, tasks: string = NO_TASK_SERVICE): { readonly version: string; readonly guide: string } {
  return versionedGuide('Working with Notice', ['## Start', '', ASSET_START, '', '## Tasks', '', tasks,
    ...(panels ? ['', '## Asset data', '', PANEL_RULE] : [])]);
}

/** Every session's instructions while no task service is connected, or `tasks` says why there are no tasks here. */
export function noTasksInstructions(panels: boolean, tasks: string = NO_TASK_SERVICE): string {
  return [[ASSET_START, tasks, ...(panels ? [PANEL_RULE] : [])].join(' '),
    `${TASK_GUIDE_TOOL} here returns where the tasks live, at any time; list_workspaces returns its version as guideVersion, `
      + 'so read it again when that changes.'].join('\n');
}

/** What an agent with this connection alone says and does when it is asked for task work. */
const NTASKS_MISSING = 'If you have no Ntasks tools, such as claim_task, that connection is missing. Say so when the person asks for task work';

/** The guide while the tasks live in Ntasks: where they are, how to connect, and the rules this installation adds to Ntasks's. */
export function ntasksGuide(origin: string | null, panels: boolean): { readonly version: string; readonly guide: string } {
  const commands = origin === null ? null : agentConnectCommands('ntasks', origin);
  return versionedGuide('Working with Notice', ['## Start', '', ASSET_START, '', '## Tasks', '', ntasksTaskHome(origin),
    '', ...(commands === null ? [`${NTASKS_MISSING}.`] : [`${NTASKS_MISSING}, and give them the command to run in a terminal:`, '',
      `- Claude Code: ${commands.claude.split('\n').map(line => `\`${line}\``).join(', then ')}`, `- Codex: \`${commands.codex}\``, '',
      'Their browser then opens Ntasks, where they allow you.']),
    '', INSTALLATION_RULES_INTRO, ...INSTALLATION_TASK_RULES,
    ...(panels ? ['', '## Asset data', '', PANEL_RULE] : [])]);
}

/** Every session's instructions while the tasks live in Ntasks. */
export function ntasksInstructions(origin: string | null, panels: boolean): string {
  return [[ASSET_START, ntasksTaskHome(origin), `${NTASKS_MISSING}.`, ...(panels ? [PANEL_RULE] : [])].join(' '),
    `${TASK_GUIDE_TOOL} here returns where the tasks live and the command that connects to them, at any time; list_workspaces returns its version as guideVersion, `
      + 'so read it again when that changes.', '', INSTALLATION_RULES_INTRO, ...INSTALLATION_TASK_RULES].join('\n');
}

// ─── Tools ────────────────────────────────────────────────────────────────────
export interface TaskTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: Record<string, unknown>;
}
const PROJECT = { type: 'string', description: 'The projectId from list_projects.' };
const TASK = { type: 'string', description: 'The task id, such as abc-1x2.' };
/** Optional on a new task, a claim and a close: the Tower credits the work to this model as well as to the agent. */
const MODEL = { type: 'string', maxLength: TASK_LIMITS.identifier,
  description: 'The name of the model you run as, as you would say it. Pass it on every new task, claim and close: the Tower shows it beside your name, and the Agents page ranks your work by it.' };
const IDEMPOTENCY = { type: 'string', pattern: IDEMPOTENCY_KEY.source,
  description: 'A key you choose for this call. Retrying with the same key and arguments never repeats the change.' };
function schema(properties: Record<string, unknown>, required: readonly string[] = []): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false };
}
const TASK_IDS = (description: string) => ({ type: 'array', items: { type: 'string' }, maxItems: TASK_LIMITS.links, description });
/** The options a person picks from (task-choices.mts holds the rules the call is checked against). */
const CHOICES = Object.freeze({ type: 'object', additionalProperties: false, required: ['question', 'options'],
  description: 'When the task needs a person to pick one option. The Tower shows one button per option; the pick comes back on the task as choice.',
  properties: {
    question: { type: 'string', maxLength: TASK_CHOICE_LIMITS.question, description: 'What the person decides, asked as a question.' },
    options: { type: 'array', minItems: TASK_CHOICE_LIMITS.fewest, maxItems: TASK_CHOICE_LIMITS.most,
      items: schema({ key: { type: 'string', enum: TASK_CHOICE_KEYS, description: 'a for the first option, b for the second, and so on in order.' },
        label: { type: 'string', maxLength: TASK_CHOICE_LIMITS.label, description: 'One line: the words on the option\'s button.' },
        detail: { type: 'string', maxLength: TASK_CHOICE_LIMITS.detail, description: 'What choosing it means, when the label leaves it out.' },
        recommended: { type: 'boolean', description: 'true on exactly one option: the one you recommend.' } }, ['key', 'label']) },
  } });
const CARD_LIMITS = TASK_CARD_LIMITS;
/** Why a task is worth doing (task-card.mts holds the rules the call is checked against). */
const CARD = Object.freeze({ type: 'object', additionalProperties: false,
  required: ['valuePerMonth', 'likelihood', 'reviewMinutes', 'daysToSignal', 'measurability'],
  description: 'What the work is worth, for work meant to change money. The card a task closes with as done is kept as the prediction its outcome is graded against. '
    + 'The server records who wrote it and when.',
  properties: {
    valuePerMonth: { type: 'number', minimum: CARD_LIMITS.valuePerMonth.min, maximum: CARD_LIMITS.valuePerMonth.max,
      description: `The change in ledger value it predicts, USD a month, ${CARD_LIMITS.valuePerMonth.min} to ${CARD_LIMITS.valuePerMonth.max}; a loss it avoids counts as positive.` },
    likelihood: { type: 'number', minimum: CARD_LIMITS.likelihood.min, maximum: CARD_LIMITS.likelihood.max,
      description: `How likely it pays off, ${CARD_LIMITS.likelihood.min} to ${CARD_LIMITS.likelihood.max}.` },
    reviewMinutes: { type: 'number', minimum: CARD_LIMITS.reviewMinutes.min, maximum: CARD_LIMITS.reviewMinutes.max,
      description: `The operator's minutes to review and decide it, ${CARD_LIMITS.reviewMinutes.min} to ${CARD_LIMITS.reviewMinutes.max}, priced at the installation's operator rate.` },
    buildMinutes: { type: 'number', minimum: CARD_LIMITS.buildMinutes.min, maximum: CARD_LIMITS.buildMinutes.max,
      description: `Your minutes to build it, ${CARD_LIMITS.buildMinutes.min} to ${CARD_LIMITS.buildMinutes.max}; recorded, not priced.` },
    daysToSignal: { type: 'integer', minimum: CARD_LIMITS.daysToSignal.min, maximum: CARD_LIMITS.daysToSignal.max,
      description: `Whole days until the ledger shows whether it worked, ${CARD_LIMITS.daysToSignal.min} to ${CARD_LIMITS.daysToSignal.max}.` },
    measurability: { type: 'string', enum: TASK_MEASURABILITIES,
      description: 'How the change is measured: cohort, holdout, or unmeasured when neither applies.' },
    revenueFamily: { type: 'string', enum: TASK_REVENUE_FAMILIES, description: 'The revenue it moves.' },
    durability: { type: 'number', minimum: CARD_LIMITS.durability.min, maximum: CARD_LIMITS.durability.max,
      description: `How durable and diversified the gain is, a multiplier from ${CARD_LIMITS.durability.min} to ${CARD_LIMITS.durability.max}; 1 when left out.` },
    kill: { ...schema({ state: { type: 'string', maxLength: CARD_LIMITS.killState, description: 'One line: the state that, still true on date, gives the task up.' },
      date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'YYYY-MM-DD. It is also the task\'s due date.' } }, ['state', 'date']),
      description: 'When to give up on it.' },
    note: { type: 'string', maxLength: CARD_LIMITS.note, description: 'One line: why the money moves.' },
  } });
const CHANGE_CLASS = Object.freeze({ type: 'string', enum: TASK_CHANGE_CLASSES,
  description: 'The kind of change the task makes. The autonomy ladder and the likelihood priors are kept by it.' });
/** A new task's fields, for create_task and each entry of create_tasks. */
const NEW_TASK = Object.freeze({ title: { type: 'string', maxLength: TASK_LIMITS.title },
  description: { type: 'string', maxLength: TASK_LIMITS.body },
  type: { type: 'string', enum: TYPES, description: 'decision records a choice; label it human when a person must make it.' },
  priority: { type: 'integer', minimum: 0, maximum: 4, description: '0 is most urgent.' },
  labels: { type: 'array', items: { type: 'string' }, maxItems: TASK_LIMITS.labels },
  parent: { type: 'string', description: 'A parent task id.' },
  acceptance: { type: 'string', maxLength: TASK_LIMITS.body, description: 'What proves it done.' },
  depends_on: TASK_IDS('Tasks this one waits on: it is not ready until they close.'),
  blocks: TASK_IDS('Tasks that wait on this one.'),
  related: TASK_IDS('Tasks it relates to, without waiting on them; may name another project in this workspace.'),
  discovered_from: TASK_IDS('Tasks whose work turned this one up.'),
  approval: { type: 'string', maxLength: GATE_REASON_MAX,
    description: 'What a person must approve before it proceeds. Opens a gate that holds it out of ready work, as request_human_approval does.' },
  choices: CHOICES, card: CARD, change_class: CHANGE_CLASS,
  metadata: { type: 'object', additionalProperties: false, required: TASK_HANDOFF_METADATA_FIELDS,
    description: 'The complete source identity from a copied Notice handoff. Only these five fields are accepted; they grant no authority.',
    properties: {
      noticeos_source: { type: 'string', const: HANDOFF_LABEL },
      noticeos_asset: { type: 'string', maxLength: TASK_HANDOFF_METADATA_LIMITS.asset, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]*$' },
      noticeos_kind: { type: 'string', enum: TASK_HANDOFF_KINDS },
      noticeos_rule: { type: 'string', minLength: 1, maxLength: TASK_HANDOFF_METADATA_LIMITS.value },
      noticeos_key: { type: 'string', minLength: 1, maxLength: TASK_HANDOFF_METADATA_LIMITS.value },
    } } });
const READ = Object.freeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });
const WRITE = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });

export const TASK_MCP_TOOLS: readonly TaskTool[] = Object.freeze(([
  { name: 'reconcile_task', description: 'Record an existing owner answer, retire a completed/obsolete/superseded/duplicate human request, '
      + 'record a declined approval gate, remove a routine human label, or release a confirmed inactive assignment. Read get_task first and send its proposal snapshot. '
      + 'For linkless local conversations use answer_mode relayed with the exact question, reply, owner, scope and claude-code:session/<session id> or a comment preserving those words. Relayed approvals close immediately and the owner may dispute them. owner_performed records the owner’s completed result as done without granting an agent permission. Obsolete requests close as no-longer-needed. '
      + 'Evidence and a plain explanation are required. For an answer received directly from the owner in this chat, use answer_mode: direct with the exact question and reply; your authenticated agent identity is recorded as the recorder. Otherwise verify owner identity and the exact proposal in the linked source. Never invent an answer. '
      + 'For batch replies, call once per explicitly named task within the answered scope. '
      + 'Retirement grants no permission; production reads/writes, spending, messages, destructive actions and material commitments still require explicit action-specific approval.',
    inputSchema: schema({ project: PROJECT, task: TASK,
      action: { type: 'string', enum: MAINTENANCE_ACTIONS },
      proposal: { type: 'string', description: 'The exact proposal snapshot from get_task for the proposal the owner saw.' },
      explanation: { type: 'string', maxLength: 800, description: 'Plain-language reason for this disposition.' },
      evidence: { type: 'string', maxLength: 800, description: 'Concrete commit, task, test or source reference proving the reason; code alone never proves approval.' },
      response: { type: 'string', maxLength: 1000, description: 'For answer, declined or owner_performed: exact owner words. A, a recommendation reply, a clear direction or the explicit refusal.' },
      owner: { type: 'string', description: 'Required for answer, declined or owner_performed: the human owner, never the relaying agent.' },
      source: { type: 'string', description: 'Original source: comment:<id> on this task, https:// or codex://threads/ conversation, or claude-code:session/<session id> with answer_mode relayed. owner_performed requires the owner’s reported result, never agent implementation evidence.' },
      scope: { type: 'string', maxLength: 1000, description: 'For answer: exactly what the owner authorized. An approval gate requires its exact full Reason text.' },
      answer_mode: { type: 'string', enum: ['direct', 'relayed'], description: 'direct requires a chat URL; relayed also accepts claude-code:session/<session id> or a task comment quoting the exact question and reply. Both record the admitted agent without independent authentication. Relayed approvals close immediately and the owner can dispute them. Omit for source-verified answers.' },
      question: { type: 'string', maxLength: 1000, description: 'For direct or relayed answers: the exact question presented to the owner. Approval questions must include the complete requested action, environment and verification.' },
      approval_item: { type: 'integer', minimum: 1, maximum: 99, description: 'For a numbered batch approval relayed from a source comment: the item the gate requests. The source must preserve its number and the exact question and reply.' },
      option: { type: 'string', enum: TASK_CHOICE_KEYS, description: 'For a direct decision-card answer: the stored option corresponding to the exact selected reply. Preserve the reply in response; never map an uncertain or conflicting answer.' },
      duplicate_of: { type: 'string', description: 'For duplicate: open task retaining complete scope. Duplicate gates must match the full request.' },
      holder: { type: 'string', description: 'For release: exact current assignee.' },
      inactive: { type: 'boolean', description: 'For release: true only after checking the holder is no longer working; age alone is insufficient.' },
      activity_check: { type: 'string', maxLength: 800, description: 'For release: activity evidence and how it was checked.' },
      progress: { type: 'string', maxLength: 1000, description: 'For release: preserved progress, commits and remaining implementation.' },
      model: MODEL, idempotency_key: IDEMPOTENCY }, ['project', 'task', 'action', 'proposal', 'explanation', 'evidence', 'idempotency_key']),
    annotations: WRITE, },
  { name: 'list_projects', description: 'List the task projects in this workspace.',
    inputSchema: schema({}), annotations: READ, },
  { name: 'get_agent_stats', description: 'Agent work statistics grouped by model, in name order: current and blocked counts, closes in 7 days and the 7 before, changes shipped where merges are recorded, and eight weeks of velocity. No ranking or awards. Unknown models share Other. Returns aggregates without task details. Omit project for the whole workspace; failed projects are named in broken.',
    inputSchema: schema({ project: { ...PROJECT, description: 'The projectId from list_projects; omit for workspace totals.' } }), annotations: READ, },
  { name: 'list_tasks', description: 'List tasks, most urgent first: every open one and those closed in the last 7 days, in one project or, '
      + 'with no project, in every project of the workspace, each then naming its project. '
      + 'Each is a summary, leaving out fields with no value; get_task reads one in full. Filters narrow it live, so search here '
      + 'rather than keeping a copy. Answers a page at a time: pass nextOffset as offset for the next.',
    inputSchema: schema({ project: { ...PROJECT, description: 'The projectId from list_projects; leave it out to list every project.' },
      query: { type: 'string', maxLength: 512, description: 'Only tasks whose id, title, description, acceptance or labels hold every word of this, ignoring case.' },
      status: { type: 'array', items: { type: 'string', enum: STATUSES }, description: 'Only these statuses.' },
      ready: { type: 'boolean', description: 'Only tasks with nothing blocking them.' },
      assignee: { type: 'string', maxLength: TASK_LIMITS.identifier, description: 'Only tasks assigned to this name; "me" for the tasks you hold.' },
      parent: { type: 'string', description: 'Only the direct children of this task.' },
      labels: { type: 'array', items: { type: 'string' }, description: 'Only tasks carrying every one of these labels.' },
      type: { type: 'array', items: { type: 'string' }, description: 'Only these types, such as decision or gate.' },
      created_after: { type: 'string', description: 'Only tasks created at or after this: YYYY-MM-DD or an ISO time.' },
      created_before: { type: 'string', description: 'Only tasks created before this.' },
      updated_after: { type: 'string', description: 'Only tasks changed at or after this.' },
      updated_before: { type: 'string', description: 'Only tasks last changed before this.' },
      closed_days: { type: 'integer', minimum: 1, maximum: CLOSED_HISTORY_DAYS, description: `Read closed tasks from this many days (default ${CLOSED_DAYS}, at most ${CLOSED_HISTORY_DAYS}), for historical gate audits.` },
      limit: { type: 'integer', minimum: 1, maximum: TASK_LIMITS.rows, description: `At most this many (default ${PAGE}).` },
      offset: { type: 'integer', minimum: 0, description: 'Skip this many, from the previous answer\'s nextOffset.' } }),
    annotations: READ, },
  { name: 'get_task', description: 'Read one task with its comments.',
    inputSchema: schema({ project: PROJECT, task: TASK }, ['project', 'task']), annotations: READ, },
  { name: 'get_task_history', description: 'Read changed fields, old/new values, recorded actors and actions, newest first. Unmatched audit events have no revision; unknown models remain null. Set snapshots for full task versions.',
    inputSchema: schema({ project: PROJECT, task: TASK,
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'At most this many changes (default 50).' },
      snapshots: { type: 'boolean', description: 'Include full task snapshots instead of compact field changes (default false).' } }, ['project', 'task']),
    annotations: READ, },
  { name: 'create_task', description: 'Create a task in a project, with its links, naming your model. The result\'s lint names sections it still lacks; '
      + 'add them with update_task. create_tasks files many in one call.',
    inputSchema: schema({ project: PROJECT, ...NEW_TASK, model: MODEL, idempotency_key: IDEMPOTENCY }, ['project', 'title', 'idempotency_key']),
    annotations: WRITE, },
  { name: 'create_tasks', description: `Create up to ${BATCH} tasks in one call, in order, naming your model. A parent or link may name an earlier `
      + 'task of the same call as #0 for the first, #1 for the second. Stops at the first task refused and says which; '
      + 'retrying with the same idempotency_key and tasks never files one twice.',
    inputSchema: schema({ project: PROJECT,
      tasks: { type: 'array', minItems: 1, maxItems: BATCH, items: schema(NEW_TASK, ['title']) },
      model: MODEL, idempotency_key: IDEMPOTENCY }, ['project', 'tasks', 'idempotency_key']),
    annotations: WRITE, },
  { name: 'claim_task', description: 'Assign an open task to yourself and start it, naming your model. Fails if someone else holds it.',
    inputSchema: schema({ project: PROJECT, task: TASK, model: MODEL, idempotency_key: IDEMPOTENCY }, ['project', 'task', 'idempotency_key']),
    annotations: WRITE, },
  { name: 'update_task', description: 'Change a task\'s fields. Use close_task to close one and claim_task to take one. The result\'s lint names sections it still lacks.',
    inputSchema: schema({ project: PROJECT, task: TASK, status: { type: 'string', enum: STATUSES.filter(status => status !== 'closed') },
      priority: { type: 'integer', minimum: 0, maximum: 4 }, title: { type: 'string', maxLength: TASK_LIMITS.title },
      description: { type: 'string', maxLength: TASK_LIMITS.body }, assignee: { type: 'string' },
      parent: { type: 'string', description: 'A parent task id, or "" for none.' },
      defer: { type: 'string', description: 'YYYY-MM-DD to hide it until then, or "" to clear.' },
      acceptance: { type: 'string', maxLength: TASK_LIMITS.body },
      add_labels: { type: 'array', items: { type: 'string' } }, remove_labels: { type: 'array', items: { type: 'string' } },
      related: TASK_IDS('Add nonblocking related tasks in this workspace, including other projects.'),
      choices: { ...CHOICES, type: ['object', 'null'],
        description: 'A whole new set of choices, or null to take them off. Refused once a person has chosen.' },
      card: { ...CARD, type: ['object', 'null'],
        description: `A whole new card, or null to take it off. Refused once the task closed as done: its card then stays as it shipped. ${CARD.description}` },
      change_class: { ...CHANGE_CLASS, type: ['string', 'null'], enum: [...TASK_CHANGE_CLASSES, null],
        description: `${CHANGE_CLASS.description} null takes it off.` },
      idempotency_key: IDEMPOTENCY }, ['project', 'task', 'idempotency_key']),
    annotations: WRITE, },
  { name: 'comment_on_task', description: 'Add a comment to a task.',
    inputSchema: schema({ project: PROJECT, task: TASK, text: { type: 'string', maxLength: TASK_LIMITS.comment },
      idempotency_key: IDEMPOTENCY }, ['project', 'task', 'text', 'idempotency_key']),
    annotations: WRITE, },
  { name: 'add_dependency', description: 'Record that a task depends on another. A blocks dependency, the default, keeps the task out of ready work until the other is closed.',
    inputSchema: schema({ project: PROJECT, task: TASK, depends_on: { type: 'string', description: 'The task id it depends on.' },
      type: { type: 'string', enum: DEPENDENCY_TYPES, description: 'blocks (default), related or discovered-from.' } }, ['project', 'task', 'depends_on']),
    annotations: WRITE, },
  { name: 'remove_dependency', description: 'Remove a dependency between two tasks. One on a human gate or decision stays until a person decides it.',
    inputSchema: schema({ project: PROJECT, task: TASK, depends_on: { type: 'string', description: 'The task id it depends on.' } },
      ['project', 'task', 'depends_on']),
    annotations: Object.freeze({ ...WRITE, destructiveHint: true }), },
  { name: 'request_human_approval', description: 'Ask a person to approve before a task proceeds. This opens a gate, a separate item '
      + 'that holds the task out of ready work until the owner approves its scope. Record an existing answer with reconcile_task. To ask without holding the task, comment '
      + 'on it instead. Asking again with the same reason returns the open request.',
    inputSchema: schema({ project: PROJECT, task: TASK,
      reason: { type: 'string', maxLength: GATE_REASON_MAX, description: 'What the person is asked to approve.' } }, ['project', 'task', 'reason']),
    annotations: WRITE, },
  { name: 'close_task', description: 'Close a task with the reason it is done, citing evidence such as a commit or URL, and naming your model. '
      + 'When nothing shipped, pass the resolution that says why; the reason still cites the evidence. '
      + 'A task it depends on may still be open; an approval it waits on must first be answered or retired. A declined action must not happen.',
    inputSchema: schema({ project: PROJECT, task: TASK, reason: { type: 'string', maxLength: TASK_LIMITS.reason },
      resolution: { type: 'string', enum: TASK_RESOLUTIONS, description: 'How it ended: done (the default) when the work shipped; wont-do, '
        + 'duplicate, cant-reproduce or already-handled when nothing did.' },
      duplicate_of: { type: 'string', description: 'With resolution duplicate: the id of the task in this project it duplicates. The two are linked as related.' },
      model: MODEL, idempotency_key: IDEMPOTENCY }, ['project', 'task', 'reason', 'idempotency_key']),
    annotations: WRITE, },
] satisfies TaskTool[]));
