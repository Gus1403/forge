# Forge API reference

Forge serves JSON from a loopback HTTP listener, server sent events for state and conversation updates, a terminal WebSocket, and a local Unix socket for the CLI. A configured host-mode server may listen on its Tailscale address with bearer-token access. The server validates identity, origin, content type, session ownership and state before mutations. Outside host mode, `auth.mode: none` is allowed only with `FORJA_ALLOW_NO_AUTH=1`.

## Native devices

The primary server may configure `devices:{host:"app.forge.example.test"}`. The tunnel routes that host to the same loopback listener without Cloudflare Access. Host matching uses the incoming `Host` header; on that host every page, API route, SSE stream, upload and `/ws/term` upgrade requires a valid `forge_device` cookie. Missing, malformed and revoked cookies receive 401. The only exception is `POST /api/devices/claim`. Access-host authentication and origin checks remain in force. Unsafe device-host requests require JSON (or the existing upload content type) and a same-host `Origin` when one is sent.

- `POST /api/devices/pair` on the Access host, owner only: `{code,expiresAt,url}`. The code is 128 random bits encoded as 26 base32 characters, valid for five minutes and consumed once. `url` is `forge://pair?host=<device host>&code=<code>`.
- `POST /api/devices/claim` on the device host: `{code,name,platform:"ios"|"macos",apnsToken?,apnsEnv?:"sandbox"|"production"}`. At most ten attempts per minute per connecting IP. On success: `{deviceId}` and `Set-Cookie: forge_device=<256-bit random token>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=34560000` (400 days). The store saves only SHA-256 hashes of codes and device tokens.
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

A state snapshot contains `boards`, `cards`, `inbox`, `others`, `tool`, `features`, `stuck`, `sleepy`, `now`, and optional lists and activity counts. `boards` entries have `id`, `name`, `columns`, `groups`, and optional `customers` and `routines`. The `addon` display object is defined in [ref-addons.md](ref-addons.md). It never includes executable paths or credentials.

## Cards and sessions

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/cards` | Create a note card. |
| `POST` | `/api/sessions` | Create a session. |
| `PATCH`, `DELETE` | `/api/cards/:id` | Update or remove a card. |
| `GET` | `/api/cards/:id/conversation` | A page of normalized conversation events. |
| `GET` | `/api/cards/:id/history`, `/screen`, `/file`, `/give-options` | Card history, terminal screen, linked file, or handoff choices. |
| `POST` | `/api/cards/:id/send`, `/key`, `/message`, `/wake`, `/sleep` | Interact with a session. |
| `POST` | `/api/cards/:id/move`, `/order`, `/place`, `/close`, `/reopen`, `/seen` | Board placement and lifecycle. |
| `GET`, `POST` | `/api/cards/:id/switch/preflight`, `/api/cards/:id/harness` | Check and apply an agent switch. |
| `GET`, `POST` | `/api/cards/:id/conversation/status`, `/tasks`, `/control` | Read or control a conversation. Task detail and stop routes live under `/tasks/:task-id`. |

Uploads use `POST /api/cards/:id/uploads` to announce a file, `PUT /api/cards/:id/uploads/:upload-id?offset=...` for chunks, and `POST /api/cards/:id/uploads/:upload-id/finish` to complete it. `DELETE` cancels an upload. The server checks its card and session identity at each step.

## Questions, pages and automations

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/questions/:id/answer`, `/dismiss`, `/reopen` | Answer or change a question's state. |
| `GET` | `/api/questions/closed` | Recently closed questions. |
| `POST` | `/api/inbox/dismiss`, `/api/inbox/:id/answer` | Handle an imported outside item. |
| `GET` | `/pages/:id`, `/api/pages/:id` | Serve a stored page. |
| `POST` | `/api/pages/:id/draft`, `/answers` | Save a draft or final answer. |
| `GET` | `/api/pages/:id/saved-answers` | Read saved page answers. |
| `GET`, `POST` | `/api/automations` | List or create automations. |
| `GET`, `PATCH`, `DELETE` | `/api/automations/:id` | Read, edit or remove one. |
| `POST` | `/api/automations/:id/run`, `/pause`, `/resume` | Operate one automation. |
| `GET` | `/api/automations/:id/runs` | Run history. |

The server stores question, page and notification identifiers unchanged when an installation gains or removes an add-on. An external page provider is optional; stored pages remain readable without it. See [ref-addons.md](ref-addons.md) for provider fields.

`Question.via` is `board` for local questions or the configured external channel for imported questions. Existing stored channel strings remain valid. A generic installation uses `external` for imported questions.

## Agent socket

The Unix socket accepts one JSON command per line and returns one JSON response. A request has `cmd`, `args`, and optional `session` and `pane`. The CLI uses commands including `board`, `ask`, `answer`, `questions`, `forge-thread`, `forge-folder`, `automation`, `note`, `done`, and page operations. Session-bound requests infer their card from tmux and reject an explicit different card. Both CLI and server validate input; the server decides ownership and persists changes.

## Multiple hosts


The primary remains the only browser and app entry point. Its private config may define `localHostLabel` and `hosts: [{id,label,url,tokenFile,homeMap:{local,remote}}]`. `id` is stable and unique; `url` is an HTTP URL on the host's Tailscale address, with no Cloudflare proxy. `homeMap` names the corresponding absolute home roots on the primary and host. The token file holds 32 random bytes as 64 hex characters and must be mode 0600. A host runs this same server with `hostMode:{id,tokenFile}`, `auth:{mode:'none'}`, and `listen.host` set to its Tailscale IPv4 address. A host-mode server accepts only `Authorization: Bearer <token>`; missing or wrong tokens receive 401. Host-mode servers do not list peer hosts. No public listener or UI authentication is used on them.

`GET /api/hosts` returns `{hosts:[{id,label,online}],default}`. The primary is `local`. Every card in `GET /api/state` and `state` SSE frames has `host`; older stored cards default to `local`. The primary maintains one `/api/events` subscription per configured host and reconnects after interruption. It merges host cards into the public board and proxies remote card HTTP routes, card conversation SSE, and `/ws/term` with its bearer token. The browser never receives that token. A host's last observed cards remain visible during a disconnect; actions then report the upstream error.

`POST /api/sessions` accepts optional `host`; omission selects the owner's last successfully used host, persisted in the primary store. `forge thread new ... --host <id>` uses the same selection. `forge thread show` reports `host`. `POST /api/cards/:id/move {host}` and `forge thread move <ref> <host>` move an idle session. The source is put to sleep, its working directory and native transcript are copied with rsync through Tailscale SSH (excluding `node_modules`, `dist`, `build`, `.next`, and `coverage`), and the target is resumed with the same native ID. A linked Git worktree is copied as a standalone repository using its common object store and the worktree's own HEAD and index, so its branch and uncommitted changes remain usable at the target. An existing target path with different content gives 409. The new card receives an ID of the form `<old-id>-on-<host>`; the source card is closed with `movedTo:{host,id}` and a link. On failure before commit, Forge wakes the source if it had been awake. `POST /api/hosts/:id/move-all {to}` attempts each idle, unmoved session serially and returns `{results:[{id,ok,result?|error?,skipped?}]}`; working sessions get their own failed result and do not stop the rest. Archived threads (`closedAt`, or placed in the archived column such as a quiet customer) are never moved, reopened or woken, including one archived while the call runs: each gets `{id,ok:false,skipped:true,error:"archived"}`.

The host-only `/api/host/*` prepare, import, commit, rollback, path and read routes require the same bearer token. They are internal migration and CLI forwarding endpoints, not browser APIs.
Moves require `rsync` with `--protect-args` support and SSH access to the configured Tailscale address on both machines.
