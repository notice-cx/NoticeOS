---
title: "Tasks and agents"
description: "How the shared task board links a finding to a task, a change and its outcome, and what AI agents may and may not do in Notice today."
---

# Tasks and agents

This page covers the **Tasks** page, how a piece of work stays linked to its cause and its result, and what AI agents may and may not do.

## One shared task board

[Ntasks](/guides/keep-tasks-in-ntasks) stores your tasks. Connect it in **Settings** > **Task projects**. Link each asset to the Ntasks project with the matching task prefix. People and agents share the task history, approvals and evidence there.

The **Tasks** page is the Ntasks web app inside the Tower: the board of every project, each task's page, and your decisions, which you take there as the person signed in to Ntasks ([Tasks](/tower/tasks)).

A task can carry a card that records what the work is worth: the predicted change in the asset's money a month, how likely it is to pay off, your minutes to review it, the days until the result shows, how the change is measured, and the state and date at which the work is given up. An agent writes the card through the task tools, and you write it in **New task** or on the task's page. When a task closes as done, its card is kept as it stood: the prediction the change's outcome is graded against ([doc 04, Decision policy](../04-decision-policy.md)). A task can also record the kind of change it makes: content data, copy, a template, a feature or infrastructure.

An asset's own **Tasks** tab shows how many open tasks the asset's project has and how many wait on you, with **Decide** and **Open in Tasks**, which open the Tasks board on that project.

On `example.com`, the project might hold "Rewrite recipe titles", "Fix broken ingredient links" and a review of last week's search rankings that Notice filed automatically.

## Projects

A project is the task list for one asset. You add one under **Settings** > **Task projects** by choosing the asset and a short prefix; every task id in that project starts with the prefix, so "ex-14" is plainly `example.com`'s fourteenth task. An asset with no project shows "No task project for this asset" on its Tasks tab until you add one.

The steps for connecting a project are in [Connect a task project](/guides/connect-a-task-project).

## Owners and gates

Every task has an owner, which may be a person or an agent. An agent claims a task before starting it, so the board always shows who is working on what. When an agent names its model as it files, claims or closes a task, the task records the model too, and the **Agents** page counts the claimed and closed work under both the agent and the model.

Some steps only you can do: a credential, a decision, a step in an admin console. Those tasks carry a **human** label and appear under **Your decisions**, where you record your answer. An agent that needs you to pick one option files the options with the task; your pick, or your answer, is recorded on the task and returns it to ready work for an agent, and a task of type decision closes on it.

When a step must block until you approve it, the task carries a **gate**. A gated task leaves the ready list and stays out of it until you resolve the gate. An agent may ask for your approval by opening a gate, but only you resolve one: approval is never something an agent assumes.

## The key that links a finding to its outcome

Notice and Ntasks use the same task ID to link a finding to the work and its result.

![Task ex-14 links a finding to the work, the change logged on Results, the outcome check and the verdict returned to the task.](../images/finding-to-outcome.svg)

1. **A finding appears** on `example.com`'s asset page, say a query that lost its ranking, or an alert. Every such card has a **File task** button.
2. **File task** opens a draft with the asset, rule and finding key. After you file in Ntasks and the next task snapshot arrives, the finding shows the task ID and status.
3. **The work happens** and every commit names the task id.
4. **The task closes** with evidence such as a commit. Confirm the release separately in the product's deployment service.
5. **Log the change** on the product’s **Results** tab. Select the same task under **Which task**.
6. **An outcome check is registered** against that change, naming the task. When Google clicks for one search or one page can show whether the fix worked, as for a query that lost its ranking, logging the change as a **Deploy** registers the check for you. [Doc 08](../08-seo-geo-signals.md#executive-card-rules-—-inventory) lists those findings. A finding about Bing, page errors, page speed or several searches or pages registers none. **Results** then lists the deploy under **Deploys with no outcome check**. Choose **Watch the outcome** there when the change ships, because check days count from the day you register the check. The form opens with the deploy, its date and the task filled in.
7. **The result returns to the task** when Ntasks is connected and the check names the task. Review it before deciding whether to keep or reverse the change.

A task without the key is still a task; it is just not linked to a finding. The chain is never faked: no change is logged for a ship that did not happen, and no verdict is read off a chart instead of a check. The full rule is in [doc 05, Execution and accountability](../05-execution-and-accountability.md).

## Tasks close on evidence

A task does not close on "done". It closes on something checkable: a commit, a test run, a file, a URL. Prose alone is rejected. Someone other than the builder checks the work before it counts, and the builder's own report of success is not evidence.

This applies to people and agents alike. Saying "I did not finish this part" has no penalty; a false "done" means later reports cannot be trusted.

## What AI agents do in Notice today {#what-ai-agents-do-in-noticeos-today}

**On a standalone installation**, you start an external agent such as a coding assistant. [Connect it to Notice](/guides/connect-an-agent) for reports. Connect it separately to Ntasks for the task history. You can use reports before setting up Ntasks.

**In a hosted workspace**, you sign in and choose which access to grant the agent. The workspace's permissions still apply. The public demo gives visitors read-only access to sample data. [**Work history**](/tower/agents#work-history) shows what each agent reported, what Notice verified and which stop requests are still unconfirmed.

**Before a release**, check what your agent may change in the product's repository and who can deploy it. A decision in Ntasks records your instructions. Your repository and deployment service enforce publishing access. Neither a task nor a report connection grants it. Pause or stop an external agent in the tool running it.

**After a release**, record what shipped and register an [outcome check](/concepts/attribution-and-measurement). Notice compares the observed result with the target when enough data arrives. A rise in total visits alone cannot show what caused it.

**Planned for live products**, Notice will also run its own agents to maintain products, ship changes within the limits you choose and ask before going beyond them. Today's scheduled reports, briefings and checks do not publish changes.

## What agents are not allowed to touch

Three limits hold today, in every installation.

**You control release permission.** In this release, Notice cannot deploy a change to your product. Any release happens through your own tools.

**Only you can change how results are measured.** Which pages are held out, the thresholds alerts fire on, and the logged history of changes are not for agents to edit. If the thing being measured could adjust how it is measured, it eventually would.

**Some surfaces are off limits to automation, permanently**: sign-in, billing, security headers, database migrations, consent and privacy surfaces, and analytics or tracking code. No record of correct predictions makes them eligible for automation; a person does that work.

You can review the [planned controls for automatic changes](/operate/budgets-and-the-kill-switch).

## Related

- [Tasks](/tower/tasks), the screen
- [Connect a task project](/guides/connect-a-task-project)
- [Connect an agent](/guides/connect-an-agent)
- [Attribution and measurement](/concepts/attribution-and-measurement)
- [Budgets and the kill switch](/operate/budgets-and-the-kill-switch)
