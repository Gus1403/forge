import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { claudeSetting, codexSetting, currentSetting, homeSetting, launchSetting, modelId } from '../src/session-setting.js';

const dir = await mkdtemp(join(tmpdir(), 'forja-setting-'));
after(() => rm(dir, { recursive: true, force: true }));
const command = (output: string) => claudeSetting({ type: 'user', message: { content: `<local-command-stdout>${output}</local-command-stdout>` } });

test('Claude command result variants carry the next model and effort', () => {
  for (const [output, expected] of [
    ['Set model to `Opus 5.5` for this session only with `high` effort', { model: 'Opus 5.5', effort: 'high' }],
    ['Set model to `Fable 5.1` and saved as your default for new sessions', { model: 'Fable 5.1', effort: null }],
    ['Set model to `Sonnet 5.5` for this session only', { model: 'Sonnet 5.5', effort: null }],
    ['Set effort level to high (saved as your default for new sessions): Comprehensive implementation', { effort: 'high' }],
    ['Set effort level to xhigh for this session only', { effort: 'xhigh' }],
  ] as const) assert.deepEqual(command(output), expected, output);
  assert.equal(command('Kept effort level as high'), null);
  assert.equal(modelId('Fable 5.1', ['claude-fable-5-1']), 'claude-fable-5-1');
  assert.equal(modelId('Fable 5.2', ['claude-opus-5-5']), 'claude-fable-5-2');
  assert.equal(modelId('opus', ['claude-opus-5-5']), 'claude-opus-5-5');
});

test('fresh Claude and Codex settings use the homes and launch overrides', async () => {
  const claude = join(dir, 'claude'), codex = join(dir, 'codex');
  await mkdir(claude); await mkdir(codex);
  await writeFile(join(claude, 'settings.json'), JSON.stringify({ model: 'opus', effortLevel: 'high' }));
  await writeFile(join(codex, 'config.toml'), 'model = "gpt-6-sol"\nmodel_reasoning_effort = "medium"\n[projects."/tmp/elsewhere"]\nmodel = "wrong"\nmodel_reasoning_effort = "wrong"\n');
  assert.deepEqual(await homeSetting(claude, 'claude'), { model: 'opus', effort: 'high' });
  assert.deepEqual(await homeSetting(codex, 'codex'), { model: 'gpt-6-sol', effort: 'medium' });
  await writeFile(join(claude, 'settings.json'), JSON.stringify({ model: 'sonnet', effortLevel: 'xhigh' }));
  assert.deepEqual(await homeSetting(claude, 'claude'), { model: 'sonnet', effort: 'xhigh' });
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', '--', '--model', 'claude-fable-5-1', '--effort', 'max']);
  try {
    assert.deepEqual(await launchSetting(child.pid, 'claude'), { model: 'claude-fable-5-1', effort: 'max' });
  } finally { child.kill(); }
  const codexChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', '--', '-m', 'gpt-6-astra', '-c', 'model_reasoning_effort=high']);
  try {
    assert.deepEqual(await launchSetting(codexChild.pid, 'codex'), { model: 'gpt-6-astra', effort: 'high' });
  } finally { codexChild.kill(); }
  const configChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', '--', '-c', 'model=gpt-6-sol', '--config=model_reasoning_effort=xhigh']);
  try {
    assert.deepEqual(await launchSetting(configChild.pid, 'codex'), { model: 'gpt-6-sol', effort: 'xhigh' });
  } finally { configChild.kill(); }
});

test('Codex turn_context records the most recent native model and reasoning effort', async () => {
  const path = join(dir, 'rollout.jsonl');
  await writeFile(path, [
    { type: 'turn_context', payload: { model: 'gpt-6-sol', model_reasoning_effort: 'medium' } },
    { type: 'turn_context', payload: { model: 'gpt-6-astra', reasoning_effort: 'high' } },
  ].map(row => JSON.stringify(row) + '\n').join(''));
  assert.deepEqual(await codexSetting(path), { model: 'gpt-6-astra', effort: 'high' });
  await appendFile(path, JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-sol', reasoning_effort: 'low' } }) + '\n');
  assert.deepEqual(await codexSetting(path), { model: 'gpt-6-sol', effort: 'low' });
});

test('a Claude selection outranks the preceding turn still visible on screen', async () => {
  const path = join(dir, 'claude-selection.jsonl');
  await writeFile(path, [
    { type: 'assistant', effort: 'medium', message: { model: 'claude-sonnet-5-5' } },
    { type: 'user', message: { content: '<local-command-stdout>Set model to `Opus 5.5` for this session only with `high` effort</local-command-stdout>' } },
  ].map(row => JSON.stringify(row) + '\n').join(''));
  assert.deepEqual(await currentSetting({ kind: 'claude', path, choices: ['claude-sonnet-5-5', 'claude-opus-5-5'], screen: { model: 'claude-sonnet-5-5', effort: 'medium' } }), { model: 'claude-opus-5-5', effort: 'high' });
});
