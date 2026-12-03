// `skill-ab-eval init`: write an example skill-ab.yml and a small fixture.
import fs from 'node:fs';
import path from 'node:path';

export const CONFIG_TEMPLATE = `# skill-ab.yml: the tasks used to A/B test a skill.
# Each task runs N times without the skill (arm A) and N times with it (arm B),
# every time in a fresh copy of its fixture folder. The original is never touched.

# Seconds before an agent run is stopped (per task override: timeout).
timeout: 600

# Extra flags passed to the agent CLI on every run, e.g. a model or tool permissions.
# skill-ab-eval already passes: claude -p ... --output-format json --permission-mode acceptEdits
#                               codex exec --json --sandbox workspace-write ...
agent_args:
  claude: []
  # claude: ["--model", "sonnet", "--allowedTools", "Bash(node *)"]
  codex: []

tasks:
  - id: fix-bug
    prompt: |
      The tests in test.js fail. Fix the bug in sum.js so that \`node test.js\` passes.
      Don't change test.js.
    fixture: skill-ab-fixtures/calc
    graders:
      - type: command          # passes if the command exits 0 in the working copy
        run: node test.js
    dry_run:                   # only used by --dry-run's fake agent
      solve: sed -i.bak 's/let i = 1/let i = 0/' sum.js && rm sum.js.bak

  - id: changelog
    prompt: |
      Add a CHANGELOG.md with a "## 0.1.0" section that has one bullet point
      describing a fix to sum().
    fixture: skill-ab-fixtures/calc
    graders:
      - type: file_exists
        path: CHANGELOG.md
      - type: regex             # target: output (the agent's final message) or file:<path>
        target: file:CHANGELOG.md
        pattern: "^## 0\\\\.1\\\\.0"
        flags: m
    dry_run:
      solve: printf '# Changelog\\n\\n## 0.1.0\\n\\n- Fix sum() skipping the first value\\n' > CHANGELOG.md

  - id: answer
    prompt: Which function does sum.js export? Reply with only the function name.
    fixture: skill-ab-fixtures/calc
    graders:
      - type: regex
        target: output
        pattern: "^\\\\W*sum\\\\W*$"
        flags: im
    dry_run:
      solve: echo sum

  # An LLM judge, for things a script can't check. It runs the same agent CLI
  # with no tools, in an empty folder, and needs PASS or FAIL back.
  # - id: explain
  #   prompt: Explain in two sentences what sum.js does.
  #   fixture: skill-ab-fixtures/calc
  #   graders:
  #     - type: llm_judge
  #       rubric: The answer says sum.js adds up a list of numbers, in two sentences or fewer.
`;

const FIXTURE_FILES = {
  'package.json': '{\n  "name": "calc",\n  "private": true,\n  "type": "module"\n}\n',
  'sum.js': `// Adds up a list of numbers.
export function sum(values) {
  let total = 0;
  for (let i = 1; i < values.length; i++) {
    total += values[i];
  }
  return total;
}
`,
  'test.js': `import { sum } from './sum.js';

const cases = [
  [[1, 2, 3], 6],
  [[5], 5],
  [[], 0],
];
let failed = 0;
for (const [input, want] of cases) {
  const got = sum(input);
  if (got !== want) {
    console.error(\`sum(\${JSON.stringify(input)}) = \${got}, want \${want}\`);
    failed++;
  }
}
if (failed) process.exit(1);
console.log('all tests pass');
`,
};

export function initProject(dir, { force = false } = {}) {
  const targets = [['skill-ab.yml', CONFIG_TEMPLATE], ...Object.entries(FIXTURE_FILES).map(([f, body]) => [path.join('skill-ab-fixtures', 'calc', f), body])];
  const existing = targets.filter(([rel]) => fs.existsSync(path.join(dir, rel))).map(([rel]) => rel);
  if (existing.length && !force) {
    return { ok: false, existing };
  }
  for (const [rel, body] of targets) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return { ok: true, written: targets.map(([rel]) => rel) };
}
