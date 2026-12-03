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

// Variables that tell git which repository, index or object store to use
// instead of finding the one around the current directory. Taken from
// `git rev-parse --local-env-vars` (the list git itself clears before working
// in another repo, e.g. a submodule; https://git-scm.com/docs/git-rev-parse),
// plus GIT_NAMESPACE and GIT_QUARANTINE_PATH (set for pre-receive hooks).
// git exports GIT_DIR and friends to hooks, so skill-ab-eval started from a
// hook would otherwise send every run's git commands to the user's repo.
export const REPO_GIT_ENV = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_QUARANTINE_PATH',
];

// A copy of env without REPO_GIT_ENV (and the GIT_CONFIG_KEY_<n> /
// GIT_CONFIG_VALUE_<n> pairs that go with GIT_CONFIG_COUNT). Used for
// skill-ab-eval's own git commands and for every agent, judge and grader, so
// git in a run's folder always means the copy's own repo (or none).
export function withoutRepoGitEnv(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) {
    if (REPO_GIT_ENV.includes(k) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete out[k];
  }
  return out;
}

const gitEnv = () => withoutRepoGitEnv(process.env);

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' });
  if (r.error) throw new Error(r.error.code === 'ENOENT' ? 'git is not on your PATH' : r.error.message);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || '').trim().split(/\r?\n/).pop()}`);
  return r.stdout.trim();
}

export class GitCopyError extends Error {}

// Make `gitDest` (the copy's .git) a standalone repository with the same
// refs, HEAD, index and config as the worktree/submodule at `workTree`.
// `git clone --mirror --no-hardlinks` copies every object file (no hard
// links: an agent that chmods and rewrites an object file in its copy would
// otherwise corrupt the same file in the user's repo) and sets up no
// alternates, so nothing the agent does in the copy reaches the original.
// The cost is one full copy of the objects per run.
// https://git-scm.com/docs/git-clone (--local, --no-hardlinks, --mirror)
export function detachGitCopy(workTree, gitDest) {
  try {
    const gitDir = git(['rev-parse', '--path-format=absolute', '--git-dir'], workTree);
    const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], workTree);
    git(['clone', '--quiet', '--mirror', '--no-hardlinks', '--', workTree, gitDest], workTree);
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
      `${workTree} is a git worktree or submodule (its .git file points outside the fixture), and skill-ab-eval couldn't make a standalone copy of it: ${err.message}. ` +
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
//
// In a copied `.git` folder, `worktrees/<id>/gitdir` names a linked worktree
// by path, and `git worktree repair` / `remove` act on whatever it names
// (https://git-scm.com/docs/gitrepository-layout, "worktrees/<id>/gitdir").
// So a link to a worktree outside the fixture is left out of the copy (the
// copy then simply has no such worktree), and a link to one inside the
// fixture is pointed at the copy of that worktree.
export function copyFixture(src, dest) {
  const root = fs.realpathSync(src);
  const destRoot = path.resolve(dest);
  const skipped = [];
  const gitDetached = [];
  const worktreeLinksDropped = [];
  const inside = (p) => p === root || p.startsWith(root + path.sep);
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
      const link = worktreeLink(from);
      if (link && !inside(link.target)) {
        worktreeLinksDropped.push({ admin: path.relative(root, from).split(path.sep).join('/'), worktree: link.target });
        return;
      }
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) walk(path.join(from, name), path.join(to, name));
      if (link && link.absolute) {
        fs.writeFileSync(path.join(to, 'gitdir'), `${path.join(destRoot, path.relative(root, link.target))}\n`);
      }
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
  return { skipped, gitDetached, worktreeLinksDropped };
}

// If dir is a linked worktree's admin folder inside a git dir
// (<gitdir>/worktrees/<id>, holding a `gitdir` file), returns where that file
// points ({ target: the worktree's .git file, absolute }), else null. git
// writes an absolute path, or one relative to the admin folder when
// worktree.useRelativePaths is set.
function worktreeLink(dir) {
  const parent = path.dirname(dir);
  if (path.basename(parent) !== 'worktrees' || !fs.existsSync(path.join(path.dirname(parent), 'HEAD'))) return null;
  let text;
  try {
    text = fs.readFileSync(path.join(dir, 'gitdir'), 'utf8').trim();
  } catch {
    return null;
  }
  if (!text) return null;
  return { target: resolveReal(path.resolve(dir, text)), absolute: path.isAbsolute(text) };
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
