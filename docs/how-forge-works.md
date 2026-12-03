# How Forge works

Forge watches Claude Code and Codex sessions, combines their activity with board state, and serves a local board and conversation view. Sessions are grouped into boards. Questions, notes, pages, and automation runs remain attached to their cards. The CLI and web app use the same server state.

## Devices

Settings → Devices lists paired native apps, their last seen time, and whether push is active. Add device creates a five-minute, single-use QR code and a copyable `forge://pair` link. The app claims the code on the device host, receives a secure cookie, and loads Forge there. Revoking a device closes its live streams and blocks later requests. When a native bridge is present, the web page sends it the current question count and open thread.


The primary server reads a JSON config, listens on loopback, and stores state under `~/.local/state/forja`. Configure authentication before exposing it through an access proxy. Optional add-ons can supply organization-specific boards, message labels, question transport, and external pages; see [the add-on contract](ref-addons.md).

A board defines its columns by `groups`: `you`, `working`, and `rest` are required; `todo` and `archived` are optional. A `default` board receives unmatched sessions. A board with `routines` holds automation sessions. A board with `customers` may receive sessions from a configured membership hook.



The owner inbox orders questions using due date, amount, impact, and who waits. Urgent decisions come first, then important decisions, then notices and later decisions. Within a level, Forge uses the nearest due date, largest amount, longest wait, and question age. A date without a time runs through the end of that day in the configured owner time zone. The one by one view follows one question order across cards, so a less urgent question on a card waits for more urgent questions on other cards. The interface shows the server order with level and reason. Adjacent questions from one card fold into a group. Dragging, keyboard shortcuts, or a phone action pins an item above automatic order until the owner resets it or answers it. Questions are rechecked with their sessions after five days or a missed due date. Closed questions remain visible for 14 days and may be reopened while the source thread exists.


An asking session can add two to four numbered options, optionally recommend one, and allow several selections for independent choices. The owner answers directly on the question card with options, free text, or both. Forge holds the card answer for five seconds so the owner can undo or replace it, then sends one answer line to the owning session. A pending answer survives a server restart. Sent conversation messages keep image and file attachments visible through private, card-scoped links; removed files show as unavailable. A message to a terminal Claude Code thread is entered the way typing is: each line as short pastes with Ctrl+J between lines, so Claude Code keeps it as the owner's own message instead of folding it into a pasted-text block; upload paths still arrive as their own pastes and become attachments. Codex threads and shells receive one paste.

## Multiple hosts

A primary server can list remote Forge hosts through `hosts` in private config. The primary remains the browser entry point and forwards remote card actions through a bearer token held on the server. `localHostLabel` names the primary. A remote server uses `hostMode`, listens on a configured Tailscale address, and requires the same token. Cards expose their host in state.

An idle session can move to another host. Forge sleeps the source, copies its working directory and native conversation, then resumes the same native session on the destination. Git worktrees become standalone repositories on the destination so the branch and uncommitted changes survive. A failed transfer leaves the source available. Moving all sessions processes eligible sessions one at a time; archived threads stay where they are. See [the API reference](ref-api.md#multiple-hosts).
