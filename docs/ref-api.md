# Forge API reference

Forge serves JSON from a loopback HTTP listener, server sent events for state and conversation updates, a terminal WebSocket, and a local Unix socket for the CLI. A configured host-mode server may listen on its Tailscale address with bearer-token access. The server validates identity, origin, content type, session ownership and state before mutations. Outside host mode, `auth.mode: none` is allowed only with `FORJA_ALLOW_NO_AUTH=1`.

## Native devices

The primary server may configure `devices:{host:"app.forge.example.test"}` together with a distinct HTTPS Access origin in `auth.publicOrigin` or `publicUrl`. When Cloudflare Access fronts the primary under more than one hostname, list the others in `auth.accessHosts` (names only, never the device host); an Access hostname that is not listed receives 401 while devices are configured. The tunnel routes the device host to the same loopback listener without Cloudflare Access. The server selects the authentication realm from the single incoming `Host` authority (case, trailing dot and port are normalized); absent, duplicate and unknown hosts receive 401, and forwarded-host headers do not select a realm. On the device host every page, API route, SSE stream, upload and `/ws/term` upgrade requires a valid `forge_device` cookie. Missing, malformed and revoked cookies receive 401. The only exception is `POST /api/devices/claim`. Access-host authentication and origin checks remain in force. Unsafe device-host requests require JSON (or the existing upload content type) and a same-host `Origin` when one is sent.


- `POST /api/devices/pair` on the Access host, owner only: `{code,expiresAt,url}`. The code is 128 random bits encoded as 26 base32 characters, valid for five minutes and consumed once. `url` is `forge://pair?host=<device host>&code=<code>`.
- `POST /api/devices/claim` on the device host: `{code,name,platform:"ios"|"macos",apnsToken?,apnsEnv?:"sandbox"|"production"}`. At most ten attempts per minute per socket peer; with the loopback Cloudflare tunnel this is a shared budget because the listener cannot authenticate client-IP headers. On success: `{deviceId}` and `Set-Cookie: forge_device=<256-bit random token>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=34560000` (400 days). The store saves only SHA-256 hashes of codes and device tokens.
- `GET /api/devices` on the Access host: `{devices:[{id,name,platform,createdAt,lastSeenAt,apnsEnv?,push:boolean}]}`. It never includes the cookie or APNs token. `DELETE /api/devices/:id` on the Access host revokes any device; on the device host it revokes only the caller's own device. It returns 204 and closes that device's open SSE and terminal WebSockets immediately.
- `PUT /api/devices/me/apns` on the device host: `{apnsToken,apnsEnv}` with a 64-character hexadecimal APNs token; returns 204.

Optional `apns:{keyFile,keyId,teamId,bundleId}` enables native push independently of Web Push. The P-256 `.p8` key file must have mode 0600. Forge sends ES256 JWT bearer tokens over HTTP/2 to Apple's sandbox or production endpoint according to each device's `apnsEnv`, using the same question and delivery events and text as Web Push. The APNs payload includes `aps.alert`, `aps.thread-id` set to the card id, and `url:"#/card/<id>"`. A 410 or `BadDeviceToken` response clears the saved APNs token. Sent, failed and cleared counters are logged. `apns.endpoints` can target loopback HTTP/2 fakes only with `FORJA_APNS_ALLOW_LOCAL=1` for tests; production endpoints are fixed to Apple.



## State and discovery

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/me` | Current authenticated identity. |
| `GET` | `/api/state` | Board, card, inbox and activity snapshot. |
| `GET` | `/api/next?after=...` | Changes after a snapshot cursor. |
| `GET` | `/api/events` | Server sent state events; `conversation=<card-id>` also watches a conversation. |
| `GET` | `/api/options` | Agent and model choices. |
| `GET` | `/api/accounts` | Account status. |
| `GET` | `/api/health`, `/api/audit` | Health and placement diagnostics. |

A state snapshot contains `boards`, `cards`, `inbox`, `others`, `tool`, `features`, `stuck`, `sleepy`, `now`, and optional lists and activity counts. `boards` entries have `id`, `name`, `columns`, `groups`, `namePrefix`, and optional `customers` and `routines`. `namePrefix` is what new session names started on that board begin with: the board config's `namePrefix` (lowercase words joined by dashes, ending in a dash, or empty), else the board's first literal `^word-` match pattern, else none. `forge thread new` and starting a note use the default board's prefix. A protocol thread's `/ws/term` sends the readable log; like a tmux terminal it sends a `size` frame first (the requested `fit` size, else 80×24) and answers each `resize` frame with the size it now has. The `addon` display object is defined in [ref-addons.md](ref-addons.md). It never includes executable paths or credentials.

## Cards and sessions

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/cards` | Create a note card. |
| `POST` | `/api/sessions` | Create a session. |
| `PATCH`, `DELETE` | `/api/cards/:id` | Update a card or delete a thread for 30 days. |
| `GET` | `/api/deleted` | List recoverable threads, newest deletion first. |
| `POST` | `/api/cards/:id/restore`, `/unread` | Restore without waking, or mark unread. |
| `GET` | `/api/cards/:id/conversation` | A page of normalized conversation events. A live protocol (Texto en vivo) Claude or Codex thread whose agent has not reported its native session yet answers its newest page with `200 {events:[],before:null,after:null,live:null,pending:true}`; ask again. `409` means the thread has no conversation view. |
| `GET` | `/api/cards/:id/attachments/:eventId/:index` | Read a sent image or file (`?thumb=1` currently serves the same image). Owner or paired device only. |
| `GET` | `/api/cards/:id/history`, `/screen`, `/file`, `/give-options` | Card history, terminal screen, linked file, or handoff choices. |
| `GET` | `/api/cards/:id/sends/:key` | Check one composer send as the owner. |
| `POST` | `/api/cards/:id/send`, `/key`, `/message`, `/wake`, `/sleep` | Interact with a session. |
| `POST` | `/api/cards/:id/move`, `/order`, `/place`, `/close`, `/reopen`, `/seen` | Board placement and lifecycle. |
| `GET`, `POST` | `/api/cards/:id/switch/preflight`, `/api/cards/:id/harness` | Check and apply an agent switch. |
| `GET`, `POST` | `/api/cards/:id/conversation/status`, `/tasks`, `/control` | Read or control a conversation. Task detail and stop routes live under `/tasks/:task-id`. |

### Messages left after a harness switch or restart

A card with undelivered messages has a `heldCount`. The conversation status lists them in `held`, oldest first, separately from the live `queued` messages. Each item has `id`, `text`, `at` and `state` (`not_sent` or `uncertain`). Optional `from` names the sending session and `files` lists attachment names. Empty lists omit both `held` and `heldCount`.

Send `{"id":"…","action":"send"}` or `{"id":"…","action":"discard"}` to `POST /api/cards/:id/held`. Success returns `200 {"ok":true}`. An uncertain message already in the original session's record is removed without another send. Otherwise a send returns `409 may have arrived` unless the owner includes `"again":true`, which risks a duplicate. Discard during a send returns `409 sending`. A missing item returns `404 not held`. Ordinary sends and refreshes never retry these messages.

### Retrying a send

Use `GET /api/cards/:id/sends/:key` to check a saved send. The owner gets HTTP 200 with `state` and an ISO timestamp `keysSince`. A missing thread returns 404 with `{"error":"card not found"}`. Checking never dispatches input or reserves a key. The server can record a receipt when the original session proves delivery.

| State | Meaning |
| --- | --- |
| `delivered` | The key has a receipt or matching evidence in the original session. With `held: true`, the thread holds this message for the owner to send or discard. |
| `sending` | A request for this key is running. |
| `uncertain` | Delivery began and the outcome is unconfirmed. A later check can find new evidence. |
| `refused` | The last try was refused before submission. |
| `unknown` | The server has no current entry for this key. |

Keep the pending message until `delivered` or explicit discard. Only `refused`, or `unknown` with `keysSince` earlier than the first submission, establishes that it was not sent. Coverage survives a restart with an intact state file and extends back at most 24 hours. An uncertain reservation expires 24 hours after dispatch. Expiry alone cannot prove non-delivery. It starts over when the server cannot verify the saved key set or the file’s modification time. Treat missing responses, older servers and gaps in coverage as possible delivery. Displayed text and filenames cannot identify the send.

For each new composer submission, generate `crypto.randomUUID()` once and send it as the JSON field `idempotencyKey` in `POST /api/cards/:id/send` alongside the usual text, session, composer guard and upload fields. Save the key with the pending message before sending. On reconnect or reload, check the key first. On **Try again**, resend the same body to the same card with the same key. An edit or intentional new send gets a new key, even for identical text.

The optional key accepts 8–100 characters matching `^[A-Za-z0-9._:-]{8,100}$`. Concurrent requests share one delivery. For 24 hours after acceptance, including across server restarts, a repeat returns the original HTTP 200 result (including the protocol queue decision) before checking session identity or consumed uploads. The key binds the exact text, the file list and each upload's name, size and content hash, not its upload id: the same files uploaded again are the same message, different content is `key reused`. The first upload ids keep working for a retry after they were consumed or forgotten. A refusal before submission leaves the key free. On `409 {"error":"stale upload"}` nothing was submitted by that request: upload again and retry the same message with its key and replacement upload ids. Without a key each request is independent.

| HTTP response | Composer action |
| --- | --- |
| 200 `{"ok":true}` or `{"queued":false}` or `{"queued":true}` | Clear the pending submission. The last response means the worker queued it. |
| 409 `{"error":"delivery uncertain"}` | Keep the original key, body and attachments. A retry checks the original conversation or worker journal. Only the exact text still in that same box or a worker confirming refusal allows submission again. An unknown outcome keeps returning 409. Never mint a new key automatically. |
| 409 `{"error":"key reused"}` | Another payload owns this key, or an older receipt lacks a payload fingerprint. Keep edits separate and use a fresh key for a new submission. |
| 409 with `error` equal to `stale session`, `stale screen`, `screen blocked`, `text not confirmed` or `draft in composer` | Refresh the session and composer before retrying. A draft error may include `draft`. |
| 404 `{"error":"session not running"}` or `{"error":"card not found"}` | Refresh the card and check its session. |
| 400 `{"error":"request failed"}` | Check the key and input. |
| Disconnect or unexpected error | Retain the same request for recovery. |

Forge persists a pending attempt before sending to a worker, pressing Enter in a guarded composer or pasting into an unguarded terminal. Pending attempts survive restarts and stay reserved until resolved. A worker can rule out delivery only if it can reject any delayed copy of that request. A replaced worker can still supply journal evidence of acceptance.

### Thread lifecycle

`DELETE /api/cards/:id` returns 204, including on repeat. Send the current `sessionId` for protocol threads and both `sessionId` and `sessionCreated` for identified terminal sessions. An unidentified thread with no pane needs neither. A stale identity or active work returns 409. Only `force: true` permits stopping active work. The same guards protect archive. Customer and routine cards remain protected. Deleting a note still removes it immediately.

Deletion stops the thread and closes its open questions. Other threads it started keep running. Forge sets `deletedAt` and hides the thread from the board, inbox, search and background work. Its folder, name, pin, order, notes, links and approved work remain reserved. A new session with a reserved name gets the next free suffix.

`GET /api/deleted` returns `{items:[{id,name,board,agent,deletedAt,purgeAt,wasArchived,conversationKept}]}`. Timestamps are ISO 8601 UTC. `POST /api/cards/:id/restore` returns the card with 200, including on repeat. It stays archived if previously archived and otherwise rests asleep. Restore starts no agent and leaves questions closed. Unknown and expired ids return 404. At 30 days recovery expires. The board pass removes the record and Forge's protocol folder. Claude transcripts and Codex rollouts are retained.

An outside tmux session using a reserved name appears in `others`. Restore preserves the thread and returns a `sessionConflict` message while the name is occupied. Forge leaves the other session running and separate. Rename it in tmux to free the name. The next board refresh clears the warning and restores the usual wake controls.

Every card has a boolean `conversationKept`. A confirmed missing native conversation sets it and `canWake` to false. An unknown result, including an unchecked host, defaults to true. Reopen, wake and message-triggered wakes check before starting and return 409 with `{"error":"conversation gone"}` if missing. Customer boards leave recovery to their configured hooks and keep `conversationKept` true. An automation run can start fresh as described below.

`POST /api/cards/:id/unread` returns the updated card with 200. It sets `dot: true` and `markedUnread: true` until `/seen` without creating an inbox item, notifying devices or changing whose turn it is. A new turn result clears `markedUnread`, keeps the dot and follows normal notification rules. Pin, rename, unread, archive, delete, restore, place and order publish immediately without waiting for a full board pass.

Use `forge thread delete <ref> --yes`, `forge thread list --deleted [--json]` and `forge thread restore <ref>`. Ordinary lists and search omit deleted threads.

`GET /api/cards/:id/file?path=<absolute path>` opens a local file the card references: one of its links, its result, its delivery or a result in its history. A file is opened wherever it lives (`fileRoots` only limits which paths the transcript scan turns into links). When a file is linked or delivered (`card link`, `card done --result`, `routine done`, `automation done --result`), and on a pass once a minute for older links, Forge keeps a copy under `<state dir>/files/`; the live file is served while it exists and the copy once it is gone, so a result keeps opening from any device. Pages, PDF and images keep their type; any other UTF-8 text is served as plain text; files over 20 MB, folders and binary files are not shown. A secret-shaped file (`.env`, private keys, credentials files, or text containing a private key or an API token) is refused when it is linked, with `file refused: <path> looks like a secret …`, and is never served. A card in the state carries `fileProblems: {<path>: "gone"|"folder"|"too large"|"not viewable"|"secret"}` for the files that cannot be opened; the board shows the reason in place of the link. A request that cannot be served answers a browser (`Accept: text/html`) with a short page that says why, and an API caller with `{"error": "<reason>"}` (`"not found"` for a path the card does not reference). Copies nothing references any more are deleted.

Uploads use `POST /api/cards/:id/uploads` to announce a file, `PUT /api/cards/:id/uploads/:upload-id?offset=...` for chunks, and `POST /api/cards/:id/uploads/:upload-id/finish` to complete it. `DELETE` cancels an upload. The server checks its card and session identity at each step.

## Questions, pages and automations

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/questions/:id/answer`, `/undo`, `/dismiss`, `/reopen` | Answer immediately, undo an uncertain answer, dismiss or reopen a question. |
| `POST` | `/api/questions/:id/options` | Set, replace, or clear an open question's options. |
| `GET` | `/api/questions/closed` | Recently closed questions. |
| `POST` | `/api/inbox/dismiss`, `/api/inbox/:id/answer` | Handle an imported outside item. |
| `GET` | `/pages/:id`, `/api/pages/:id` | Serve a stored page. |
| `POST` | `/api/pages/:id/draft`, `/answers` | Save a draft or final answer. |
| `GET` | `/api/pages/:id/saved-answers` | Read saved page answers. |
| `GET`, `POST` | `/api/automations` | List or create automations. |
| `GET`, `PATCH`, `DELETE` | `/api/automations/:id` | Read, edit or remove one. |
| `POST` | `/api/automations/:id/run`, `/pause`, `/resume` | Operate one automation. |
| `GET` | `/api/automations/:id/runs` | Run history. |

`automations.scheduler` decides who starts scheduled runs: `on` starts them; `log` (the default) only moves `nextRunAt` and writes a `would-start` row to `automations.jsonl`, creating no run; `off` does nothing. `automations.external` lists automation ids that another timer starts through the CLI: with `on` they are only logged, so they do not start twice.

A Claude thread resumed under another account asks whether to copy it to the signed-in account, with "Exit" selected. Every wake answers it (copy the thread and continue), including a `/wake` that does not wait for the session to be ready. A message to a running thread left on that choice answers it first. A customer's session is left to its own wake hook.

A run types its prompt into the automation's session. A Claude session that was resumed in its pane under another account home stops on Claude's folder-trust or account choice; the run answers them as a wake does (trust the folder, copy the thread to the signed-in account and continue) and then sends. A session whose account lost its sign-in, before or during a run, is closed when `hooks.pickAccount` selects another account and it has no work of its own running; the same conversation wakes there and gets the run's prompt again. Any other screen, a draft in the box or a working session makes a scheduled or agent run wait and retry every ten minutes until `maxRunMinutes` after its slot; it then fails with what the last attempt met: `No inició: la sesión quedó en una pantalla que no es el chat`, `… había texto sin enviar en la caja` or `… la sesión siguió ocupada`.

### Preparation and recovery

Only the local config file can set `automations.prepare` and `automations.escalateTo`. For example, an installation with a daily report and an operations card can use this configuration.

```json
{
  "automations": {
    "scheduler": "on",
    "prepare": {
      "daily-report": { "command": "/opt/forge/prepare-report", "timeoutMs": 90000 }
    },
    "escalateTo": "operations"
  }
}
```

Use a trusted executable at an absolute path and an integer timeout of 1–2147483647 ms. Forge launches it asynchronously without a shell or arguments before each new run, including page runs and recovery attempts. It appends the last nonempty stdout line to the supplied context, keeping the final 1000 characters of the combined line. Keep secrets out of stdout. A launch error, nonzero exit or timeout adds a short failure message to the prompt and the agent still starts. A blocked delivery reuses the same preparation. Make scripts safe to repeat and remove any call that launches the automation itself.

To move an id from an external timer, stop the timer and let the last invocation finish. Set up preparation, confirm the Forge schedule and time zone, remove the id from `external` and load the config with the scheduler on. Pausing cancels pending starts, preparation and scheduled retries. Both `forge routine run <id>` and `forge automation run <id>` exit 4 when paused. The page can still request a manual run without resuming the schedule. A pause cannot undo work already delivered to an agent or performed by a script.

A failed result, expired start window, failed start or timeout with the session gone schedules one new attempt 30 minutes after failure, strictly before the next regular slot if there is one. The failed run carries `retryAt` until claimed or cancelled. The new run carries `retryOf` with its predecessor's run number. These survive a server restart. A newer run supersedes a pending retry. The regular schedule wins ties and overdue collisions. If the retry fails, Forge adds one line to the configured card and keeps the automation enabled. When no retry fits, two consecutive failures also produce one line. Success or resuming after a pause resets the streak. Without an escalation card, three consecutive failed runs pause the automation. An automatic retry belongs to the original run for this count.

After the time limit, Forge checks the original agent process for an active turn or its own background work. An idle agent, shell or dead pane times out immediately. Real work keeps the run open with `overdueAt` and `releaseAt` until the next scheduled slot or one more full time limit, whichever comes first. The escalation card gets one notice if configured. At this bound Forge records a timeout and leaves the process alone. A slot coinciding with that bound skips while the agent is working. There is no recovery retry of live work. Pause remains available. Manual start and session reassignment recheck expired runs and report the latest release time if still busy.

Use `forge automation done <id> --run N` with the number in the prompt. The routine alias accepts the same flag. After a timeout the number is required to distinguish late replies. When a newer run exists, a late result updates just the original row. Run history holds up to 100 rows.

For a separate persistent session, use `forge automation edit daily-report --session report-worker --thread same` while idle. Use an unused name. Deleted threads reserve their names. The old session stays intact. Once assigned, the session keeps its name even when a deleted display name matches. If a sleeping Claude or Codex conversation file is gone, the next run starts fresh in a new session, a dead pane or the remaining shell.

Both `forge automation done` and `forge routine done` accept `--status needs` only with an open question on that card or a question asked there during this run. Use `forge ask "Which result should I use?"` first, or finish with `--status ok`. Rejection leaves the run open. Once no answer is outstanding, the card drops the request and list/detail show the completed run as `ok`. Run history retains the reported status.

If a live-text worker dies while idle, working or waiting for input, Forge offers to resume the conversation once the control socket has no listener and the saved PID is gone or belongs to another process. A timeout or an unreadable command line alone cannot establish that. The old permission or question expires. On resume the worker checks the native transcript and records the interrupted turn as `completed` or `abandoned`. It never resends the original message. A live worker whose agent has exited is stopped before its replacement starts. A detached agent left behind must match the previous worker’s process group and command. An unverifiable agent blocks the start with `409 cannot verify previous agent`.

After a worker or agent exits, each later matching user entry accounts for one queued message in order. The remaining messages return to `held` with their attachment paths. If dispatch began before the worker could journal the user entry, Forge checks the native record and marks any unconfirmed line `uncertain`. Only the owner can send it again.

With systemd each start gets a separate user unit named `forja-protocol-<thread>-<8 hex digits>.service`. Older workers can still run as `forja-protocol-<thread>.service`. Status and stop use the thread's socket. For manual inspection use the exact unit in `/proc/<worker-pid>/cgroup`. If systemd-run is disabled or fails, Forge logs the reason and starts the worker in a detached session. This keeps it outside the server's process group, which launchd normally cleans up on exit. Detaching cannot protect it from a whole-cgroup stop or container shutdown.

A Claude protocol session whose last answer is Claude's own sign-in error (`Failed to authenticate…`, `OAuth token has expired…`, `Please run /login`) is treated as asleep: the next message, `/wake` or `forge thread wake` stops its worker and resumes the same conversation under the account `hooks.pickAccount` selects.

A protocol session whose last turn failed at a usage limit moves automatically when `hooks.pickAccount` returns another home. The board checks at most once a minute. It resumes the same conversation there and sends one `[subswitch] The account was moved…` line with the failed turn's delivery ID. The sender can follow the continuation with the original key. Codex keeps conversations per home, so Forge copies the rollout first. A conflicting history leaves the session on the original account. A completed turn clears `limit`. The [thread delivery rules](how-forge-works.md#messages-between-threads) describe the same-account retry and owner paths.

The server stores question, page and notification identifiers unchanged when an installation gains or removes an add-on. An external page provider is optional; stored pages remain readable without it. See [ref-addons.md](ref-addons.md) for provider fields.

`Question.via` is `board` for local questions or the configured external channel for imported questions. Existing stored channel strings remain valid. A generic installation uses `external` for imported questions.

Each saved answer in `answers` also has `via`, the way it arrived: `board`, `page`, `session` (a session wrote it to a question on its own card), `relay` (with `relayedBy`), or the configured external channel. Answers saved by older versions have no `via`.

A question may include `options` (two to four `{id,label,consequence?,recommended?}` entries), `multi`, and `optionsBy`. IDs are assigned `o1` through `o4` in order. `POST /api/questions/:id/options` accepts `{options:[{label,consequence?}],recommended?:1..4,multi?:boolean}`; `{options:null}` clears them. The owner can set `optionsBy:"backfill"` when backfilling an existing question. The owning session can set options through socket `ask-options` with `questionId` and the same option fields; like `ask-facts`, a socket caller outside tmux (a host-side backfill) may set them too and is recorded as `optionsBy:"backfill"`, while another session is refused. Labels are at most 80 characters, consequences at most 140, and duplicate labels are refused.

`POST /api/questions/:id/answer` accepts `{optionIds?:string[],text?:string}` with at least one choice or nonempty text. Multiple option IDs require `multi:true`. A card answer returns `pendingAnswer` with `deliverAt` equal to `at`. Delivery starts immediately. Acceptance means the answer was saved for delivery. Once delivery starts, Undo returns 409. If delivery is uncertain, the owner can use `POST /api/questions/:id/undo` to clear the pending answer or submit an answer again. Undo cannot recall text that already reached the agent.

### Message questions

A question about sending a message to someone carries `message: {to, channel, sendAt?, bubbles, theirs?, ours?, attachments?}`: who gets it, the channel (`whatsapp`, `email`, …), when it would go out (free text), the exact text as one to six bubbles (kept byte for byte, never trimmed), the last message from them and our last one (`{text, at?}`, `at` as `YYYY-MM-DD` or an ISO date-time; a date alone is that calendar day), and the names of the files that go with it. Its answers are fixed: `o1` Enviar and `o2` No enviar, with `recommended` 1 (default) or 2; it takes no other options, and `POST /api/questions/:id/options` refuses it. `forge ask "<question>" --to <who> --channel <channel> --message "<exact text>"` (repeat `--message` per bubble, or `--message-file <path>`) with `--send-at`, `--theirs`/`--theirs-at`, `--ours`/`--ours-at` and repeated `--attach`; `--to` or `--channel` without the text is refused. `POST /api/questions/:id/answer` also accepts `message: string[]` together with `optionIds:["o1"]`: the owner's own version of the text, delivered exactly as given; the same text as proposed is no version. The session receives `Enviar.` with the text between `<<<` and `>>>`, `Enviar mi versión.` with his text, `No enviar.`, or his words followed by the text they are about. The board shows the chat (their last message, ours, the proposal he can edit and its files), `Por qué` (the recommendation), and Enviar / No enviar.

`Question.waits` says who waits: on a customer board the customer waits only while the customer-status hook reports their last message as unanswered (`lastFrom:"customer"`, since `waitingSince` or `lastAt`); otherwise the asking session waits on the owner, since it asked. Priority's `customer_waiting_*` reasons follow the same fact. A customer without an answer is their session's to answer: without an open question the card rests, with no dot, and is never an inbox item.

User conversation events may include `attachments` in message order. Each item has `kind`, `name`, `available`, and, while available, `url` and an image `thumbUrl`. The attachment route checks the card and event, validates uploaded file realpaths against Forge's uploads directory, and returns private inline content with `nosniff`. A missing or disallowed file is reported as unavailable and its route returns 404.

## Agent socket

New sessions from `forge thread new` and `forge note start` prefer Claude: `claude-sonnet-5-6` in customer folders and `claude-opus-5-6` elsewhere, when configured. With `--agent codex`, a session in the default work folder prefers `gpt-6.3-astra`. Explicit thread options take precedence. Giving a note to an existing session keeps its agent and model.

Use `forge note add --keep` for information. It saves an unassigned note and leaves every card's `pending` list alone. Plain `forge note add` starts work by default. An explicit `forge note start <id>` promotes a saved note to approved work. Use `--to <session>` to assign it to an existing session. Assigning the same note ID again transfers only that obligation and its brief. `forge card done --reason "<summary>"` clears the card's earlier assignments. A merge alone leaves them pending.

The Unix socket accepts one JSON command per line and returns one JSON response. A request has `cmd`, `args`, and optional `session` and `pane`. The CLI uses commands including `board`, `ask`, `answer`, `questions`, `forge-thread`, `forge-folder`, `automation`, `note`, `done`, and page operations. `forge ask` accepts repeated `--option 'label::consequence'` (two to four), `--recommended N` and `--multi`, or the message fields of [Message questions](#message-questions); socket `ask` accepts `options`, `recommended`, `multi` and `message`. Session-bound requests infer their card from tmux and reject an explicit different card. Both CLI and server validate input; the server decides ownership and persists changes.

## Protocol agent command

For protocol sessions, each configured agent may set `protocolCommand` to an absolute executable path without spaces. The worker runs it instead of the agent process name. New sessions, agent switches, and host moves use the same choice; `process` remains the name used for process inventory.

## Multiple hosts


The primary remains the only browser and app entry point. Its private config may define `localHostLabel` and `hosts: [{id,label,url,tokenFile,homeMap:{local,remote}}]`. `id` is stable and unique; `url` is an HTTP URL on the host's Tailscale address, with no Cloudflare proxy. `homeMap` names the corresponding absolute home roots on the primary and host. The token file holds 32 random bytes as 64 hex characters and must be mode 0600. A host runs this same server with `hostMode:{id,tokenFile}`, `auth:{mode:'none'}`, and `listen.host` set to its Tailscale IPv4 address. A host-mode server accepts only `Authorization: Bearer <token>`; missing or wrong tokens receive 401. Host-mode servers do not list peer hosts. No public listener or UI authentication is used on them.

A host started by launchd may have no UTF-8 locale. Forge supplies one to its tmux client when needed: tmux changes literal tab separators in pane listings to underscores under the C locale, which otherwise hides live panes from the board. Session startup reads its newly created pane directly while the full process inventory catches up. On a loaded Mac, a full process listing may take tens of seconds; the board allows up to 60 seconds before using a recent snapshot.

`GET /api/hosts` returns `{hosts:[{id,label,online}],default}`. The primary is `local`. Every card in `GET /api/state` and `state` SSE frames has `host`; older stored cards default to `local`. The primary maintains one `/api/events` subscription per configured host and reconnects after interruption. It merges host cards into the public board and proxies remote card HTTP routes, card conversation SSE, and `/ws/term` with its bearer token. The browser never receives that token. A host's last observed cards remain visible during a disconnect; actions then report the upstream error.

`POST /api/sessions` accepts optional `host`; omission selects the owner's last successfully used host, persisted in the primary store. `forge thread new ... --host <id>` uses the same selection. `forge thread show` reports `host`. `POST /api/cards/:id/move {host}` and `forge thread move <ref> <host>` move an idle session. The source is put to sleep, its working directory and native transcript are copied with rsync through Tailscale SSH (excluding `node_modules`, `dist`, `build`, `.next`, and `coverage`), and the target is resumed with the same native ID. A linked Git worktree is copied as a standalone repository using its common object store and the worktree's own HEAD and index, so its branch and uncommitted changes remain usable at the target. An existing target path with different content gives 409. The new card receives an ID of the form `<old-id>-on-<host>`; the source card is closed with `movedTo:{host,id}` and a link. On failure before commit, Forge wakes the source if it had been awake. `POST /api/hosts/:id/move-all {to}` attempts each idle, unmoved session serially and returns `{results:[{id,ok,result?|error?,skipped?}]}`; working sessions get their own failed result and do not stop the rest. Archived threads (`closedAt`, or placed in the archived column such as a quiet customer) are never moved, reopened or woken, including one archived while the call runs: each gets `{id,ok:false,skipped:true,error:"archived"}`.

`POST /api/cards/:id/sleep` also stops an idle terminal session, saves its sleep state, and leaves it available to wake. It refuses a working session, a running background task, or an open question. The host-only `/api/host/*` prepare, import, commit, rollback, path and read routes require the same bearer token. They are internal migration and CLI forwarding endpoints, not browser APIs.
Moves require `rsync` with `--protect-args` support and SSH access to the configured Tailscale address on both machines.
# Para ti computed priority and stale recheck (2026-12-01)

This section supersedes the older Para ti sort paragraph above. `StoredQuestion` keeps optional `due` (normalized UTC ISO timestamp), `amount: {value: number, currency: string}` and `impact: "customer"|"money"|"production"|"internal"`, plus `factsBy`, `factsAt` and `recheckedAt`. The public `Question` includes those facts, `recheckedAt` and `priority: {level: "urgent"|"important"|"later", reason: {code, params}}`. Every `InboxItem` includes `computedPriority` (the highest level of its open, unanswered questions) and `group: {key,label}`. A named `card.customer.name` groups all cards sharing that normalized name (`customer:<lowercase name>`); otherwise `card:<cardId>` groups the card's questions. An outside question without a card groups by its owning session.

`forge ask "<question>" [--due ISO|YYYY-MM-DD[THH:MM]] [--amount "N [CUR]"] [--impact customer|money|production|internal]` and socket `ask {text,due?,amount?,impact?}` set facts at creation. `forge ask --facts <id> [--due …] [--amount …] [--impact …]` and socket `ask-facts {questionId,due?,amount?,impact?}` edit an open question; an empty CLI value or JSON `null` clears that fact. Socket edits are limited to the owning session; an outside caller is recorded as `outside`. `POST /api/questions/:id/facts` takes any subset of these fields, returns the public question and records the authenticated owner. Both creation and editing reject invalid dates, negative or fractional-cent amounts, unsupported impact values and malformed currencies. A missing currency defaults to `defaultQuestionCurrency` (USD unless configured). A date-only `due` is the end of that day (23:59:59.999) in the owner's time zone, and a date-time without an offset is that zone's local time; an explicit offset or `Z` is kept. The zone is config `ownerTimeZone` (IANA name, default `UTC`, checked when the config loads) and follows its daylight-saving changes: a local time that happens twice is the first one, one the clock skips moves past the change. `due` is always stored and returned in UTC.

Reason codes and params: `production` `{}`, `due_overdue` `{due}`, `due_24h` `{due}`, `money_7d` `{due}`, `customer_waiting_now` `{}`, `due_7d` `{due}`, `customer_waiting_long` `{}`, `customer_impact` `{due?}`, `money_impact` `{due?}`, `card_waiting` `{}`, `no_deadline` `{due?}`. Rules are evaluated in that order on each board pass using the board clock. Customer waiting less than 24 hours, production impact, a due date within 24 hours or missed less than 48 hours ago, or money impact due within seven days (and not missed more than 48 hours ago) is urgent. A due date missed more than 48 hours ago (`due_overdue`, the stale re-check asks its session), due within seven days, customer waiting longer, customer or money impact, or the card that gave the work waiting is important. Everything else is later. The same level sorts by nearest due (undated last), largest weighted amount (`priorityCurrencyWeights` config; unspecified currencies have weight 1), longest customer wait, oldest `askedAt`, then id. Questions within an inbox item use this order too; the row line and `computedPriority.reason` come from its first open question. `State.inboxQuestionOrder: string[]` is the same order question by question: every open decision across items (question ids; an item's id when it has no stored question), so a card's later question goes after another card's important one. It uses the item rules above; a card's equally ranked questions take that card's places newest first, as inside its item; all the questions of a moved item stay together at the item's place, and questions whose answer is on its way go last. **Una a una** steps through it; **Todas** shows `inbox`. With connected hosts, both lists rank local and remote items together. `notice` items (finished and replied) are placed after urgent and important decisions and before later decisions, so a completion is seen without hiding a time-sensitive decision. A customer waiting card without an explicit question is urgent for its first 24 hours of waiting and important afterward.

`POST /api/inbox/place {id|ids,before?|after?|position?:"top"|"bottom"|"auto",shown?}` is owner-only and returns `{inbox, inboxQuestionOrder}`. `id`, `ids` and anchors are inbox item ids, e.g. `c:<cardId>`; `ids` moves several items as one block (a folded group). A placed item carries `placed: true`. Placed at the top or the bottom it stays there whatever is asked later; in the middle it stays above the item it was put above. `position: "auto"` takes the placement away. A placement ends with what was placed: a question asked later on the same card starts from its computed place. It persists in `store.order["list:inbox"]`, `["list:inbox:anchors"]` (the displayed sequence at the last move) and `["list:inbox:at"]` (`<id>@<when>`); untouched items retain computed order. Existing manual card column orders (`store.order["<board>:<column>"]`) also continue to order their Para ti items. Passing `shown` (the ids the client currently displays) preserves the owner's visual placement. There is no separate mode switch: dragging is the override.

## Pending work and job warnings

A card with approved work in `pending` can carry the `stuck` code `closed`, `asleep`, `gone` or `idle` (48 hours). Working cards and cards with an open question are excluded.

The default `waker.mode` is `log`. It only previews decisions in `waker.jsonl`. Setting it to `on` lets Forge message an existing session, resume it first if necessary, or use the configured customer message hook. Forge asks the session to finish and run `forge card done`, close already completed work, or use `forge ask` for an owner decision. The waker never creates a session.

- Allow one attempt per card in 24 hours, at least two minutes between actions across cards and at most ten actions per rolling hour. A live action reserves its slot with `outcome: "started"` and records `sent` or `failed` afterward. Both outcomes consume one attempt. Log previews and legacy rows without a mode consume no live slots.
- A delivery, opening or reopening a question, or a `forge card note` update after an attempt resets the count of consecutive attempts without progress. The daily limit still applies.
- After two attempts without progress, the next eligible pass escalates once for that card and set of pending note IDs. If no session can receive the work, Forge escalates immediately. With `"waker": {"mode": "on", "escalateTo": "review-desk"}`, it appends a single dated line to the destination card. Without a destination it only logs the escalation. The assignment stays in place and further wakes for that set stop.

A job warning requires a session that can act. Sleeping, gone and closed cards retain only applicable pending-work codes. Delivery clears job warnings unless work remains pending. A previously running job that disappears without a result can show `job-died`. A terminal result, including a queued completion notice, takes precedence over process absence. Five minutes after completion an idle session can show `job-finished-idle`. A quiet watcher or timer is still waiting. A subsequent session reply clears the job warning even if the whole turn occurred between board polls.

Forge nudges the session once per job warning after `graceMs` (default 60 seconds). The add-on's `priority.formatNudge` can override the default message asking the session to check the job and continue. Forge avoids active turns and drafts and never wakes or starts a session for a job warning. The mark carries `nudgedAt`, `nudgedBy` (`auto` or `owner` for a send with `nudge: <code>`) and `showAt` after `holdMs` (default five minutes). Until then the state's `stuck` count excludes it. `stuck: {autoNudge:false}` shows every mark immediately and disables automatic job nudges. Each automatic nudge writes a `stuck.jsonl` row with `auto: true` and an `audit.log` line. A cleared mark records `nudged` and `afterNudgeMs`. The health endpoint reports `stuck.today.autoNudges` and `autoCleared`.

## Stale questions

The existing board pass rechecks an open question when `askedAt` is at least five days ago, its `due` has passed, or it is already `old`, unless `recheckedAt` is within the last five days. It delivers exactly one facts-only line to the owning session: `[STALE-QUESTION] id=<id> open=<Nd> due=<due|—> title=<label>` by default (an add-on can format this line). The session message route uses protocol delivery, guarded terminal delivery and normal wake for sleeping sessions; no customer message is sent. Each successful delivery is logged in `audit.log` and stamped with `recheckedAt`. `staleRecheck: {mode:"off"|"shadow"|"live",days:5,perHour:4}` defaults to live; live deliveries are paced to at most `perHour` in any rolling hour, oldest question first; shadow logs a would-send event but does not stamp the question, so switching to live can deliver immediately. `GET /api/audit` adds `staleRecheck: {delivered,shadow,sessionClosed,answered,reasked,noAction}`. Outcomes are counted after a session closes the question, an answer is delivered, a new question from the same session appears within 24 hours, or 24 hours pass without action. The private config controls `staleRecheck`, `priorityCurrencyWeights`, `defaultQuestionCurrency` and `ownerTimeZone`.

## Dictation

`POST /api/dictation[?language=xx&prompt=…]` takes one recording (`audio/wav`, `audio/webm`, `audio/mp4`, `audio/mpeg` or `audio/ogg`, at most 25 MB) and answers `{ text, seconds, language }` from the configured transcription provider (`dictation` in the config: `model`, `baseUrl`, and `keyEnv` or `keyFile` + `keyVar`). Optional headers: `X-Audio-Seconds` (the length the client measured) and `X-Audio-Peak-Db` (the loudest sample the client heard, in dBFS). Service identities get 403. The composer records through Web Audio, the same graph its waveform reads, as 16 kHz mono 16-bit WAV; a recording whose loudest sample stays under about -70 dBFS is never uploaded and the person is told the microphone sent no sound. Each request adds one line to `dictation.jsonl` in the state folder: time, seconds, bytes, duration, status, and the facts that tell silence from lost words (`textLength`, `language`, `mime`, `client` family from the User-Agent, `peakDb` measured by the server for WAV, `clientPeakDb`, `rangeDb` how far the level moves, `noSpeech` the provider's lowest no-speech score, `dropped`). When every segment is scored as no speech and the level is flat (under 7 dB), the provider's text is an invention for room noise: the answer's `text` is empty and `dropped` is true. Never the text, the prompt or the audio.
