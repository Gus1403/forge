# Manual two-thread delivery check

This optional script makes **real, billable requests**. Use only a disposable environment. It creates two local protocol cards and switches their agents between cases. The CLI runs with the sender worker's identity. The receiver gets one unique prompt and its same-key retry. The script checks the queue and journal as well as the sender receipt.

Run from the repository root with `LAB` pointing to an absolute, short, private disposable directory outside the checkout. Provide four independent, already authenticated test homes under it. Use `claude-1` and `codex-1` with capacity, and `claude-2` and `codex-2` already at their usage limits. Use shared conversation storage between the two disposable Claude homes. Set `CLAUDE_MODEL` and `CODEX_MODEL` to models available to those test accounts. Install both CLIs on the test PATH. Use a fresh lab per run, without hooks, add-ons or external notifications. A missing limit or a busy turn that finishes too early fails the check. Never spend down a quota to set up this test.

```bash
set -eu
: "${LAB:?}" "${CLAUDE_MODEL:?}" "${CODEX_MODEL:?}"
test "${LAB#/}" != "$LAB"
for name in claude-1 claude-2 codex-1 codex-2; do test -d "$LAB/$name"; done
mkdir -m 700 "$LAB/run"
cd server
env -i HOME="$LAB" PATH="$PATH" TMPDIR="$LAB/run" TMUX_TMPDIR="$LAB/run" \
  FORJA_TMUX_SOCKET="delivery-$$" FORJA_PROTOCOL_NO_SYSTEMD=1 FORJA_ALLOW_NO_AUTH=1 \
  CLAUDE_MODEL="$CLAUDE_MODEL" CODEX_MODEL="$CODEX_MODEL" \
  node --import tsx --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { startAgentSocket } from './src/agent-socket.ts'
import { BoardService } from './src/cards.ts'
import { validate } from './src/config.ts'
import { protocolDir, protocolRequest, protocolStatus, waitProtocolStopped } from './src/protocol/client.ts'
import { journal } from './src/protocol/tasks.ts'
import { createSession } from './src/sessions.ts'
import { Store } from './src/store.ts'

await test('two disposable threads', async t => {
  const root = process.env.HOME, dir = root + '/run', kinds = ['claude', 'codex']
  const model = { claude: process.env.CLAUDE_MODEL, codex: process.env.CODEX_MODEL }
  const pick = dir + '/pick', slot = dir + '/slot'
  await writeFile(pick, '#!/bin/sh\necho "$HOME/$1-$(cat "$HOME/run/slot")"\n', { mode: 0o700 })
  await writeFile(slot, '1')
  const config = validate({
    listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' },
    conversation: { enabled: true }, naming: { enabled: false },
    agentSocket: dir + '/cli.sock', sessionCwd: dir, hooks: { pickAccount: pick },
    boards: [{ id: 'lab', name: 'Lab', default: true, groups: ['you','working','rest'], columns: ['You','Working','Rest'] }],
    agents: Object.fromEntries(kinds.map(kind => [kind, { label: kind, process: kind, models: [model[kind]],
      homesGlob: root + '/' + kind + '-*', homeEnv: kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME', launch: 'false' }]))
  })
  const store = new Store(dir + '/state.json')
  await store.load()
  const board = new BoardService(config, store), socket = await startAgentSocket(board)
  const status = (id = 'target') => protocolStatus(store, id)
  const idle = id => t.waitFor(async () => assert.equal((await status(id))?.state, 'idle'), { timeout: 120000, interval: 250 })
  const prompt = text => protocolRequest(store, 'target', { cmd: 'send', text })
  try {
    for (const name of ['source', 'target']) {
      await createSession(board, { name, agent: 'claude', model: model.claude, transport: 'protocol',
        permissionMode: 'plan', task: 'Delivery check. Use no tools. Reply only ready.' })
      await idle(name)
    }
    for (const sender of kinds) for (const receiver of kinds) {
      for (const [id, kind] of [['source',sender],['target',receiver]]) {
        await board.refresh()
        if (board.card(id).agent !== kind) await board.switchHarness(id, kind, model[kind], 'protocol')
        await idle(id)
      }
      const { token } = JSON.parse(await readFile(protocolDir(store, 'source') + '/launch.json', 'utf8'))
      const env = { ...process.env, FORJA_AGENT_SOCKET: config.agentSocket, FORJA_SESSION: 'source', FORJA_SESSION_TOKEN: token }
      for (const mode of ['idle','busy','asleep','limit']) {
        await board.refresh()
        const before = await status()
        assert.equal(before.state, 'idle')
        if (mode === 'busy') {
          await prompt('Use no tools. Write the numbers from one through two hundred in words.')
          assert.equal((await status()).state, 'busy')
        }
        if (mode === 'asleep' || mode === 'limit') {
          await board.sleepProtocol('target')
          await waitProtocolStopped(store, 'target')
          assert.equal(board.card('target').agentState, 'gone')
        }
        if (mode === 'limit') {
          await writeFile(slot, '2')
          await board.wakeReady('target')
          assert.equal(store.cards.target.resumeHome, root + '/' + receiver + '-2')
        }
        const key = randomUUID(), text = 'Use no tools. Reply only ' + key
        const call = async action => JSON.parse((await promisify(execFile)(process.execPath,
          ['../cli/forge','thread',action,'target',...(action === 'send' ? [text] : []),'--key',key,'--json'], { env })).stdout)
        assert.equal((await call('send')).key, key)
        if (mode === 'limit') {
          await idle('target')
          assert.equal((await status()).limit?.agent, receiver)
          const events = await journal(store, 'target')
          const original = events.find(row => row.type === 'user' && row.text?.endsWith(text))
          assert.ok(original?.deliveryId)
          assert.ok(events.some(row => row.type === 'turn-end' && row.deliveryId === original.deliveryId && row.status === 'failed'))
          await writeFile(slot, '1')
          await board.refresh()
        }
        await call('send')
        await t.waitFor(async () => assert.equal((await call('status')).state, 'done'), { timeout: 120000, interval: 1000 })
        const rows = (await journal(store, 'target')).filter(row => row.text?.endsWith(text))
        assert.equal(rows.filter(row => row.type === 'queued').length, mode === 'busy' ? 1 : 0)
        assert.equal(rows.filter(row => row.type === 'user').length, 1)
        assert.equal((await status()).nativeId, before.nativeId)
        if (mode === 'limit') assert.equal(store.cards.target.resumeHome, root + '/' + receiver + '-1')
        console.log('PASS',sender,receiver,mode)
      }
    }
  } finally {
    socket.close()
    for (const id of ['source','target']) {
      await protocolRequest(store, id, { cmd: 'stop' }).catch(() => {})
      await waitProtocolStopped(store, id)
    }
  }
})
JS
```

The two test workers stop on exit. Keep the lab private until the disposable environment is destroyed.
