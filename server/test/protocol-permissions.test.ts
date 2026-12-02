import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WireAgent, type Launch } from '../src/protocol/wire.js';

const waitFor = async (check: () => Promise<boolean>) => { const end = Date.now() + 3000; while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); } throw new Error('timed out'); };

test('bypass keeps host question routing and its environment; ask mode keeps host approval requests', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-wire-permission-'));
  const file = join(dir, 'capture.json'), script = join(dir, 'fakeclaude');
  const source = `#!${process.execPath}\n` + `
const { writeFileSync, appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const path = process.env.FORJA_PERMISSION_CAPTURE;
writeFileSync(path, JSON.stringify({ args: process.argv.slice(2), bypass: process.env.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS || null }));
createInterface({ input: process.stdin }).on('line', line => {
  const row = JSON.parse(line);
  if (row.type === 'user') console.log(JSON.stringify({ type: 'control_request', request_id: 'approval-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'printf ok' } } }));
  if (row.type === 'control_response') appendFileSync(path + '.approval', JSON.stringify(row) + '\\n');
});
`;
  await writeFile(script, source); await chmod(script, 0o755);
  const prior = process.env.FORJA_PERMISSION_CAPTURE; process.env.FORJA_PERMISSION_CAPTURE = file;
  const launch: Launch = { kind: 'claude', cwd: dir, home: dir, homeEnv: 'CLAUDE_CONFIG_DIR', model: 'fake', command: script, card: 'case', token: 'test' };
  try {
    const bypass = new WireAgent(launch, () => {}); await bypass.start();
    await waitFor(async () => !!(await readFile(file, 'utf8').catch(() => '')));
    let capture = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(capture.bypass, '1');
    assert.equal(capture.args[capture.args.indexOf('--permission-prompts') + 1], 'host');
    assert.equal(capture.args[capture.args.indexOf('--permission-mode') + 1], 'bypassPermissions');
    bypass.stop();
    await new Promise(resolve => setTimeout(resolve, 50));
    let requested = false;
    const ask = new WireAgent({ ...launch, permissionMode: 'default' }, event => { if (event.type === 'permission') requested = true; });
    await ask.start(); await waitFor(async () => { const raw = await readFile(file, 'utf8').catch(() => ''); if (!raw) return false; const { args } = JSON.parse(raw); return args[args.indexOf('--permission-mode') + 1] === 'default'; });
    capture = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(capture.bypass, null);
    assert.equal(capture.args[capture.args.indexOf('--permission-prompts') + 1], 'host');
    await ask.send('Please run a command');
    await waitFor(async () => requested);
    await ask.decide('approval-1', 'approve');
    await waitFor(async () => !!(await readFile(file + '.approval', 'utf8').catch(() => '')));
    assert.match(await readFile(file + '.approval', 'utf8'), /"behavior":"allow"/);
    ask.stop();
  } finally { if (prior === undefined) delete process.env.FORJA_PERMISSION_CAPTURE; else process.env.FORJA_PERMISSION_CAPTURE = prior; await rm(dir, { recursive: true, force: true }); }
});

test('Codex protocol maps permission modes to actual thread approval and sandbox settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forja-codex-mode-'));
  const file = join(dir, 'params.jsonl'), script = join(dir, 'fakecodex');
  const source = `#!${process.execPath}\n` + `
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', line => {
  const row = JSON.parse(line);
  if (row.method === 'initialize') console.log(JSON.stringify({ id: row.id, result: {} }));
  else if (row.method === 'thread/start') { appendFileSync(process.env.FORJA_PERMISSION_CAPTURE, JSON.stringify(row.params) + '\\n'); console.log(JSON.stringify({ id: row.id, result: { thread: { id: 'fake-thread' } } })); }
});
`;
  await writeFile(script, source); await chmod(script, 0o755);
  const prior = process.env.FORJA_PERMISSION_CAPTURE; process.env.FORJA_PERMISSION_CAPTURE = file;
  const base: Launch = { kind: 'codex', cwd: dir, home: dir, homeEnv: 'CODEX_HOME', model: 'fake', command: script, card: 'case', token: 'test' };
  try {
    for (const mode of ['bypassPermissions', 'default', 'plan'] as const) { const agent = new WireAgent({ ...base, permissionMode: mode }, () => {}); await agent.start(); agent.stop(); }
    const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => [row.approvalPolicy, row.sandbox]), [['never', 'danger-full-access'], ['on-request', 'danger-full-access'], ['on-request', 'read-only']]);
  } finally { if (prior === undefined) delete process.env.FORJA_PERMISSION_CAPTURE; else process.env.FORJA_PERMISSION_CAPTURE = prior; await rm(dir, { recursive: true, force: true }); }
});
