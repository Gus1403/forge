import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const onlyIndex = process.argv.indexOf('--only');
const only = onlyIndex < 0 ? null : process.argv[onlyIndex + 1];
if (process.argv.length !== (only ? 4 : 2) || (only && !['server', 'web', 'e2e'].includes(only))) {
  console.error('Usage: npm run check -- [--only server|web|e2e]');
  process.exit(2);
}

const stages = [
  ['server typecheck', 'server', 'server/node_modules/.bin/tsc', ['--noEmit', '-p', 'server/tsconfig.json']],
  ['web typecheck', 'web', 'web/node_modules/.bin/tsc', ['--noEmit', '-p', 'web/tsconfig.json']],
  ['server tests', 'server', 'npm', ['--prefix', 'server', 'test']],
  ['web verify', 'web', 'npm', ['--prefix', 'web', 'run', 'verify']],
  ['e2e', 'e2e', 'npm', ['run', 'e2e']],
].filter(([, group]) => !only || only === group);

function run(command, args) {
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', error => { console.error(error.message); resolve(1); });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

function probe(port) {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function waitForE2ePorts() {
  let announced = false;
  while (true) {
    const free = await Promise.all([probe(4790), probe(4791)]);
    if (free.every(Boolean)) return;
    if (!announced) { console.log('Waiting for ports 4790 and 4791 to be free...'); announced = true; }
    await delay(2000);
  }
}

const results = [];
for (const [name, , command, args] of stages) {
  console.log(`\nRunning ${name}: ${command} ${args.join(' ')}`);
  if (name === 'e2e') await waitForE2ePorts();
  results.push([name, await run(command, args)]);
}
for (const [name, code] of results) console.log(`CHECK ${name}: ${code === 0 ? 'PASS' : `FAIL (exit ${code})`}`);
process.exitCode = results.some(([, code]) => code !== 0) ? 1 : 0;
