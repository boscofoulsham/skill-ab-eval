# skill-ab-eval

Does this agent skill actually help? Run the same tasks with and without it in Claude Code or Codex, score the results, and get a comparison with honest stats and a README badge.

Agent skills (`SKILL.md` folders) and instruction files (`CLAUDE.md`, `AGENTS.md`) are easy to publish and hard to check. Over 360 GitHub repos tagged `agent-skills` have 1,000+ stars ([GitHub search](https://github.com/search?q=topic%3Aagent-skills+stars%3A%3E%3D1000&type=repositories), 1 Dec 2026), and most give you no way to see whether the skill changes anything. "How do I eval this?" keeps coming up: in [Ask HN: How are people doing AI evals these days?](https://news.ycombinator.com/item?id=47319587) people describe outputs that are "hard to measure", and in the thread on [exploiting agent benchmarks](https://news.ycombinator.com/item?id=47733217) the advice is to have "your own benchmark for your own application". skill-ab-eval is a small version of that for one question: with or without this skill?

**Want to try it?** Follow the [Quick start](#quick-start-about-5-minutes). It takes about 5 minutes and the first run costs nothing.

<!-- demo.gif: record with vhs demo.tape -->

```text
$ npx skill-ab-eval run --skill ./my-skill --dry-run --n 10
DRY RUN (fake agent). 60 agent runs: 3 task(s) x 10 x 2 arms, agent claude, skill careful-coder, seed 63649505 (pass --seed 63649505 to repeat this run order)

DRY RUN: fake agent, simulated numbers. Nothing here says anything about your skill.

skill-ab-eval  agent: claude  skill: careful-coder (skill)  tasks: 3  runs per task per arm: 10  seed: 63649505

                          A: without skill              B: with skill
pass rate [95% CI]        12/30  40% [25%-58%]          23/30  77% [59%-88%]
errored (= fail above)    0                             0
median tokens             13,510                        9,587
mean cost                 $0.0144                       $0.0105
median wall time          0.2s                          0.2s

per task (pass/runs)      A                             B
  fix-bug                 4/10                          6/10
  changelog               2/10                          10/10
  answer                  6/10                          7/10

Verdict: With the skill the pass rate is higher by 37 points (95% CI +12 to +56 points), Fisher exact p=0.008.
Tokens: -29% median tokens per run with the skill, over every run that reported tokens (errored runs included). Descriptive only, not tested for significance.

Badge:  ![skill-ab-eval (dry run): +37 pts pass rate, -29% tokens, n=30/arm](https://img.shields.io/badge/skill--ab--eval%20%28dry%20run%29-%2B37%20pts%20pass%20rate%2C%20--29%25%20tokens%2C%20n%3D30%2Farm-brightgreen)
Wrote:  skill-ab-results/20261203-103829/{results.json,report.md,badge.md}
```

That output is from `--dry-run`, which uses a built-in fake agent. The numbers are simulated: the fake agent is set to pass more often with the skill. The seed is random each time and printed, so `--seed 63649505` gives this exact run again; other seeds give other numbers, and some of them land on "No clear difference" with a grey badge. A real run looks the same with real numbers.

## Quick start (about 5 minutes)

You need: Node 22 or newer, and a terminal. The first run costs nothing. For a real run you also need [Claude Code](https://code.claude.com/docs/en/headless) installed and logged in (or `ANTHROPIC_API_KEY` set, with a key from [console.anthropic.com](https://console.anthropic.com)). [Codex CLI](https://learn.chatgpt.com/docs/non-interactive-mode) works too.

### 1. Check Node

```sh
node -v
```

It should print `v22` or higher.

### 2. Make a test folder and write the example tasks

```sh
mkdir skill-test && cd skill-test
npx skill-ab-eval init
```

This writes `skill-ab.yml` (three small tasks) and a tiny example project in `skill-ab-fixtures/calc`.

### 3. Make a toy skill to test

Any folder with a `SKILL.md` works. Here is a small one:

```sh
mkdir my-skill && printf -- '---\nname: careful-coder\ndescription: Read the tests first.\n---\nRead the tests before changing code.\n' > my-skill/SKILL.md
```

### 4. Try it with no cost

```sh
npx skill-ab-eval run --skill ./my-skill --dry-run --n 5
```

`--dry-run` uses a built-in fake agent. No tokens are spent and the numbers are simulated, so they say nothing about your skill. You should see a line per run, then a table with pass rates, a verdict and a badge. The results are written to `skill-ab-results/<timestamp>/` as `results.json`, `report.md` and `badge.md`.

### 5. Log in to your agent (real runs only)

Check that Claude Code is installed and logged in:

```sh
claude auth status
```

If it is not, run `claude auth login`. Or use an API key instead:

```sh
export ANTHROPIC_API_KEY=YOUR-API-KEY
```

### 6. Run it for real

Start small. One task, one run per arm, so two agent sessions:

```sh
npx skill-ab-eval run --skill ./my-skill --agent claude --tasks answer --n 1
```

You get the same table as the dry run, without the DRY RUN lines, using real numbers. With `--n 1` the result is far too small to mean anything. It only checks that everything is wired up. When you are happy, run the full set (3 tasks x 5 runs x 2 arms = 30 sessions, and this costs tokens):

```sh
npx skill-ab-eval run --skill ./my-skill --agent claude --n 5
```

Then edit `skill-ab.yml` so the tasks are ones your skill is meant to help with. `--skill` also takes a folder of skill folders, or a `CLAUDE.md` / `AGENTS.md` file. Installed globally (`npm i -g skill-ab-eval`), the command is also available as `skill-ab`.

### If something goes wrong

| What you see | Fix |
| --- | --- |
| `config not found: skill-ab.yml` | Run `npx skill-ab-eval init` in the folder you are in, or pass `--config <file>`. |
| `--skill path not found` | Check the path. It should be a folder with a `SKILL.md`, or a `CLAUDE.md` / `AGENTS.md` file. |
| `--skill <path> is required` | Add `--skill ./my-skill` to the command. |
| `` `claude` is not logged in `` | Run `claude auth login`, or set `ANTHROPIC_API_KEY`. No runs were started, so nothing was spent. |
| `` `claude` is not on your PATH `` | Install Claude Code, pass `--agent-bin <path>`, or use `--agent codex`. |
| Node errors, or `npx` fails on syntax | Check `node -v`. It must be 22 or newer. |
| `already has files in it; pass --force` | Pick a new `--out` folder, or add `--force`. |
| `Not overwriting existing file(s)` from `init` | The files are already there. Use `npx skill-ab-eval init --force` to replace them. |

## How it works

1. Before anything runs, skill-ab-eval checks that the agent CLI is installed and logged in (`claude auth status` / `codex login status`, which don't call the model), and that no fixture already contains the skill under test. It looks for the same skill name or `SKILL.md` content, and for the instructions text (or a skill's `SKILL.md` body) in anything Claude Code or Codex loads as instructions: `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENTS.override.md` at any depth, `.claude/rules/**/*.md` (symlinked folders included), and files pulled in by `@path` imports (followed up to four hops, as [Claude Code does](https://code.claude.com/docs/en/memory)). Legacy command files (`.claude/commands/**/*.md`) count as skills, because [Claude Code loads them as skills](https://code.claude.com/docs/en/skills) and can invoke them on its own: a command with the skill's name (`a/b.md` is `/a:b`) or its body is caught, and so is a `SKILL.md` with the skill's body under another name. If it finds one, arm A wouldn't be "without the skill", so it stops and says which file. A `SKILL.md` or command under another name that is 80%+ similar to the skill (an older, slightly edited copy) gets a warning instead, because similarity is a guess.
2. For each task and each repetition, it copies the task's fixture into a fresh temp folder of its own. Arm A gets the copy as-is. Arm B gets the same copy with the skill installed where the agent looks for it: `.claude/skills/<name>/` for Claude Code, `.agents/skills/<name>/` for Codex, or the instructions file as `CLAUDE.md` / `AGENTS.md` (added to the end if the fixture already has one; for Codex, added to `AGENTS.override.md` if the fixture has one, since [Codex reads that instead](https://learn.chatgpt.com/docs/agent-configuration/agents-md.md)). If the fixture is a git worktree or submodule checkout (its `.git` is a file pointing to a repo elsewhere), each copy gets a standalone repo with the same branches, HEAD, staged changes and config, so a run's `git commit` can't move your real branches and arm A can't see arm B's commits. Git variables that point at another repo (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the rest of [`git rev-parse --local-env-vars`](https://git-scm.com/docs/git-rev-parse)) are cleared for agents, judges and graders, so git inside a copy always means the copy's own repo, even when skill-ab-eval is started from a git hook.
3. It runs the agent headless in that folder: `claude -p "<prompt>" --output-format json --permission-mode acceptEdits --no-session-persistence`, or `codex exec --json --sandbox workspace-write --skip-git-repo-check --ephemeral "<prompt>"`. Runs go in batches (`--concurrency`, default 1) where every batch is a single arm, so an arm A agent never runs next to a live arm B copy. Batches come in A/B pairs in ABBA order (AB, BA, AB, ...; which comes first is picked by the seed), so drift over time (rate limits, a model change, a cold cache) hits both arms about equally. When each arm has 10+ runs, the batch size is capped so there are at least 10 pairs, and skill-ab-eval says when it lowers `--concurrency`.
4. The skill is taken out of arm B's copy again, then graders score the result, so graders see the same files in both arms. For an instructions file, only the block skill-ab-eval added is taken out; the agent's own edits to that file stay, as they would in arm A. A run passes only if all of its graders pass.
5. Tokens and cost come from the agent's JSON output (Claude Code reports cost; Codex reports tokens only). Wall time is measured by skill-ab-eval. All three are taken over every run that reported them, errored runs included (an error after 500k tokens still cost 500k tokens).
6. The original fixture is fingerprinted before and after. If it changed, the results are saved but marked invalid and the command exits 1. Temp copies are deleted at the end, and on Ctrl+C, SIGTERM or SIGHUP (terminal closed, SSH dropped), which also kill the running agents. With `--keep-workdirs` they're kept and every kept folder's path is printed.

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
- Token change is the change in median tokens per run, over every run that reported tokens (errored runs included). It's descriptive and not tested. It goes on the badge only when every run in both arms reported tokens; timeouts and crashes report none, and then the table shows how many runs the median covers (e.g. "13,510 (19/20 runs)"). With errored runs, it also goes on the badge only if the change over finished runs alone points the same way, so runs that died early can't show up as savings (and expensive errors can't hide a saving). When there are errored runs, the badge shows whichever of the two changes is closer to zero, so errors can't make a saving or a cost look bigger than the finished runs show.
- A timeout isn't an error: graders still look at what the agent left behind, which usually means a fail.
- With fewer than 10 A/B batch pairs (with the batch-size cap, that only happens when an arm has fewer than 10 runs), a significant result is not called better or worse: with few batches the arm is tangled up with time order, and runs in one batch aren't independent. The verdict says so and the badge stays grey.

The badge is green only for a significant improvement, red for a significant drop, and grey otherwise, with "(not significant)", "(too few runs)", "(too few batches)" or "(inconclusive: errors)" in the text. It shows how many runs errored. Dry-run badges say "dry run".

### Outputs

Every run writes `results.json` (every run with grader details), `report.md` and `badge.md` (Markdown and the shields.io URL) to `skill-ab-results/<timestamp>/`. `--out <dir>` picks the folder and refuses a non-empty one unless you pass `--force`. `npx skill-ab-eval report results.json` prints the table again. It recomputes everything from the run records, and warns and exits 1 if the stored summary doesn't match them (for example, if the file was edited).

## How this differs from other skill eval tools

I read the READMEs of three of the bigger ones (1 Dec 2026):

- [NVIDIA/SkillEvaluator](https://github.com/NVIDIA/SkillEvaluator) (Python) does static checks of a skill plus a live with/without comparison, run in Docker by default. Its README doesn't mention confidence intervals or significance tests.
- [microsoft/waza](https://github.com/microsoft/waza) (Go) has a `--baseline` flag that runs each task with and without the skill and computes an improvement score, plus many grader types and a dashboard. Its default executor is the Copilot SDK. No intervals or tests mentioned.
- [mgechev/skillgrade](https://github.com/mgechev/skillgrade) is "unit tests" for skills: run trials, compare the pass rate to a threshold. Supports many agents. Its README doesn't describe a without-skill baseline.

I haven't looked closely at [benchflow-ai/skillsbench](https://github.com/benchflow-ai/skillsbench) or [darkrishabh/agent-skills-eval](https://github.com/darkrishabh/agent-skills-eval).

What skill-ab-eval does differently: the A/B comparison is the whole tool and runs from one `npx` command against the Claude Code and Codex CLIs you already have; the stats say "too small to tell" when they should; and it gives you a badge that can't turn grey results green. What it doesn't have that those do: Docker sandboxing, static checks of `SKILL.md`, transcript or tool-call graders, other agents, a UI.

## Limits

- **The README numbers come from `--dry-run`.** For Claude Code, the exact flags skill-ab-eval passes were run against Claude Code 2.1.333 (it accepts them), and the output parser was checked against a real `claude -p --output-format json` result (from a logged-out run, saved in `test/fixtures/`) and the [SDK result type docs](https://code.claude.com/docs/en/agent-sdk/typescript). A full logged-in run with real token spend wasn't done while building this.
- **Codex support is built from the docs only.** The `codex exec --json` event format follows [the non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode) and its sample output; it hasn't been run against a live Codex. The [skills docs](https://learn.chatgpt.com/docs/build-skills) list `.agents/skills` but don't say whether `codex exec` loads them. Codex doesn't report cost, and skill-ab-eval counts tokens as `input_tokens + output_tokens` (assuming cached tokens are part of input, as in OpenAI's usage format).
- **Arm A is not a blank agent.** Your user-level setup loads in both arms: `~/.claude/CLAUDE.md`, `~/.claude/skills`, plugins, skills synced from claude.ai, `~/.codex/AGENTS.md`. That's fair for an A/B, but if the skill under test is also installed for your user, arm A has it too. skill-ab-eval warns when it finds the same skill (by name, content, or 80%+ similar content) in `~/.claude/skills`, `~/.agents/skills` or `~/.codex/skills`, or the instructions text or skill body in `~/.claude/CLAUDE.md`, `~/.claude/rules/**/*.md`, their `@path` imports, or `~/.codex/AGENTS.md`, and commands in `~/.claude/commands`. If `CLAUDE_CONFIG_DIR` or `CODEX_HOME` is set, it checks that folder too. It doesn't check plugins, claude.ai-synced skills, managed (organization) settings, or `--add-dir` folders.
- **Contamination checks are text matches.** Instructions count as present when their whole text (whitespace aside) appears in a loaded file; a paraphrase isn't caught. A skill's body counts as present when it appears whole in a `SKILL.md`, a command file or an instructions file (bodies under 20 characters are only matched by name or exact file). Near-copy detection compares 5-character shingles (Jaccard, 0.8 cut-off), only against `SKILL.md` and command files, and only warns. Path-scoped rules and `@` imports of files outside the project may not load in every session; skill-ab-eval checks them anyway, so it can refuse a fixture Claude would have run clean.
- **The login check** runs only for the `claude`/`codex` found on PATH; with `--agent-bin` (wrappers, stubs) it's skipped and a logged-out CLI shows up as errored runs instead. The Codex check follows [`codex login status` in the Codex source](https://github.com/openai/codex/blob/main/codex-rs/cli/src/login.rs) and hasn't been run against a live Codex; it lets the run go ahead if `CODEX_API_KEY` or `OPENAI_API_KEY` is set.
- **Not a sandbox.** Each run works in a temp copy, but the agent runs as you. Claude gets `acceptEdits` by default, so shell commands are denied unless you allow them in `agent_args`. Codex uses its `workspace-write` sandbox. If you allow more, the agent can do more.
- **Stats have limits too.** Results describe these tasks with this agent and model, nothing wider. Runs are pooled across tasks (fine for the balanced design here, conservative if tasks differ a lot in difficulty). Runs aren't perfectly independent (prompt caching, rate limits, model updates). LLM judges add their own noise. Token changes aren't tested for significance.
- **Runs can see each other's folders.** Every run has its own temp folder and batches are single-arm, so arm A never runs while an arm B copy has the skill in it. But an agent that goes looking can still read other arm A/B copies from the same batch, and with `--keep-workdirs` the kept copies stay readable (the skill is removed from them before grading). A Codex judge (read-only sandbox) could also read live copies.
- Batches wait for their slowest run, and the batch size is capped to keep 10+ A/B pairs, so `--concurrency` speeds things up less than you might expect. Below 10 runs per arm the cap is off (10 pairs can't be reached and the result can't get a coloured badge anyway).
- Only the last 20 MB of an agent's output is kept; the result is at the end, so that's normally enough.
- Fixture and skill symlinks that point outside their folder are skipped, with a warning.
- **Git worktree and submodule fixtures** need `git` on PATH: each copy is made with `git clone --mirror --no-hardlinks` plus the original HEAD, index, config and `info/exclude`. That's a full copy of the repo's objects for every run, which is slow for a big repo (a plain clone as the fixture is also copied in full, file by file). Reflogs (and with them older stash entries), per-worktree config (`config.worktree`) and hooks aren't copied. If the copy can't be made, skill-ab-eval refuses before any run and says to use a plain clone.
- **A plain `.git` folder in the fixture is copied as it is,** except links to linked worktrees (`.git/worktrees/<name>`): one pointing outside the fixture is left out of the copy, with a warning, so `git worktree repair` or `remove` in a run can't reach your real worktree; one inside the fixture is pointed at the copy. Other absolute paths in a repo's config (for example an absolute `core.worktree`, or `objects/info/alternates`) are copied unchanged.
- **Instructions edited by the agent.** If the agent edits inside the block skill-ab-eval added to `CLAUDE.md` / `AGENTS.md`, the two can't be separated, so the file is reset to the fixture's version before grading (that run's other edits to it are lost) and a warning says so.
- **Codex instruction size.** Codex stops reading project instructions after 32 KiB (`project_doc_max_bytes`). skill-ab-eval warns when the file arm B gets is bigger than that, but doesn't count other `AGENTS.md` files Codex may also load.
- Task prompts can't start with `-` (the agent CLIs would read it as a flag).
- Tested on Linux and macOS. Windows is untested (graders run through the system shell, and timeouts kill a POSIX process group).

## Licence

MIT. See [LICENSE](LICENSE).
