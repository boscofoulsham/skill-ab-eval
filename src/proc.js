// Run a child process with a timeout, capped output capture, and a clean kill
// of the whole process tree on timeout.
import { spawn } from 'node:child_process';

const MAX_CAPTURE = 20 * 1024 * 1024;
const active = new Set();

// Children run in their own process group (so a timeout can kill the whole
// tree), which also means Ctrl-C in the terminal doesn't reach them. The CLI
// calls this on SIGINT/SIGTERM so nothing is left running.
export function killAllChildren() {
  for (const pid of active) {
    try {
      process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  active.clear();
}

export function runProcess({ cmd, args = [], cwd, env, timeoutMs = 600_000, shell = false, input }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child;
    const posix = process.platform !== 'win32';
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        shell,
        detached: posix, // own process group, so a timeout kills grandchildren too
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: null, signal: null, stdout, stderr, timedOut, wallMs: 0, spawnError: err.message });
      return;
    }
    if (child.pid) active.add(child.pid);
    const kill = (sig) => {
      try {
        if (posix) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
      setTimeout(() => kill('SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (stdout.length < MAX_CAPTURE) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < MAX_CAPTURE) stderr += d;
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      active.delete(child.pid);
      resolve({ stdout, stderr, timedOut, wallMs: Date.now() - started, ...res });
    };
    child.on('error', (err) => finish({ code: null, signal: null, spawnError: err.code === 'ENOENT' ? `command not found: ${cmd}` : err.message }));
    child.on('close', (code, signal) => finish({ code, signal }));
  });
}
