## Approvals

The record of what the person said about things they were shown, so an approved screen cannot quietly go back. Types and rules: `packages/core/inbox-approvals.ts`.

**Nothing is written to make an entry** (`packages/shared/inbox/approvals.ts`). It is read from:

- Review: a version they said Looks good to (or 👍), and one they sent back.
- A card that shows pictures (a choice's, a Before or After, `Shows:`): their answer. A picked choice is `picked`; only their own words is `said`. Skipped, unanswered and set aside are nothing.
- `approvals add`: a yes outside a card (`told`): their own message, or an agent's with their words quoted (`relayed`).

`looks_good`, `picked` and `told` are protected; `said` and `sent_back` are not. A later protected answer about the same subject overrides the older one, and so does an entry that names it (`replaces`). A later no about a newer version overrides nothing.

**What commands add** is a mark on the message (`InboxMessage.approvals`, keyed by the card's question key, `""` for the message): commits, pull requests, screens, what it replaces, `told`, and `out` (taken out for a fault). Nothing is sent and nobody is woken. Agents do not see the mark on messages.

**Linked computers** (mark `approvals`): each answers for its own threads, `?machines=1` joins them and settles over the joined list; a mark goes to the computer that has the message. One that is away or older is named in `missing`, and every command says so.

**`approvals check`** (`packages/server/inbox-approvals-check.ts`) reads git and `.product/screens.json` (screen → files; `shared` files count for every screen; a `watched` file no screen names is reported):

- the screens a change touches and what was said about them;
- screens it changes with no yes of its own;
- what it **takes back**: lines an approved commit added (its named commits, else the merged pull requests linked to it, else its thread's when the thread has only one) that a later change removed and that are not back, walked change by change, so a screen approved and taken out again inside one release still shows. Comments don't count. A line that only gained words (a condition, another selector) is listed but does not count, since what it gained may hide it. It prints the first lines gone: a few changed lines may be a later fix, which only a reader can tell. Exit 3.

It does not compare pictures. Only pull requests of this repository (its origin) count. A release check reads `approvals export` (no words, titles or names, and nothing of other projects) with `check --from <file>`; a missing or unreadable export never blocks.

`plannotator inbox approvals --help` lists the verbs. Tests: `packages/server/inbox-approvals.test.ts`.

## A decision for one named person

An agent's `approval` can name who decides (`decider`) and the one thing a yes allows (`action`, required with it). Only that person can answer, once, for the exact bytes they read. Tests: `packages/server/inbox-decisions-named.test.ts`.

- **Who may answer.** config.json `inboxDeciders` gives each Tailscale login a short name. The name on a verdict (`by`) comes from the login that `tailscale serve` puts on the request (`checkTailnetIdentity`, passed on by `inbox-tailscale.ts`), never from the body or from a header on the Inbox's own port. A request without a login (this computer's window, a paired phone, a linked computer, the Cloudflare door) gets 403 `decision_not_yours`, as does another person's.
- **What is recorded.** On the person's reply, `attachment_verdict`: `verdict`, `sha256`, `by`, `action`. The reply's id is the receipt id and its `created_at` the server's time. Other bytes get 409 `attachment_version_changed`. A second answer is refused; the same press sent twice answers what it wrote.
- **Taking it back.** `verdict: "revoked"`, for the decider's own standing GO only. The thread's Take back never removes a named decision (`inboxTakeBackRefusal`): it would let anyone who is let in undo it, or make a withdrawn GO stand again.
- **What the agent gets.** The reply ends with the receipt line (`inboxDecisionReceiptLine`), and `read_thread` says where the decision stands now, including a file that changed since. The agent must read it right before acting: the Inbox cannot stop an agent that does not.
- **What the channel gets.** With `PLANNOTATOR_INBOX_DECISION_WEBHOOK`, one line per decision. The decision is stored first. The line waits in `<dataDir>/inbox/decision-receipts/` until the webhook takes it, through retries and restarts, and a failed line changes no decision. A crash right after a send can repeat it, with the same receipt id.
- **Limits.** A program running as the person on the person's own computer has their login and can answer as them. A file sent again without `decider` is an ordinary request anyone let in can answer, and its verdict is no named decision.
