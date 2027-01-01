# Let a customer's only owner back in after a lost mailbox

A workspace has one owner, and that person can no longer read their email. They
cannot sign in, because the code goes to that mailbox.
[`hand-over-owner.sh`](hand-over-owner.sh) makes their new address the owner. It
works only after the server's owner has spoken with them in a video call, and
two days after everyone in the workspace was told.

**On a real server, every step needs the owner's approval first, including
`check`.** An agent can prepare a case and run the commands. The owner decides
each case, on a task of its own.

The steps name `~/noticeos`, the folder of a server set up before the folder was
called `notice`. On a newer server, use `~/notice`.

## First: do they need this?

| Situation | What helps |
| --- | --- |
| They are still signed in on any browser | They invite the new address as **owner** under **Settings → Members**, join with it, and remove the old one. They must do it at once: when they are signed out everywhere, they cannot sign in again without the mailbox |
| The workspace has another owner | That owner does the same for them |
| The mailbox is at their own domain | They create the address again at their email provider and sign in |
| One owner, signed out everywhere, mailbox gone for good | The steps below |

## What never gives access

- A request, an email from any address, an invoice, an ID scan, a screenshot, or
  the claim to have bought the company.
- A disagreement about who owns the business. Say no until they have settled it.
- An agent's judgment. Only the owner decides, after the call.

## The answer to the person who asks

Send the same answer to everyone, also when no such workspace exists:

> Thank you for writing. These three ways are the quickest. If you are still
> signed in on any browser, invite your new address as an owner under Settings,
> Members. Please do it today: when you are signed out everywhere, you cannot
> sign in again without your old mailbox. If your workspace has another owner,
> ask them to invite you. If the mailbox is at your own domain, create the
> address again and sign in.
>
> If none of them works, we need a video call. Please send us the name of the
> workspace, the address you signed in with, your new address, and two times
> that suit you.

Until the case is approved, do not say whether the workspace exists, who is in
it, or whether an answer in the call was right. When the answer is no, write
only: "We cannot give access on this request."

## The video call

The owner makes the call, with the list from `check` at hand. Keep the camera on
and do not read anything out from the list.

1. **Do I know this person?** If not, call them back on a number you had before
   this request, or ask somebody you both know.
2. "Which products are in the workspace, and which services did you connect?"
3. "Who else is in it, and what may they do?"
4. "When did you last sign in, and what did you do there?"
5. "What happened to the mailbox? Who can read it today?" When somebody still
   can, that person signs in instead.
6. "Does anybody else have a say in who owns this workspace?"

End every call the same way: "I will write to you." Say no when a face stays
hidden, an answer does not fit the list, or somebody pushes for speed.

## The steps

You need a server that runs a version with this command, its backup worker on,
and `hand-over-owner.sh` from a merged commit, in a folder of its own on the
server. The id of the workspace is in
[the list of workspaces](delete-a-customer.md#before-you-begin).

```sh
WORKSPACE=<workspace id>
```

1. **Create a task** for the case, with the name and both addresses the person
   gave. Everything below is written on it.

2. **Look.** This changes nothing and writes to nobody:

   ```sh
   sh hand-over-owner.sh check ~/noticeos "$WORKSPACE"
   ```

   It lists the products, the connections, the people, whether the owner is
   signed in anywhere or when they last signed in, and earlier handovers. A
   sign-in stays on record for up to 30 days after it ended. The last line says
   whether `start` is possible. `start` needs the owner signed out everywhere,
   and a sign-in ends 7 days after Notice was last used in that browser. While a
   handover is running, `check` says who was told, who was not, and whether the
   old owner has signed in since.

3. **The owner makes the call** and approves the case on the task, with the
   workspace, the old address and the new one. The approval also covers that the
   new person can read the products, the revenue and the costs before they are
   the owner. In step 7 they are a viewer first, usually for a few seconds. If
   the command breaks off just then, they stay a viewer until somebody runs
   `finish` or `stop`.

4. **Tell everyone:**

   ```sh
   sh hand-over-owner.sh start ~/noticeos "$WORKSPACE"
   ```

   It asks for the new address, who decided, why, the task, and the address for
   objections, which must be a mailbox that somebody reads on both days. It shows
   the message and asks for the workspace's name. The message goes to the address
   for objections first, then to the old address and all members. The new address
   gets nothing. Nobody's access changes.

   - **If the mail service does not accept the first copy,** nobody was told.
     Repair the mail and run `start` again.
   - **If it does not accept one address,** the command names it and asks whether
     the two days begin without it. That can happen when the old mailbox no longer
     exists.
   - **If it says that nobody in the workspace could be told,** nobody there can
     object, and the call is the only check. Write that on the task, and let the
     owner decide again before you go on.
   - **If the two days did not begin,** and nobody has objected meanwhile, run
     `start` again. Everyone gets the message again. When the old owner has
     signed in since the first message, `start` refuses once and says so: they
     can read their email. Ask them before you begin again.

5. **Wait two days.** People can object in these ways, and one objection is
   enough:

   - Everyone who got the message can reply to it or write to the address for
     objections. Both should arrive in the same mailbox.
   - The old owner can also sign in, even if they sign out again. `finish` sees
     that by itself. A sign-in that ended before the messages does not count,
     however long it was used.
   - Somebody may tell you in another way, such as a call. That counts too.

   End it at once:

   ```sh
   sh hand-over-owner.sh stop ~/noticeos "$WORKSPACE"
   ```

   It asks who ends it and who objected. It takes the new address out if it had
   joined, and then says who is in the workspace.

6. **Look for objections and returned mail.** Read the mailbox for objections.
   If the address that sends the mail has a mailbox, read that one too, because
   some mail programs answer the sender. `check` names the address. Then open the
   list of returned messages at the mail service: the command notices only an
   address that was refused at once, not a message that came back later. Add to
   the task whom the message did not reach.

7. **Hand over,** at a time when the person has their new mailbox open. The
   command works from two days to six days after the messages:

   ```sh
   sh hand-over-owner.sh finish ~/noticeos "$WORKSPACE"
   ```

   It shows who decided, the task, the dates, who was told and who was not. Go on
   only when that fits the task. It asks for the workspace's name and sends the
   new address an invitation. The person opens it and enters the code from their
   email. The command waits 15 minutes for them. They join as a viewer, who reads
   the products, the revenue and the costs and can change nothing. Within
   seconds, one step makes them the owner, removes the old owner, signs them out
   everywhere, and ends the access of every agent they allowed. Then they reload
   the page.

   - **If somebody objects while the command waits,** open a second window, set
     `WORKSPACE` there as above and run `stop`. `finish` then says that the
     handover was ended and changes nothing more.
   - **If the person does not join in time,** the link stops working. Run `finish`
     again when they are ready. It sends the same link.
   - **If the command breaks off,** the link works for at most 20 minutes after it
     was sent, and somebody who joined with it stays a viewer, also after the
     sixth day. Run `finish` or `stop` the same day. `check` says whether they
     have joined.
   - **If the old owner has signed in since the message,** `finish` ends the
     handover instead, also when they signed out again.
   - **At the six-day deadline,** the invitation expires even if the command
     is still waiting. `finish` ends the handover, including when the deadline
     passes during confirmation or the ownership change. Begin again with
     `start`, which writes to everyone again.

8. **Write on the task** what the command prints. Tell the new owner to:

   - add a second owner under **Settings → Members**;
   - look at **Pending invitations** there. `finish` lists the ones that the old
     owner sent and that still work;
   - connect their Google account again when the old one is gone too.

## What is recorded and what stays

- The workspace's record of changes keeps who asked for what: both addresses, who
  decided, why, the task, who was told and when, and each step after that.
  `check` lists it.
- The old account keeps its address and its other workspaces. It is signed out of
  those too. The times of its last sign-ins stay on record for up to 30 days,
  because a sign-in can be an objection to a handover of another workspace. To
  delete the account, see
  [Delete a person's account](delete-a-customer.md#delete-a-persons-account). Both
  addresses stay in the record of changes, also after that.
- Products, reports, settings and connections stay as they are.

## Limits

- It is only as safe as how well the owner knows the customer. It is made for
  the first customers, not for strangers.
- The command cannot check the approval. It shows what was typed at `start`, and
  this guide asks for the owner's yes on the task before every step.
- A new sign-in counts as an objection from the first message until `finish`.
  After `finish`, the old owner can only write to you.
- A server restored to a backup from before the handover has the old owner again.
  Run the steps again from `start`.
