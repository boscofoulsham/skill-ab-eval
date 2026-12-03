// Copy a task's fixture into a throwaway directory, and fingerprint it so we
// can prove afterwards that the original was never touched.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

// Recursively copy src into dest (dest must not exist yet).
// Symlinks are recreated only when they point inside the fixture. A link that
// points outside would let the agent write through it to a real file, so it
// is skipped and reported instead.
export function copyFixture(src, dest) {
  const root = fs.realpathSync(src);
  const skipped = [];
  const walk = (from, to) => {
    const st = fs.lstatSync(from);
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(from);
      const resolved = path.resolve(path.dirname(from), target);
      let real;
      try {
        real = fs.realpathSync(resolved);
      } catch {
        real = resolved;
      }
      const inside = real === root || real.startsWith(root + path.sep);
      if (inside && !path.isAbsolute(target)) {
        fs.symlinkSync(target, to);
      } else {
        skipped.push(path.relative(root, from));
      }
      return;
    }
    if (st.isDirectory()) {
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) walk(path.join(from, name), path.join(to, name));
      return;
    }
    if (st.isFile()) {
      fs.copyFileSync(from, to);
      fs.chmodSync(to, st.mode & 0o777);
    }
    // sockets, fifos, devices: ignored on purpose
  };
  if (fs.existsSync(dest)) throw new Error(`refusing to copy fixture into existing path ${dest}`);
  walk(root, dest);
  return { skipped };
}

// Hash of every path, type, mode and file content under dir. Changes if
// anything in the fixture is added, removed, edited or chmod-ed.
export function fingerprint(dir) {
  const h = crypto.createHash('sha256');
  // Resolve first: if the fixture path is itself a symlink, hash what it
  // points to, not the link.
  const root = fs.realpathSync(dir);
  const walk = (p) => {
    const st = fs.lstatSync(p);
    const rel = path.relative(root, p).split(path.sep).join('/');
    if (st.isSymbolicLink()) {
      h.update(`L\0${rel}\0${fs.readlinkSync(p)}\0`);
    } else if (st.isDirectory()) {
      h.update(`D\0${rel}\0`);
      for (const name of fs.readdirSync(p).sort()) walk(path.join(p, name));
    } else if (st.isFile()) {
      h.update(`F\0${rel}\0${st.mode & 0o777}\0`);
      h.update(fs.readFileSync(p));
      h.update('\0');
    }
  };
  walk(root);
  return h.digest('hex');
}

// Every temp folder skill-ab makes is tracked, so an interrupted run (Ctrl+C)
// can still remove them.
const liveTempDirs = new Set();
const keptDirs = [];

export function makeTempRoot(prefix = 'skill-ab-') {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  liveTempDirs.add(dir);
  return dir;
}

// Stop tracking a temp folder that is being kept on purpose (--keep-workdirs).
export function keepTempDir(dir) {
  if (liveTempDirs.delete(dir)) keptDirs.push(dir);
}

export function keptTempDirs() {
  return [...keptDirs];
}

// On an interrupted --keep-workdirs run: keep every run folder still in use
// (judge folders hold nothing worth keeping, so remove those). Returns the
// folders kept.
export function keepLiveTempDirs() {
  const kept = [];
  for (const dir of [...liveTempDirs]) {
    if (path.basename(dir).startsWith('skill-ab-judge-')) {
      try {
        removeDir(dir);
      } catch {
        /* best effort */
      }
    } else {
      keepTempDir(dir);
      kept.push(dir);
    }
  }
  return kept;
}

export function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  liveTempDirs.delete(dir);
}

export function cleanupTempDirs() {
  for (const dir of [...liveTempDirs]) {
    try {
      removeDir(dir);
    } catch {
      /* best effort */
    }
  }
}
