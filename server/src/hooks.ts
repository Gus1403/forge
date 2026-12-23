import { spawn } from 'node:child_process';

// A nonzero exit is explicit. On timeout or signal the outcome is unknown.
export class HookRefusal extends Error {}

// Configured hooks are executable paths. Arguments are passed directly, never through a shell.
// A hook runs in its own process group and a timeout or abort kills the whole group: a hook Forge gave up on must not
// finish its work afterwards through a child (a sender that delivers after the timeout leaves a notice Forge recorded
// as failed, so a reply to it links to nothing).
export function runHook(file: string, args: string[], timeout: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('hook aborted')); return; }
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true, ...(env ? { env: { ...process.env, ...env } } : {}) });
    let stdout = '', stderr = '', done = false;
    const kill = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    const onAbort = () => { kill(); fail(new Error('hook aborted')); };
    const fail = (error: Error) => { if (!done) { done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(error); } };
    const timer = setTimeout(() => { kill(); fail(new Error('hook timeout')); }, timeout);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 1024 * 1024) { kill(); fail(new Error('hook output too large')); } });
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 8192) stderr = stderr.slice(0, 8192); });
    child.on('error', fail);
    child.on('close', code => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
      if (code === 0) return resolve(stdout);
      const reason = stderr.split(/\r?\n/)[0] || 'hook failed';
      reject(code === null ? new Error(reason) : new HookRefusal(reason));
    });
  });
}
