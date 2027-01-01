# n8n-nodes-latchguard

Run side-effect actions (charges, refunds, emails, webhooks) through [LatchGuard](https://latchguard.appswharf.com) so each action **runs once per key while LatchGuard remembers the key**.

- **Works with the n8n nodes you already use** (Stripe, Gmail, HTTP Request, Slack, Postgres, and any other node) — your action executes directly inside an n8n sub-workflow instead of routing requests through a third-party proxy.
- **Keep third-party API keys in n8n** — you do not hand Stripe, Gmail, or other service credentials to LatchGuard. LatchGuard receives the action name, the key, the details you choose to pass, this node's options, the workflow and execution IDs, and the JSON your sub-workflow returns (turn off **Store Result** to keep that JSON in n8n).
- **You pick the key** (such as an order ID or invoice ID), so two orders with identical payloads and different order IDs are distinct actions.

When a webhook delivers twice, two executions overlap, a later node fails and someone clicks **Retry** on the main workflow, or an AI Agent calls the same tool twice, LatchGuard checks its ledger before running the sub-workflow and returns the saved JSON result instead of running the action again.

## Installation

Requires **n8n 2.49 or later**. Older versions are untested and may not report paused sub-workflows to the node.

- **n8n Cloud:** Available once n8n has verified this node. Open the node picker, search for **LatchGuard**, and select **Install**.
- **Self-hosted n8n:** Go to **Settings → Community Nodes → Install**, enter `n8n-nodes-latchguard`, acknowledge the prompt, and select **Install**.

## Credentials

1. Sign in to [LatchGuard](https://latchguard.appswharf.com) and create a project API key.
2. In n8n, create a new **LatchGuard API** credential and paste your API key into **API Key**.
3. Click **Test** to verify the connection (n8n calls `GET /v1/actions/risky`).

> **Tip:** Create a separate test project in LatchGuard and use its API key while testing workflows in the n8n editor, because manual editor runs record real keys in the ledger.

## Set up in 5 steps

You can import the starter workflows from [`examples/charge-order.json`](./examples/charge-order.json) and [`examples/charge-once.json`](./examples/charge-once.json), or build them from scratch:

```text
Webhook (order) -> LatchGuard: Run Once -> Respond to Webhook
                      | key = {{ $json.body.order_id }}
                      +-- Sub-workflow "Charge order":
                            [When Executed by Another Workflow] -> [Stripe / HTTP Request]
```

1. **Create or import the sub-workflow (`examples/charge-order.json`).**
   Start with **When Executed by Another Workflow** (`Input data mode: Accept all data`), followed by the node that performs the side effect (Stripe, Gmail, HTTP Request, etc.).
   - Whenever the target API supports idempotency keys, send the action name and the key as its `Idempotency-Key`, for example `=charge_order:{{ $json.latchguard.key }}`. The action name keeps the charge and the refund of one order apart.
   - Keep **Retry On Fail** turned **off** on the action node inside the sub-workflow.
   - Keep **On Error** at **Stop Workflow** on the action node. With **Continue**, n8n reports a failed payment as a finished sub-workflow. See [When the action fails](#when-the-action-fails).

2. **Disable execution saving on the sub-workflow (mandatory).**
   Open the sub-workflow's **Workflow settings** and set:
   - **Save failed production executions** → **Do not save**
   - **Save successful production executions** → **Do not save**
   - **Save manual executions** → **Do not save**

   **Why this is mandatory:** Clicking **Retry** on a sub-workflow execution directly in n8n runs the action node again and bypasses LatchGuard. Disabling execution saving removes sub-workflow runs from the Executions list so operators always retry from the main workflow, where failures remain visible. Both `examples/charge-order.json` and `examples/refund-order.json` already have these settings disabled.

3. **Publish the sub-workflow.**
   Activate/publish the sub-workflow so the main workflow can invoke it.

4. **Add LatchGuard to the main workflow (or import `examples/charge-once.json`).**
   - Select **Operation: Run Once** and attach your **LatchGuard API** credential.
   - Set **Action Name** (for example `charge_order`, up to 128 characters). Approval rules match this name, and changing it forgets earlier keys.
   - Set **Key** to the stable business identifier (for example `={{ $json.body.order_id }}`, up to 256 characters). Do not use the execution ID, current timestamp, or a random value.
   - Select your sub-workflow in **Workflow**.
   - Optionally add **Details** (such as `amount` or `customer_email`). Approvers see these values, and the sub-workflow receives them under `$json.latchguard.details`.
   - Keep **Retry On Fail** turned **off** on the LatchGuard node (the node already retries transient network errors internally).

5. **Test replay and retry.**
   Send the same `order_id` twice. The first run executes the sub-workflow and outputs `latchguard.replayed: false`. The second run skips the sub-workflow and returns the saved JSON items with `latchguard.replayed: true`.

### Data passed to and returned from the sub-workflow

- **Sub-workflow input:** Each incoming item receives `latchguard: { key, details }`. Any incoming `latchguard` or `latchguardNotPerformed` properties from upstream data are stripped before calling the sub-workflow.
- **LatchGuard output:** Each JSON item returned by the sub-workflow is emitted with `latchguard: { key, actionId, replayed, recorded }`. If the sub-workflow returns no items, or if a replayed result was not stored (over 64 KB, **Store Result** turned off, or resolved manually as "It happened"), LatchGuard emits one item with `latchguard` (including `resultStored: false` when a replayed result was not stored).

## What happens when...

| Situation | What the LatchGuard node does |
|---|---|
| New key (`PROCEED`) | Runs the sub-workflow and commits its JSON items to LatchGuard. |
| Duplicate key after commit (`REPLAY`) | Skips the sub-workflow and returns the stored JSON items with `replayed: true`. |
| Same key is already running (`ERR_REQUEST_IN_FLIGHT`) | Polls for up to 30 seconds. If the first run finishes in time, replays its result; otherwise fails so you can retry later. |
| Approval required | Polls until approved, rejected, or **Wait for Approval** elapses. On timeout, fails with a message to approve in LatchGuard and click **Retry** on the main workflow. |
| Approval rejected or expired | Fails and keeps the key held until LatchGuard forgets it. To run the action again, use a new **Key**. |
| Same key with different **Details**, or policy / quota / budget / loop limit hit | Fails with the reason and next step without running the sub-workflow. |
| LatchGuard is unreachable or rate-limited | Retries transient errors, then fails without running the sub-workflow. There is no unprotected fail-open mode. |
| Sub-workflow fails, or n8n stops/crashes mid-run | Reports `unknown` (or lets the lease expire to `unknown`) and holds the key under **Needs you** in LatchGuard so retrying does not run the action twice. |
| Sub-workflow outputs one item `{ "latchguardNotPerformed": true }` | Reports `not_performed` and fails; you may retry with the exact same **Key** and **Details** (useful for definitive non-execution such as a card decline). |
| Sub-workflow cannot start (missing or unpublished) | Reports `not_performed` only when n8n confirms the selected sub-workflow did not start, so you can publish it and click **Retry**. |
| Sub-workflow pauses (Wait, Form, or n8n approval) | Reports `unknown`, clears the pause state on the main execution, and fails. Guarded sub-workflows must finish in a single run. |
| Sub-workflow finishes, but reporting to LatchGuard fails | Returns the sub-workflow output with `recorded: false`. The ledger transitions the key to `unknown` when the lease expires. |
| Batch with mixed items | A newly failing item stops the node immediately (unless **On Error: Continue** is enabled). Previously held items do not block later items. Duplicate keys within the same batch reuse the first item's outcome without asking the ledger again. |

### When the action fails

- **Leave On Error at Stop Workflow** and the key is held under **Needs you** until someone answers whether the action happened. This is the safe default, because an error does not prove that nothing happened.
- **Do not set On Error to Continue on the action node.** Some n8n nodes then pass their input on as if the action had worked, even with the error output connected, and LatchGuard records the failed action as done. Handle a declined payment from the service's normal answer instead (for the HTTP Request node, turn on **Never Error** and check the status code, and send every answer that does not prove a decline to a **Stop and Error** node).
- **An item returned with a non-empty `error` field counts as a failure,** and holds the key.
- **Only when it is certain that nothing happened** (a declined card, for example) let that path end with a single item `{ "latchguardNotPerformed": true }`. The same **Key** can then run again.
- **After a definite decline, prefer a new Key** such as a payment attempt ID. Services like Stripe save their answer per `Idempotency-Key` and would return the same decline again.

## Approvals

Enable **Require Approval** under **Options** on the LatchGuard node, or configure approval rules matching **Action Name** in LatchGuard:

- **Wait for Approval (Minutes):** Defaults to `5` (range `0`–`60`). Set `0` to open the approval request and fail immediately if you prefer asynchronous review.
- **Batch approvals:** Items that need approval are set aside while other items run, so every approval request in the batch opens together and shares one wait deadline. Output items keep their original input order.
- **Approving after timeout:** If the wait window expires before anyone responds, approve the request in LatchGuard and click **Retry** on the **main workflow**. An approved request remains claimable for your LatchGuard project's approval window (1 hour default, up to 24 hours, measured from the time it was approved).
- **Context for reviewers:** Add key/value pairs under **Details** (such as `amount`, `currency`, or `customer_email`) so reviewers can inspect what they are approving. They see the Action Name, the Key and the Details, not the rest of the item, so put the amount and the recipient there and have the sub-workflow read them from `$json.latchguard.details`. Then what runs is what was approved.
- **Per item:** **Require Approval** accepts an expression, for example `={{ $json.amount > 0 && $json.amount <= 100 ? false : true }}`. Written this way, an item whose amount is missing or not a number waits for a person too; `$json.amount > 100` would let it run. The expression must give true or false for every item; an item where it gives nothing fails without running.

## Use it as an AI Agent tool

The node sets `usableAsTool: true` so you can attach it directly to an n8n **AI Agent** node. Ready-to-import examples are included in [`examples/refund-order.json`](./examples/refund-order.json) and [`examples/refund-tool.json`](./examples/refund-tool.json).

1. Import and publish `examples/refund-order.json` (with execution saving disabled).
2. Import `examples/refund-tool.json`, attach your **OpenAI API** and **LatchGuard API** credentials, and select the `Refund order` sub-workflow on the **Refund Order Tool** node.
3. On the LatchGuard tool node, open **Settings** and set **On Error** to **Continue**. When an error is thrown by a tool node, n8n passes an empty string back to the model; with **On Error: Continue**, LatchGuard returns a readable error sentence explaining why the action was blocked or failed so the agent can react appropriately.
4. Use a `$fromAI(...)` expression in **Key** (for example `={{ $fromAI('key', 'Order ID to refund', 'string') }}`), and in **Details** only for exact values such as an amount. A text that the model writes is worded differently the next time, and then blocks the same job. Where you can, take the **Key** from data the model cannot change. Because AI tool calls do not include parent workflow fields, your sub-workflow should read `$json.latchguard.key` and `$json.latchguard.details`.

If an agent attempts the exact same action and arguments three times within one execution, LatchGuard's loop breaker stops the run.

## Limits

1. **Retrying a sub-workflow directly bypasses LatchGuard.** Disable **Save failed production executions**, **Save successful production executions**, and **Save manual executions** on every guarded sub-workflow, and send the action name with `{{ $json.latchguard.key }}` as `Idempotency-Key` when the downstream service supports it.
2. **Key retention window.** LatchGuard remembers a key for the duration set in your LatchGuard project settings: **24 hours by default, up to 7 days**. Resending a key after it expires runs the action again, even if the previous attempt ended with an unknown outcome. Raising project retention to **7 days** is recommended.
3. **Keys are scoped to project and Action Name.** Changing **Action Name** or switching to a different project's API key treats all earlier keys as new.
4. **Keep Retry On Fail off inside the sub-workflow (and on LatchGuard).** Turning **Retry On Fail** on for a payment or email node inside the sub-workflow causes n8n to re-run that node without checking LatchGuard.
5. **Duplicate runs still proceed to downstream nodes.** On replay, LatchGuard emits the saved items with `latchguard.replayed: true`. Put every action that must run once (such as a receipt email) inside the sub-workflow, or branch on `{{ $json.latchguard.replayed === false }}`. Only JSON outputs up to 64 KB are stored for replay (files are not passed on, neither on the first run nor on a replay).
6. **Editor test runs use real keys.** Running a workflow manually in the n8n editor records keys in LatchGuard. Use a separate test project API key during development.
7. **Plan quota.** Each new execution counts as one action toward your LatchGuard plan quota; replaying a cached result for a duplicate key does not count.

## Development

Requires **Node.js 24** (see `.node-version`) and **Docker** (for the real n8n E2E suite). All commands below work on macOS, Windows (PowerShell), and Linux:

```bash
npm ci
npm run lint
npm run build
npm test
npm run e2e
```

Run a single E2E scenario:

```bash
node e2e/run.mjs --only examples
```

## License

MIT © Cieltan
