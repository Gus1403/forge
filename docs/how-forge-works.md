# How Forge works

Forge watches Claude Code and Codex sessions, combines their activity with board state, and serves a local board and conversation view. Sessions are grouped into boards. Questions, notes, pages, and automation runs remain attached to their cards. The CLI and web app use the same server state.

## Devices

Settings → Devices lists paired native apps, their last seen time, and whether push is active. Add device creates a five-minute, single-use QR code and a copyable `forge://pair` link. The app claims the code on the device host, receives a secure cookie, and loads Forge there. Revoking a device closes its live streams and blocks later requests. When a native bridge is present, the web page sends it the current question count and open thread.


The primary server reads a JSON config, listens on loopback, and stores state under `~/.local/state/forja`. Configure authentication before exposing it through an access proxy. Optional add-ons can supply organization-specific boards, message labels, question transport, and external pages; see [the add-on contract](ref-addons.md).

A board defines its columns by `groups`: `you`, `working`, and `rest` are required; `todo` and `archived` are optional. A `default` board receives unmatched sessions. A board with `routines` holds automation sessions. A board with `customers` may receive sessions from a configured membership hook.



The owner inbox orders questions using due date, amount, impact, and who waits. Urgent decisions come first, then important decisions, then notices and later decisions. Within a level, Forge uses the nearest due date, largest amount, longest wait, and question age. A date without a time runs through the end of that day in the configured owner time zone. The one by one view follows one question order across cards, so a less urgent question on a card waits for more urgent questions on other cards. The interface shows the server order with level and reason. Adjacent questions from one card fold into a group. Dragging, keyboard shortcuts, or a phone action pins an item above automatic order until the owner resets it or answers it. Questions are rechecked with their sessions after five days or a missed due date. Closed questions remain visible for 14 days and may be reopened while the source thread exists.


An asking session can add two to four numbered options, optionally recommend one, and allow several selections for independent choices. The owner answers directly on the question card with options, free text, or both. Forge sends the card answer to the owning session at once as one answer line; an answer not yet delivered survives a server restart. Sent conversation messages keep image and file attachments visible through private, card-scoped links; removed files show as unavailable. A message to a terminal Claude Code thread is entered the way typing is: each line as short pastes with Ctrl+J between lines, so Claude Code keeps it as the owner's own message instead of folding it into a pasted-text block; upload paths still arrive as their own pastes and become attachments. Codex threads and shells receive one paste.

## Messages between threads

Send from either agent and check the receipt from the same thread.

```sh
forge thread send review "Check the sample" --key review-001 --json
forge thread status review --key review-001 --json
```

Forge generates a key if omitted. For a retry after a lost response, choose the key **before** the first send. Reuse it with the same sender, destination and text. A new request needs a new key even when its text is identical. The [composer receipt rules](ref-api.md) apply, including the 24-hour window. A key contains 8–100 letters, digits or characters from `._:-`. A changed message on an accepted key fails with `key reused`. The destination stores the receipt, including for sends across Forge hosts.

| Sender state | Evidence |
| --- | --- |
| `received` | Forge accepted the request. It can still be waiting for a wake, an account move or a turn in the queue. |
| `working` | The worker or native history records the input. A permission prompt can still be pending. |
| `done` | The corresponding turn completed. This says nothing about whether an assigned project is finished. Use `forge card done` for that. |
| `failed` | Read `reason`. The CLI exits with code 1. A failure after submission can still have side effects. |

A status check never types into the session. A refusal before submission frees the key for retry. For uncertain delivery, a held message, or an expired key, inspect the conversation before starting a new send. Forge can only report progress while it has matching journal or transcript evidence. A terminal without a matching completion marker may stay at `received` or `working`.

Sending wakes a sleeping thread automatically. Older commands with `--wake` still work. If a remote send loses its response, the CLI prints the key and a status command. Check that key before retrying.

Protocol workers keep a FIFO queue. A Claude task notification alone leaves the worker available. Once Forge sees a parent assistant frame or message start, it queues new input until that turn ends. If an interrupted background turn produces no result, Forge releases the queue after ten seconds. For workers started before an upgrade, Forge can match an untagged result to the preceding tagged user message within the same worker.

If the message itself hits a limit, its receipt stays at `received` for up to three minutes while Forge looks for another account. When the same conversation moves, the receipt follows the continuation through `working` and its final outcome. If an owner message or answer triggers the move, Forge submits it first and queues the continuation with the original receipt. If the replacement starts but the readiness check fails, Forge still sends the continuation and reports the owner message failure. A worker restart without a matching completion ends an interrupted turn with `failed`. Inspect the conversation before sending more work.

If the picker keeps returning the same account, Forge refuses new thread messages while the worker is idle for up to three minutes after the failure. Once the worker starts a turn, new messages can queue immediately. Retry with the same key. After that pause one message can test the account. Owner messages and answers bypass the pause. Forge saves completion notices refused before dispatch and retries them on later board passes for up to 24 hours from the first attempt. It drops an expired notice and logs the drop once. It never automatically retries an uncertain delivery.

Terminals use their own queues. A visible limit gives the external account mover 1.5 seconds to start. Forge checks that a replacement is running the original conversation. The usual composer and draft checks apply even when a previous limit remains visible. While a placeholder owns the pane, Forge keeps waiting within the usual ten-minute limit. If the pane disappears, dies, or returns to a shell, Forge can wake the conversation. Before pasting a launch command, tmux checks the pane process and foreground shell again, even after a slow account choice. Inside a thread send, one guarded Enter retry can recognize a wrapped or folded draft. Receipt checks follow the original user row even through long tool output.

`forge thread new` already selects protocol for both agents. The web form remembers the live-text choice. Protocol provides a conversation and a read-only log. Choose `--transport terminal` at creation for an interactive terminal alongside the conversation. Changing agents with `forge card harness` starts a new native conversation from a bounded text handoff. The card keeps earlier history as segments. In-memory state and live tools do not transfer. Check interrupted tasks before resuming them.

See the [optional two-thread check](check-thread-delivery.md) for a disposable real-agent test.

## Multiple hosts

A primary server can list remote Forge hosts through `hosts` in private config. The primary remains the browser entry point and forwards remote card actions through a bearer token held on the server. `localHostLabel` names the primary. A remote server uses `hostMode`, listens on a configured Tailscale address, and requires the same token. Cards expose their host in state.

An idle session can move to another host. Forge sleeps the source, copies its working directory and native conversation, then resumes the same native session on the destination. Git worktrees become standalone repositories on the destination so the branch and uncommitted changes survive. A failed transfer leaves the source available. Moving all sessions processes eligible sessions one at a time; archived threads stay where they are. See [the API reference](ref-api.md#multiple-hosts).
