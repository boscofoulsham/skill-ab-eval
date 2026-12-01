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
pass rate [95% CI]        11/30  37% [22%-54%]          24/30  80% [63%-90%]
errors (left out)         0                             0
median tokens             12,634                        10,065
mean cost                 $0.0138                       $0.0108
median wall time          0.1s                          0.1s

per task (pass/graded)    A                             B
  fix-bug                 5/10                          6/10
  changelog               4/10                          9/10
  answer                  2/10                          9/10

Verdict: With the skill the pass rate is higher by +43 points (95% CI +18 to +61), Fisher exact p=0.001.
Tokens: -20% median per run with the skill (descriptive only, not tested for significance).

Badge:  ![skill-ab (dry run): +43 pts pass rate, -20% tokens, n=30/arm](https://img.shields.io/badge/skill--ab%20%28dry%20run%29-%2B43%20pts%20pass%20rate%2C%20--20%25%20tokens%2C%20n%3D30%2Farm-brightgreen)
Wrote:  skill-ab-results/20261201-133644/{results.json,report.md,badge.md}
```

That output is from `--dry-run`, which uses a built-in fake agent. The numbers are simulated. A real run looks the same with real numbers.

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

1. For each task and each repetition, skill-ab copies the task's fixture folder into a fresh temp folder. Arm A gets the copy as-is. Arm B gets the same copy with the skill installed where the agent looks for it: `.claude/skills/<name>/` for Claude Code, `.agents/skills/<name>/` for Codex, or the instructions file as `CLAUDE.md` / `AGENTS.md` (added to the end if the fixture already has one).
2. It runs the agent headless in that folder: `claude -p "<prompt>" --output-format json --permission-mode acceptEdits --no-session-persistence`, or `codex exec --json --sandbox workspace-write --skip-git-repo-check --ephemeral "<prompt>"`. Arms are interleaved in a seeded random order.
3. Graders score the result. A run passes only if all of its graders pass.
4. Tokens, cost and wall time come from the agent's own JSON output (Claude Code reports cost; Codex reports tokens only).
5. The original fixture is fingerprinted before and after. If it changed, the run fails loudly. Temp copies are deleted unless you pass `--keep-workdirs`.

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

The LLM judge runs in its own empty folder so the skill under test can't sway the grading. It must answer PASS or FAIL; anything else marks the run as an error.

### Stats

- Pass rate per arm with a 95% Wilson interval.
- Difference in pass rate (B minus A, in percentage points) with a 95% Newcombe interval.
- Two-sided Fisher exact test on pass/fail counts pooled across tasks.
- If p >= 0.05 and the smaller arm has fewer than 10 graded runs, the verdict is "too small to tell". If both arms pass (or fail) everything, it says the tasks can't show a difference.
- When nothing is significant, it prints roughly how many runs per arm you'd need to detect the observed change.
- Token change is the change in median tokens per run. It's descriptive and not tested.
- Runs where the agent itself failed (auth error, crash, unreadable output) are left out and listed. A timeout counts as a fail.

The badge is green only for a significant improvement, red for a significant drop, grey otherwise with "(not significant)" or "(too few runs)" in the text. Dry-run badges say "dry run".

### Outputs

Every run writes `results.json` (every run with grader details), `report.md` and `badge.md` (Markdown and the shields.io URL) to `skill-ab-results/<timestamp>/`. `--out <dir>` picks the folder and refuses a non-empty one unless you pass `--force`. `npx skill-ab report results.json` prints the table again.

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
- **Arm A is not a blank agent.** Your user-level setup loads in both arms: `~/.claude/CLAUDE.md`, `~/.claude/skills`, plugins, skills synced from claude.ai, `~/.codex/AGENTS.md`. That's fair for an A/B, but if the skill under test is also installed for your user, arm A has it too. skill-ab warns when it finds a same-named skill in `~/.claude/skills` or `~/.agents/skills`; it doesn't check the other places.
- **Not a sandbox.** Each run works in a temp copy, but the agent runs as you. Claude gets `acceptEdits` by default, so shell commands are denied unless you allow them in `agent_args`. Codex uses its `workspace-write` sandbox. If you allow more, the agent can do more.
- **Stats have limits too.** Results describe these tasks with this agent and model, nothing wider. Runs are pooled across tasks (fine for the balanced design here, conservative if tasks differ a lot in difficulty). Runs aren't perfectly independent (prompt caching, rate limits, model updates). LLM judges add their own noise. Token changes aren't tested for significance.
- Fixture symlinks that point outside the fixture are skipped, with a warning.
- Task prompts can't start with `-` (the agent CLIs would read it as a flag).
- Tested on Linux and macOS. Windows is untested (graders run through the system shell, and timeouts kill a POSIX process group).

## Licence

MIT. See [LICENSE](LICENSE).
