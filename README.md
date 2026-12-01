# skill-ab

Does this agent skill actually help? Run the same tasks with and without it in Claude Code or Codex, score the results, and get a comparison with honest stats and a README badge.

Agent skills (`SKILL.md` folders) and instruction files (`CLAUDE.md`, `AGENTS.md`) are easy to publish and hard to check. Over 360 GitHub repos tagged `agent-skills` have 1,000+ stars ([GitHub search](https://github.com/search?q=topic%3Aagent-skills+stars%3A%3E%3D1000&type=repositories), 1 Dec 2026), and most give you no way to see whether the skill changes anything. "How do I eval this?" keeps coming up: in [Ask HN: How are people doing AI evals these days?](https://news.ycombinator.com/item?id=47319587) people describe outputs that are "hard to measure", and in the thread on [exploiting agent benchmarks](https://news.ycombinator.com/item?id=47733217) the advice is to have "your own benchmark for your own application". skill-ab is a small version of that for one question: with or without this skill?

<!-- demo.gif: record with vhs demo.tape -->

```text
$ npx skill-ab run --skill ./my-skill --dry-run --n 10
DRY RUN (fake agent). 60 agent runs: 3 task(s) x 10 x 2 arms, agent claude, skill careful-coder

DRY RUN: fake agent, simulated numbers. Nothing here says anything about your skill.

skill-ab  agent: claude  skill: careful-coder (skill)  tasks: 3  runs per task per arm: 10

                          A: without skill              B: with skill
pass rate [95% CI]        16/30  53% [36%-70%]          23/30  77% [59%-88%]
errored (= fail above)    0                             0
median tokens             12,994                        9,504
mean cost                 $0.0140                       $0.0105
median wall time          0.1s                          0.1s

per task (pass/runs)      A                             B
  fix-bug                 6/10                          6/10
  changelog               4/10                          9/10
  answer                  6/10                          8/10

Verdict: No clear difference (Fisher exact p=0.103). The true change could be anywhere from -1 to +44 points.
Tokens: -27% median per run with the skill (descriptive only, not tested for significance).
Planning: to reliably detect 53% -> 77% you'd need about 65 runs per arm.

Badge:  ![skill-ab (dry run): +23 pts pass rate, -27% tokens, n=30/arm (not significant)](https://img.shields.io/badge/skill--ab%20%28dry%20run%29-%2B23%20pts%20pass%20rate%2C%20--27%25%20tokens%2C%20n%3D30%2Farm%20%28not%20significant%29-lightgrey)
Wrote:  skill-ab-results/20261201-144528/{results.json,report.md,badge.md}
```

That output is from `--dry-run`, which uses a built-in fake agent. The numbers are simulated. Note the verdict: a +23 point gap over 30 runs per arm isn't enough to call, and the badge stays grey. A real run looks the same with real numbers.

## Quickstart

Needs Node 18.17+. For real runs you also need [Claude Code](https://code.claude.com/docs/en/headless) or [Codex CLI](https://learn.chatgpt.com/docs/non-interactive-mode) installed and logged in.

```sh
mkdir skill-test && cd skill-test
npx skill-ab init                  # writes skill-ab.yml + a small example fixture

# any skill folder with a SKILL.md works; here's a toy one
mkdir my-skill && printf -- '---\nname: careful-coder\ndescription: Read the tests first.\n---\nRead the tests before changing code.\n' > my-skill/SKILL.md

npx skill-ab run --skill ./my-skill --dry-run          # no tokens spent
npx skill-ab run --skill ./my-skill --agent claude --n 5   # real runs, costs tokens
```

`--skill` takes a skill folder (has `SKILL.md`), a folder of skill folders, or a `CLAUDE.md` / `AGENTS.md` file. Then edit `skill-ab.yml` so the tasks are ones your skill is meant to help with.

## How it works

1. Before anything runs, skill-ab checks that the agent CLI is installed and that no fixture already contains the skill under test (same skill name, same `SKILL.md` content, or the instructions text already in a `CLAUDE.md`/`AGENTS.md`). If one does, arm A wouldn't be "without the skill", so it stops and says which file.
2. For each task and each repetition, it copies the task's fixture into a fresh temp folder of its own. Arm A gets the copy as-is. Arm B gets the same copy with the skill installed where the agent looks for it: `.claude/skills/<name>/` for Claude Code, `.agents/skills/<name>/` for Codex, or the instructions file as `CLAUDE.md` / `AGENTS.md` (added to the end if the fixture already has one).
3. It runs the agent headless in that folder: `claude -p "<prompt>" --output-format json --permission-mode acceptEdits --no-session-persistence`, or `codex exec --json --sandbox workspace-write --skip-git-repo-check --ephemeral "<prompt>"`. Runs go in batches (`--concurrency`, default 1) where every batch is a single arm, in a seeded random order, so an arm A agent never runs next to a live arm B copy.
4. The skill is taken out of arm B's copy again, then graders score the result, so graders see the same files in both arms. A run passes only if all of its graders pass.
5. Tokens and cost come from the agent's JSON output (Claude Code reports cost; Codex reports tokens only). Wall time is measured by skill-ab.
6. The original fixture is fingerprinted before and after. If it changed, the results are saved but marked invalid and the command exits 1. Temp copies are deleted at the end, and on Ctrl+C, unless you pass `--keep-workdirs`.

### Tasks (`skill-ab.yml`)

```yaml
timeout: 600                 # seconds per agent run
agent_args:                  # extra flags for every run
  claude: ["--model", "sonnet", "--allowedTools", "Bash(node *)"]
  codex: []
tasks:
  - id: fix-bug
    prompt: Fix the bug in sum.js so that `node test.js` passes.
    fixture: skill-ab-fixtures/calc     # copied fresh for every run
    graders:
      - type: command                   # exit code 0 = pass
        run: node test.js
      - type: regex                     # on the final message, or file:<path>
        target: output
        pattern: "fixed"
        flags: i
      - type: file_exists
        path: CHANGELOG.md
      - type: llm_judge                 # optional; same agent CLI, no tools, empty folder
        rubric: The explanation names the off-by-one error.
```

The LLM judge runs in its own empty temp folder, with no tools for Claude and a read-only sandbox for Codex. It must answer PASS or FAIL; anything else marks the run as an error. It uses the agent CLI's default model and your user-level config, not `agent_args`.

### Stats

- A run where the agent or a grader errored (auth error, crash, cut-off output, judge with no PASS/FAIL) counts as a **fail** in the headline numbers, because a skill can cause errors too. Error counts are shown separately.
- Pass rate per arm with a 95% Wilson interval.
- Difference in pass rate (B minus A, in percentage points) with a 95% Newcombe interval.
- Two-sided Fisher exact test on pass/fail counts pooled across tasks. A p-value at exactly 0.05 is not counted as significant.
- When there are errors, the comparison is also done with errored runs left out. "Better" or "worse" is only claimed when both readings agree; otherwise it says the result is inconclusive because of errors.
- If the result isn't significant and the smaller arm has fewer than 10 runs, the verdict is "too small to tell". With 10+ runs per arm, if both arms pass (or fail) everything, it says the tasks can't show a difference.
- When nothing is significant, it prints roughly how many runs per arm you'd need to detect the observed change.
- Token change is the change in median tokens per run. It's descriptive and not tested.
- A timeout isn't an error: graders still look at what the agent left behind, which usually means a fail.

The badge is green only for a significant improvement, red for a significant drop, and grey otherwise, with "(not significant)", "(too few runs)" or "(inconclusive: errors)" in the text. It shows how many runs errored. Dry-run badges say "dry run".

### Outputs

Every run writes `results.json` (every run with grader details), `report.md` and `badge.md` (Markdown and the shields.io URL) to `skill-ab-results/<timestamp>/`. `--out <dir>` picks the folder and refuses a non-empty one unless you pass `--force`. `npx skill-ab report results.json` prints the table again. It recomputes everything from the run records, and warns and exits 1 if the stored summary doesn't match them (for example, if the file was edited).

## How this differs from other skill eval tools

I read the READMEs of three of the bigger ones (1 Dec 2026):

- [NVIDIA/SkillEvaluator](https://github.com/NVIDIA/SkillEvaluator) (Python) does static checks of a skill plus a live with/without comparison, run in Docker by default. Its README doesn't mention confidence intervals or significance tests.
- [microsoft/waza](https://github.com/microsoft/waza) (Go) has a `--baseline` flag that runs each task with and without the skill and computes an improvement score, plus many grader types and a dashboard. Its default executor is the Copilot SDK. No intervals or tests mentioned.
- [mgechev/skillgrade](https://github.com/mgechev/skillgrade) is "unit tests" for skills: run trials, compare the pass rate to a threshold. Supports many agents. Its README doesn't describe a without-skill baseline.

I haven't looked closely at [benchflow-ai/skillsbench](https://github.com/benchflow-ai/skillsbench) or [darkrishabh/agent-skills-eval](https://github.com/darkrishabh/agent-skills-eval).

What skill-ab does differently: the A/B comparison is the whole tool and runs from one `npx` command against the Claude Code and Codex CLIs you already have; the stats say "too small to tell" when they should; and it gives you a badge that can't turn grey results green. What it doesn't have that those do: Docker sandboxing, static checks of `SKILL.md`, transcript or tool-call graders, other agents, a UI.

## Limits

- **The README numbers come from `--dry-run`.** For Claude Code, the exact flags skill-ab passes were run against Claude Code 2.1.333 (it accepts them), and the output parser was checked against a real `claude -p --output-format json` result (from a logged-out run, saved in `test/fixtures/`) and the [SDK result type docs](https://code.claude.com/docs/en/agent-sdk/typescript). A full logged-in run with real token spend wasn't done while building this.
- **Codex support is built from the docs only.** The `codex exec --json` event format follows [the non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode) and its sample output; it hasn't been run against a live Codex. The [skills docs](https://learn.chatgpt.com/docs/build-skills) list `.agents/skills` but don't say whether `codex exec` loads them. Codex doesn't report cost, and skill-ab counts tokens as `input_tokens + output_tokens` (assuming cached tokens are part of input, as in OpenAI's usage format).
- **Arm A is not a blank agent.** Your user-level setup loads in both arms: `~/.claude/CLAUDE.md`, `~/.claude/skills`, plugins, skills synced from claude.ai, `~/.codex/AGENTS.md`. That's fair for an A/B, but if the skill under test is also installed for your user, arm A has it too. skill-ab warns when it finds the same skill (by name or content) in `~/.claude/skills`, `~/.agents/skills` or `~/.codex/skills`, or the instructions text in `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md`. It doesn't check plugins or claude.ai-synced skills.
- **Not a sandbox.** Each run works in a temp copy, but the agent runs as you. Claude gets `acceptEdits` by default, so shell commands are denied unless you allow them in `agent_args`. Codex uses its `workspace-write` sandbox. If you allow more, the agent can do more.
- **Stats have limits too.** Results describe these tasks with this agent and model, nothing wider. Runs are pooled across tasks (fine for the balanced design here, conservative if tasks differ a lot in difficulty). Runs aren't perfectly independent (prompt caching, rate limits, model updates). LLM judges add their own noise. Token changes aren't tested for significance.
- **Runs can see each other's folders.** Every run has its own temp folder and batches are single-arm, so arm A never runs while an arm B copy has the skill in it. But an agent that goes looking can still read other arm A/B copies from the same batch, and with `--keep-workdirs` the kept copies stay readable (the skill is removed from them before grading). A Codex judge (read-only sandbox) could also read live copies.
- Batches wait for their slowest run, so `--concurrency` speeds things up less than you might expect.
- Only the last 20 MB of an agent's output is kept; the result is at the end, so that's normally enough.
- Fixture and skill symlinks that point outside their folder are skipped, with a warning.
- Task prompts can't start with `-` (the agent CLIs would read it as a flag).
- Tested on Linux and macOS. Windows is untested (graders run through the system shell, and timeouts kill a POSIX process group).

## Licence

MIT. See [LICENSE](LICENSE).
