// Headless adapters for the agents skill-ab can drive.
//
// Claude Code (checked against v2.1.333, Dec 2026):
//   claude -p "<prompt>" --output-format json
//   https://code.claude.com/docs/en/headless
//   Result JSON fields (type, subtype, is_error, result, total_cost_usd, usage,
//   modelUsage, num_turns, duration_ms) follow SDKResultMessage:
//   https://code.claude.com/docs/en/agent-sdk/typescript  (SDKResultMessage, ModelUsage)
//   --permission-mode, --no-session-persistence, --tools are from `claude --help`
//   and https://code.claude.com/docs/en/cli-reference
//
// Codex CLI:
//   codex exec --json --sandbox workspace-write --skip-git-repo-check --ephemeral "<prompt>"
//   https://learn.chatgpt.com/docs/non-interactive-mode
//   --json prints JSONL events: thread.started, turn.started, item.*, turn.completed
//   (usage: input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens),
//   turn.failed, error. The final answer is the last item.completed whose
//   item.type is "agent_message".
//   Not verified by a live run here (no Codex install in the build machine); see README Limits.

function hasFlag(args, names) {
  return args.some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)));
}

export const claude = {
  name: 'claude',
  bin: 'claude',
  buildArgs({ prompt, extraArgs = [], judge = false }) {
    const args = ['-p', prompt, '--output-format', 'json', '--no-session-persistence'];
    if (judge) {
      // The judge only reads text we hand it; give it no tools at all.
      args.push('--tools', '');
      return args;
    }
    // Arm runs need to edit files in the throwaway copy. acceptEdits lets
    // Claude write files without prompting; other shell commands still need
    // an allow rule, which users add with agent_args in skill-ab.yml.
    if (!hasFlag(extraArgs, ['--permission-mode', '--dangerously-skip-permissions'])) {
      args.push('--permission-mode', 'acceptEdits');
    }
    return args.concat(extraArgs);
  },
  parse(stdout) {
    const msg = findClaudeResult(stdout);
    if (!msg) return { error: 'no JSON result on stdout (is `claude` logged in and up to date?)' };
    const out = {
      finalText: typeof msg.result === 'string' ? msg.result : '',
      costUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : null,
      turns: typeof msg.num_turns === 'number' ? msg.num_turns : null,
      tokens: claudeTokens(msg),
      stopReason: msg.subtype || null,
    };
    // Infrastructure failures (auth, API errors) are reported as errors, not
    // graded. Errors count as fails in the headline numbers (a skill can cause
    // them too) and the comparison is repeated with them left out; see
    // compareWithErrors in stats.js. Running out of turns or budget is the
    // agent failing the task, so graders still decide.
    if (msg.subtype === 'error_during_execution') {
      out.error = (msg.errors || []).join('; ') || 'error_during_execution';
    } else if (msg.is_error && (msg.subtype === 'success' || !msg.subtype)) {
      out.error = out.finalText || 'agent reported is_error';
    }
    return out;
  },
};

function findClaudeResult(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    const j = JSON.parse(text);
    if (j && j.type === 'result') return j;
    if (Array.isArray(j)) return [...j].reverse().find((m) => m && m.type === 'result') || null;
  } catch {
    /* fall through to line scan */
  }
  const lines = text.split(/\r?\n/).reverse();
  for (const line of lines) {
    try {
      const j = JSON.parse(line);
      if (j && j.type === 'result') return j;
    } catch {
      /* not JSON */
    }
  }
  return null;
}

function num(x) {
  return typeof x === 'number' && Number.isFinite(x) ? x : 0;
}

// Prefer modelUsage: per the SDK docs `usage` covers the main loop only, while
// modelUsage includes subagents and internal calls.
export function claudeTokens(msg) {
  const mu = msg.modelUsage && typeof msg.modelUsage === 'object' ? Object.values(msg.modelUsage) : [];
  let t;
  if (mu.length > 0) {
    t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const m of mu) {
      t.input += num(m.inputTokens);
      t.output += num(m.outputTokens);
      t.cacheRead += num(m.cacheReadInputTokens);
      t.cacheWrite += num(m.cacheCreationInputTokens);
    }
  } else if (msg.usage) {
    const u = msg.usage;
    t = { input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens) };
  } else {
    return null;
  }
  t.total = t.input + t.output + t.cacheRead + t.cacheWrite;
  return t.total > 0 ? t : null;
}

export const codex = {
  name: 'codex',
  bin: 'codex',
  buildArgs({ prompt, extraArgs = [], judge = false }) {
    const args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral'];
    if (judge) {
      args.push('--sandbox', 'read-only');
    } else {
      if (!hasFlag(extraArgs, ['--sandbox', '-s', '--dangerously-bypass-approvals-and-sandbox'])) {
        args.push('--sandbox', 'workspace-write');
      }
      args.push(...extraArgs);
    }
    args.push(prompt);
    return args;
  },
  parse(stdout) {
    const lines = String(stdout || '').split(/\r?\n/);
    let finalText = '';
    let sawEvent = false;
    let completed = false;
    let error = null;
    const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let sawUsage = false;
    for (const line of lines) {
      if (!line.trim().startsWith('{')) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (!e || typeof e.type !== 'string') continue;
      sawEvent = true;
      if (e.type === 'item.completed' && e.item && e.item.type === 'agent_message' && typeof e.item.text === 'string') {
        finalText = e.item.text;
      } else if (e.type === 'turn.completed') {
        completed = true;
        if (e.usage) {
          sawUsage = true;
          // OpenAI usage convention: cached_input_tokens is a subset of input_tokens.
          t.input += num(e.usage.input_tokens);
          t.cacheRead += num(e.usage.cached_input_tokens);
          t.output += num(e.usage.output_tokens);
        }
      } else if (e.type === 'turn.failed') {
        error = (e.error && e.error.message) || 'turn.failed';
      } else if (e.type === 'error') {
        error = e.message || (e.error && e.error.message) || 'error event';
      }
    }
    if (!sawEvent) return { error: 'no JSON events on stdout (is `codex` installed and logged in?)' };
    const tokens = sawUsage ? { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: 0, total: t.input + t.output } : null;
    const out = { finalText, costUsd: null, turns: null, tokens, stopReason: completed ? 'completed' : null };
    // No turn.completed means the run was cut off (crash, kill, truncated
    // stream). Like a Claude crash, that's an error, not a graded failure.
    if (!completed) out.error = error || 'no turn.completed event (Codex crashed or its output was cut off)';
    return out;
  },
};

export const AGENTS = { claude, codex };
