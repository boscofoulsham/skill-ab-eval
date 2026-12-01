import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tmp(prefix = 'skill-ab-test-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

export function write(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return dir;
}

export const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures');
