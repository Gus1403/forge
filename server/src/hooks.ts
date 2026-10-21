import { spawn } from 'node:child_process';

// Configured hooks are executable paths. Arguments are passed directly, never through a shell.
export function runHook(file: string, args: string[], timeout: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], signal, ...(env ? { env: { ...process.env, ...env } } : {}) });
    let stdout = '', stderr = '', done = false;
    const fail = (error: Error) => { if (!done) { done = true; clearTimeout(timer); reject(error); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error('hook timeout')); }, timeout);
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 1024 * 1024) { child.kill('SIGKILL'); fail(new Error('hook output too large')); } });
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 8192) stderr = stderr.slice(0, 8192); });
    child.on('error', fail);
    child.on('close', code => { if (done) return; done = true; clearTimeout(timer); if (code === 0) resolve(stdout); else reject(new Error(stderr.split(/\r?\n/)[0] || 'hook failed')); });
  });
}
