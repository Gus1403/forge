import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverSkills } from '../src/skills.js';
import { BoardService } from '../src/cards.js';
import { Store } from '../src/store.js';
import { createHttp } from '../src/http.js';
import { validate } from '../src/config.js';

process.env.FORJA_TMUX_SOCKET = `forge-skills-test-${process.pid}`;

let root: string;
let project: string;
let claudeHome: string;
let codexHome: string;
const skill = (name: string, description = name, extra = '') => `---\nname: ${name}\ndescription: ${description}\n${extra}---\nBody must not appear in the menu.\n`;
async function put(path: string, text: string) { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, text); }

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'forge-skills-'));
  project = join(root, 'sample-project');
  claudeHome = join(root, 'claude-home');
  codexHome = join(root, '.codex');
  for (const path of [project, claudeHome, codexHome, join(project, '.git')]) await mkdir(path, { recursive: true });
  await put(join(claudeHome, 'skills', 'personal-one', 'SKILL.md'), skill('personal-one', 'A personal skill'));
  await put(join(claudeHome, 'skills', 'duplicate', 'SKILL.md'), skill('duplicate', 'Personal wins'));
  await put(join(project, '.claude', 'skills', 'duplicate', 'SKILL.md'), skill('duplicate', 'Project loses'));
  await put(join(project, '.claude', 'skills', 'front-folder', 'SKILL.md'), skill('front-id', 'Front name'));
  await put(join(project, '.claude', 'skills', 'no-front', 'SKILL.md'), 'A skill without front matter');
  await put(join(project, '.claude', 'skills', 'hidden', 'SKILL.md'), skill('hidden', 'Hidden', 'user-invocable: false\n'));
  await put(join(project, '.claude', 'skills', 'overridden', 'SKILL.md'), skill('overridden', 'Hidden by settings'));
  await put(join(project, '.claude', 'settings.local.json'), JSON.stringify({ skillOverrides: { overridden: 'off' } }));
  await put(join(project, '.claude', 'skills', 'long', 'SKILL.md'), skill('long', 'x'.repeat(400)));
  await mkdir(join(project, '.claude', 'skills', 'not-a-skill'), { recursive: true });
  await put(join(root, 'linked', 'SKILL.md'), skill('linked', 'Linked folder'));
  await symlink(join(root, 'linked'), join(project, '.claude', 'skills', 'linked'));
  await put(join(project, '.claude', 'commands', 'legacy.md'), '---\ndescription: Legacy command\n---\nBody');
  const claudePlugin = join(root, 'claude-plugin');
  await put(join(claudePlugin, 'skills', 'plugin-one', 'SKILL.md'), skill('plugin-one', 'Plugin skill'));
  await put(join(claudePlugin, 'skills', 'prefixed', 'SKILL.md'), skill('sample:prefixed', 'Already namespaced'));
  await put(join(claudeHome, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'sample@local': [{ installPath: claudePlugin }] } }));
  await put(join(claudeHome, 'settings.json'), JSON.stringify({ enabledPlugins: { 'sample@local': true } }));

  await put(join(codexHome, 'skills', 'personal-one', 'SKILL.md'), skill('personal-one', 'A personal skill'));
  await put(join(codexHome, 'skills', 'duplicate', 'SKILL.md'), skill('duplicate', 'Personal loses'));
  await put(join(codexHome, 'skills', 'disabled', 'SKILL.md'), skill('disabled', 'Hidden by config'));
  await put(join(project, '.agents', 'skills', 'duplicate', 'SKILL.md'), skill('duplicate', 'Project wins'));
  await put(join(project, '.codex', 'skills', 'front-folder', 'SKILL.md'), skill('front-id', 'Front name'));
  await put(join(project, '.agents', 'skills', 'no-front', 'SKILL.md'), 'A skill without front matter');
  await put(join(project, '.agents', 'skills', 'long', 'SKILL.md'), skill('long', 'x'.repeat(400)));
  await mkdir(join(project, '.agents', 'skills', 'not-a-skill'), { recursive: true });
  await symlink(join(root, 'linked'), join(project, '.agents', 'skills', 'linked'));
  const codexPlugin = join(codexHome, 'plugins', 'cache', 'local', 'sample', '1.0');
  await put(join(codexPlugin, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'sample', skills: './skills/' }));
  await put(join(codexPlugin, 'skills', 'plugin-one', 'SKILL.md'), skill('plugin-one', 'Plugin skill'));
  await put(join(codexHome, 'config.toml'), '[plugins."sample@local"]\nenabled = true\n[[skills.config]]\nname = "disabled"\nenabled = false\n');
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

test('Claude catalog uses the session home, project, enabled plugin and legacy command', async () => {
  const { skills, commands } = await discoverSkills('claude', claudeHome, project);
  assert.deepEqual(commands, []);
  assert.equal(skills.find(s => s.name === 'duplicate')?.description, 'Personal wins');
  assert.deepEqual(skills.find(s => s.name === 'front-id'), { name: 'front-id', title: 'Front Id', description: 'Front name', scope: 'project', origin: 'sample-project', insert: '/front-id', leadingOnly: true });
  assert.equal(skills.find(s => s.name === 'plugin-one')?.insert, '/sample:plugin-one');
  assert.equal(skills.find(s => s.name === 'sample:prefixed')?.insert, '/sample:prefixed');
  assert.equal(skills.find(s => s.name === 'legacy')?.insert, '/legacy');
  assert.equal(skills.find(s => s.name === 'linked')?.description, 'Linked folder');
  assert.equal(skills.find(s => s.name === 'no-front')?.description, '');
  assert.equal(skills.find(s => s.name === 'long')?.description.length, 300);
  assert.equal(skills.some(s => ['hidden', 'overridden', 'not-a-skill'].includes(s.name)), false);
});

test('Codex catalog uses project precedence and only explicitly enabled plugin packages', async () => {
  const { skills } = await discoverSkills('codex', codexHome, project);
  assert.equal(skills.find(s => s.name === 'duplicate')?.description, 'Project wins');
  assert.equal(skills.find(s => s.name === 'personal-one')?.insert, '$personal-one');
  assert.equal(skills.find(s => s.name === 'front-id')?.insert, '$front-id');
  assert.equal(skills.find(s => s.name === 'plugin-one')?.insert, '$sample:plugin-one');
  assert.equal(skills.find(s => s.name === 'linked')?.description, 'Linked folder');
  assert.equal(skills.find(s => s.name === 'long')?.description.length, 300);
  assert.equal(skills.some(s => ['disabled', 'not-a-skill'].includes(s.name)), false);
  assert.equal(skills.some(s => s.leadingOnly), false);
});

test('a new skill appears when its directory changes inside the cache TTL', async () => {
  const before = await discoverSkills('codex', codexHome, project);
  assert.equal(before.skills.some(s => s.name === 'just-added'), false);
  await put(join(project, '.agents', 'skills', 'just-added', 'SKILL.md'), skill('just-added', 'New project skill'));
  const after = await discoverSkills('codex', codexHome, project);
  assert.equal(after.skills.find(s => s.name === 'just-added')?.description, 'New project skill');
});

test('GET serves stored sleeping protocol cards, empty cards and 404', async () => {
  process.env.FORJA_ALLOW_NO_AUTH = '1';
  const config = validate({ listen: { host: '127.0.0.1', port: 0 }, auth: { mode: 'none' }, conversation: { enabled: true },
    boards: [{ id: 'work', name: 'Work', columns: ['You', 'Working', 'Rest'], groups: ['you', 'working', 'rest'], default: true }],
    agents: { claude: { label: 'Claude', process: 'claude', models: ['test'], homesGlob: claudeHome, homeEnv: 'CLAUDE_CONFIG_DIR', launch: 'claude' }, codex: { label: 'Codex', process: 'codex', models: ['test'], homesGlob: codexHome, homeEnv: 'CODEX_HOME', launch: 'codex' } }, sessionCwd: project });
  const store = new Store(join(root, 'state.json')); await store.load();
  const board = new BoardService(config, store);
  board.state.cards = [
    { id: 'sleeping', agent: 'claude', transport: 'protocol' },
    { id: 'plain', agent: null },
  ] as any;
  store.cards.sleeping = { id: 'sleeping', kind: 'session', updatedAt: new Date().toISOString(), resumeHome: claudeHome, resumeCwd: project };
  const server = createHttp(board);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  try {
    const sleeping = await fetch(`${base}/api/cards/sleeping/conversation/skills`);
    assert.equal(sleeping.status, 200);
    assert.ok(((await sleeping.json()) as { skills: unknown[] }).skills.length > 0);
    const plain = await fetch(`${base}/api/cards/plain/conversation/skills`);
    assert.deepEqual(await plain.json(), { skills: [], commands: [] });
    assert.equal((await fetch(`${base}/api/cards/missing/conversation/skills`)).status, 404);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
