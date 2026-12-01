// Run a child process with a timeout, capped output capture, and a clean kill
// of the whole process tree.
import { spawn } from 'node:child_process';

// Keep the LAST this-many characters of each stream: agents print their
// result at the end, so the tail is what matters.
export const MAX_CAPTURE = 20 * 1024 * 1024;
// After the main process exits, how long to wait for its stdout/stderr to
// close. A process that left the group (setsid, a daemon) can hold them open
// forever; we stop reading after this.
const CLOSE_GRACE_MS = 2000;

const active = new Set();

// Children run in their own process group (so a timeout can kill the whole
// tree), which also means Ctrl-C in the terminal doesn't reach them. The CLI
// calls this on SIGINT/SIGTERM so nothing is left running.
export function killAllChildren() {
  for (const pid of active) killGroup(pid, 'SIGKILL');
  active.clear();
}

function killGroup(pid, sig) {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, sig);
  } catch {
    /* already gone */
  }
}

class Tail {
  constructor(max) {
    this.max = max;
    this.text = '';
  }
  add(chunk) {
    this.text += chunk;
    // Trim in big steps so we don't copy the string on every chunk.
    if (this.text.length > this.max * 2) this.text = this.text.slice(-this.max);
  }
  value() {
    return this.text.length > this.max ? this.text.slice(-this.max) : this.text;
  }
}

export function runProcess({ cmd, args = [], cwd, env, timeoutMs = 600_000, shell = false, input, maxCapture = MAX_CAPTURE }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = new Tail(maxCapture);
    const errOut = new Tail(maxCapture);
    let timedOut = false;
    let settled = false;
    let exitInfo = null;
    let child;
    const posix = process.platform !== 'win32';
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        shell,
        detached: posix, // own process group, so we can kill grandchildren too
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut, wallMs: 0, spawnError: err.message });
      return;
    }
    const pid = child.pid;
    if (pid) active.add(pid);
    const kill = (sig) => {
      if (!pid) return;
      if (posix) killGroup(pid, sig);
      else child.kill(sig);
    };
    let graceTimer = null;
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      active.delete(pid);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ stdout: out.value(), stderr: errOut.value(), timedOut, wallMs: (exitInfo ? exitInfo.at : Date.now()) - started, ...res });
    };
    timer = setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
      setTimeout(() => {
        kill('SIGKILL');
        // If even that didn't end it (it left the group), stop waiting.
        setTimeout(() => finish({ code: null, signal: 'SIGKILL' }), CLOSE_GRACE_MS).unref();
      }, 5000).unref();
    }, Math.min(timeoutMs, 2_147_000_000));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => out.add(d));
    child.stderr.on('data', (d) => errOut.add(d));
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    child.on('error', (err) => finish({ code: null, signal: null, spawnError: err.code === 'ENOENT' ? `command not found: ${cmd}` : err.message }));
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal, at: Date.now() };
      // The main process is done: stop anything it left running in its group
      // (background servers etc.), then give the pipes a moment to drain.
      kill('SIGKILL');
      graceTimer = setTimeout(() => finish({ code, signal }), CLOSE_GRACE_MS);
    });
    child.on('close', (code, signal) => finish(exitInfo ? { code: exitInfo.code, signal: exitInfo.signal } : { code, signal }));
  });
}
