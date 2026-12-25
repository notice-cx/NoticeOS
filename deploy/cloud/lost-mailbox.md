# Let a customer's only owner back in after a lost mailbox

A workspace has one owner, and that person can no longer read their email. They
cannot sign in, because the code goes to that mailbox.
[`hand-over-owner.sh`](hand-over-owner.sh) makes their new address the owner. It
works only after the server's owner has spoken with them in a video call, and
two days after everyone in the workspace was told.

**On a real server, every step needs the owner's approval first, including
`check`.** An agent can prepare a case and run the commands. The owner decides
each case, on a task of its own.

## First: do they need this?

| Situation | What helps |
| --- | --- |
| They are still signed in on any browser | They invite the new address as **owner** under **Settings → Members**, join with it, and remove the old one. A sign-in lasts up to 7 days after its last use |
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
> Members. If your workspace has another owner, ask them to invite you. If the
> mailbox is at your own domain, create the address again and sign in.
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
   signed in anywhere, and earlier handovers. The last line says whether `start`
   is possible.

3. **The owner makes the call** and approves the case on the task, with the
   workspace, the old address and the new one.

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

5. **Wait two days.** At any objection, end it at once:

   ```sh
   sh hand-over-owner.sh stop ~/noticeos "$WORKSPACE"
   ```

6. **Hand over,** at a time when the person has their new mailbox open. Earlier
   than two days after the messages, the command refuses:

   ```sh
   sh hand-over-owner.sh finish ~/noticeos "$WORKSPACE"
   ```

   It asks for the workspace's name and sends the new address an invitation. The
   person opens it and enters the code from their email. The command waits 15
   minutes for them. Then it removes the old owner from the workspace, signs them
   out everywhere, and ends the access of every agent they allowed. When the
   person needs longer, run `finish` again: the link works for 48 hours, and each
   run sends the same link and renews its time.

   When the old owner is signed in, has taken back the invitation, or has removed
   the new address, `finish` ends the handover instead.

7. **Write on the task** what the command prints. Tell the new owner to add a
   second owner under **Settings → Members**, and to connect their Google account
   again when the old one is gone too.

## What is recorded and what stays

- The workspace's record of changes keeps who asked for what: both addresses, who
  decided, why, the task, who was told and when, and each step after that.
  `check` lists it.
- The old account keeps its address and its other workspaces. It is signed out of
  those too. To delete it, see
  [Delete a person's account](delete-a-customer.md#delete-a-persons-account).
- Products, reports, settings and connections stay as they are.

## Limits

- It is only as safe as how well the owner knows the customer. It is made for
  the first customers, not for strangers.
- An old owner who signs in and out again before `finish` leaves no trace. The
  message therefore asks them to write as well, and to stay signed in.
- A server restored to a backup from before the handover has the old owner again.
  Run the steps again from `start`.
