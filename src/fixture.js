// Copy a task's fixture into a throwaway directory, and fingerprint it so we
// can prove afterwards that the original was never touched.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

// A `.git` FILE (not folder) is a pointer: "gitdir: <path>". Git worktrees
// (`git worktree add`, `claude --worktree`) and submodule checkouts use it.
// https://git-scm.com/docs/gitrepository-layout ("a text file containing
// gitdir: <path>"). Copied as-is, every throwaway copy would share HEAD,
// index and branches with the user's real repo: a run's `git commit` would
// move a real branch, and arm A could read arm B's commits. So a pointer to
// a folder outside the fixture is replaced, in the copy, by a standalone repo.
export function readGitPointer(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const m = text.match(/^gitdir:\s*(.+?)\s*$/m);
  return m ? m[1] : null;
}

// Environment for the git commands below, without variables that would point
// git at some other repository than the one we name.
function gitEnv() {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[k];
  return env;
}

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' });
  if (r.error) throw new Error(r.error.code === 'ENOENT' ? 'git is not on your PATH' : r.error.message);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || '').trim().split(/\r?\n/).pop()}`);
  return r.stdout.trim();
}

export class GitCopyError extends Error {}

// Make `gitDest` (the copy's .git) a standalone repository with the same
// refs, HEAD, index and config as the worktree/submodule at `workTree`.
// `git clone --mirror` from a local path copies or hard-links the object
// files (git never edits an object file in place, so a hard link can't carry
// a write back) and sets up no alternates, so nothing the agent does in the
// copy reaches the original. https://git-scm.com/docs/git-clone (--local, --mirror)
export function detachGitCopy(workTree, gitDest) {
  try {
    const gitDir = git(['rev-parse', '--path-format=absolute', '--git-dir'], workTree);
    const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], workTree);
    git(['clone', '--quiet', '--mirror', '--', workTree, gitDest], workTree);
    // The repo's own config (user.name, hooks, remotes), as a plain `.git`
    // folder copy would have it, minus anything tying it to the original.
    fs.copyFileSync(path.join(commonDir, 'config'), path.join(gitDest, 'config'));
    // --file: edit the file directly (a submodule's config has a relative
    // core.worktree that would make `git --git-dir` fail before editing).
    const cfg = path.join(gitDest, 'config');
    spawnSync('git', ['config', '--file', cfg, '--unset-all', 'core.worktree'], { env: gitEnv() });
    git(['config', '--file', cfg, 'core.bare', 'false'], workTree);
    // This worktree's HEAD (branch or detached commit) and index (staged changes).
    fs.copyFileSync(path.join(gitDir, 'HEAD'), path.join(gitDest, 'HEAD'));
    if (fs.existsSync(path.join(gitDir, 'index'))) fs.copyFileSync(path.join(gitDir, 'index'), path.join(gitDest, 'index'));
    const exclude = path.join(commonDir, 'info', 'exclude');
    if (fs.existsSync(exclude)) {
      fs.mkdirSync(path.join(gitDest, 'info'), { recursive: true });
      fs.copyFileSync(exclude, path.join(gitDest, 'info', 'exclude'));
    }
  } catch (err) {
    fs.rmSync(gitDest, { recursive: true, force: true });
    throw new GitCopyError(
      `${workTree} is a git worktree or submodule (its .git file points outside the fixture), and skill-ab couldn't make a standalone copy of it: ${err.message}. ` +
        'Use a plain clone (with a .git folder) as the fixture instead.',
    );
  }
}

// `.git` files in a fixture whose gitdir is outside it: [{ file, gitdir }].
export function outsideGitPointers(dir) {
  const root = fs.realpathSync(dir);
  const found = [];
  const walk = (p, depth) => {
    if (depth > 20) return;
    let entries;
    try {
      entries = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(p, e.name);
      if (e.isDirectory()) {
        if (e.name !== '.git' && e.name !== 'node_modules') walk(full, depth + 1);
      } else if (e.isFile() && e.name === '.git') {
        const ptr = readGitPointer(full);
        if (ptr === null) continue;
        const target = resolveReal(path.resolve(p, ptr));
        if (!(target === root || target.startsWith(root + path.sep))) found.push({ file: full, gitdir: target });
      }
    }
  };
  walk(root, 0);
  return found;
}

function resolveReal(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

// Recursively copy src into dest (dest must not exist yet).
// A `.git` file pointing outside the fixture (worktree, submodule) becomes a
// standalone repo in the copy; see detachGitCopy.
// Symlinks are recreated only when they point inside the fixture. A link that
// points outside would let the agent write through it to a real file, so it
// is skipped and reported instead.
export function copyFixture(src, dest) {
  const root = fs.realpathSync(src);
  const skipped = [];
  const gitDetached = [];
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
    if (st.isFile() && path.basename(from) === '.git') {
      const ptr = readGitPointer(from);
      if (ptr !== null) {
        const target = resolveReal(path.resolve(path.dirname(from), ptr));
        if (target === root || target.startsWith(root + path.sep)) {
          // Points inside the fixture (e.g. a submodule whose repo lives in
          // the superproject's .git/modules): keep it relative so the copy
          // points at the copy, not the original.
          fs.writeFileSync(to, `gitdir: ${path.relative(path.dirname(from), target).split(path.sep).join('/')}\n`);
        } else {
          detachGitCopy(path.dirname(from), to);
          gitDetached.push(path.relative(root, from) || '.git');
        }
        return;
      }
    }
    if (st.isFile()) {
      fs.copyFileSync(from, to);
      fs.chmodSync(to, st.mode & 0o777);
    }
    // sockets, fifos, devices: ignored on purpose
  };
  if (fs.existsSync(dest)) throw new Error(`refusing to copy fixture into existing path ${dest}`);
  walk(root, dest);
  return { skipped, gitDetached };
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
