// Small, dependency-free statistics for comparing two pass rates.
//
// Methods:
// - Wilson score interval for one proportion (Wilson 1927). Behaves well at
//   small n and at 0% / 100%, unlike the plain normal ("Wald") interval.
// - Newcombe's hybrid score interval for a difference of two independent
//   proportions (Newcombe 1998, "method 10"), built from the two Wilson intervals.
// - Fisher's exact test, two-sided, for the 2x2 table pass/fail x arm. Exact,
//   so it is valid at the small run counts agent evals usually have.

export const Z95 = 1.959963984540054;

export function wilson(successes, n, z = Z95) {
  if (!Number.isInteger(successes) || !Number.isInteger(n) || n < 0 || successes < 0 || successes > n) {
    throw new RangeError(`wilson: bad counts ${successes}/${n}`);
  }
  if (n === 0) return { low: 0, high: 1, p: NaN };
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  // Clamp tiny floating error at the edges.
  return { low: Math.max(0, center - half), high: Math.min(1, center + half), p };
}

// Difference d = pB - pA with a 95% Newcombe hybrid score interval.
export function newcombeDiff(xB, nB, xA, nA, z = Z95) {
  if (nA === 0 || nB === 0) return { diff: NaN, low: -1, high: 1 };
  const b = wilson(xB, nB, z);
  const a = wilson(xA, nA, z);
  const diff = b.p - a.p;
  const low = diff - Math.sqrt((b.p - b.low) ** 2 + (a.high - a.p) ** 2);
  const high = diff + Math.sqrt((b.high - b.p) ** 2 + (a.p - a.low) ** 2);
  return { diff, low: Math.max(-1, low), high: Math.min(1, high) };
}

const logFactCache = [0];
function logFact(n) {
  for (let i = logFactCache.length; i <= n; i++) logFactCache[i] = logFactCache[i - 1] + Math.log(i);
  return logFactCache[n];
}

function logChoose(n, k) {
  return logFact(n) - logFact(k) - logFact(n - k);
}

// Two-sided Fisher exact test for [[a, b], [c, d]].
// Sums the probability of every table with the same margins that is no more
// likely than the observed one (same convention as R's fisher.test and SciPy).
export function fisherExact(a, b, c, d) {
  for (const v of [a, b, c, d]) {
    if (!Number.isInteger(v) || v < 0) throw new RangeError(`fisherExact: bad cell ${v}`);
  }
  const row1 = a + b;
  const row2 = c + d;
  const col1 = a + c;
  const n = row1 + row2;
  if (n === 0 || row1 === 0 || row2 === 0 || col1 === 0 || col1 === n) return 1;
  const logDenom = logChoose(n, col1);
  const prob = (x) => Math.exp(logChoose(row1, x) + logChoose(row2, col1 - x) - logDenom);
  const pObs = prob(a);
  const lo = Math.max(0, col1 - row2);
  const hi = Math.min(row1, col1);
  let p = 0;
  for (let x = lo; x <= hi; x++) {
    const px = prob(x);
    if (px <= pObs * (1 + 1e-7)) p += px;
  }
  return Math.min(1, p);
}

export function median(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((x, y) => x - y);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

export function mean(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (v.length === 0) return null;
  return v.reduce((s, x) => s + x, 0) / v.length;
}

// Runs per arm needed to detect a change from pA to pB with a two-sided
// test at alpha=0.05 and 80% power (normal approximation). A rough planning
// number, not a promise.
export function runsNeeded(pA, pB) {
  const delta = Math.abs(pB - pA);
  if (!(delta > 0)) return null;
  const zA = Z95;
  const zB = 0.8416212335729143; // 80% power
  const pBar = (pA + pB) / 2;
  const num = zA * Math.sqrt(2 * pBar * (1 - pBar)) + zB * Math.sqrt(pA * (1 - pA) + pB * (1 - pB));
  return Math.ceil((num * num) / (delta * delta));
}

export const MIN_RUNS_PER_ARM = 10;
// Runs go in single-arm batches, in A/B pairs. With few pairs, arm and time
// order are tangled (a rate limit or model change mid-run hits one arm), and
// runs in a batch aren't independent, so Fisher's test overstates certainty.
// Below this many pairs, a significant result is not called better/worse.
export const MIN_BATCH_PAIRS = 10;
export const ALPHA = 0.05;

// p-values are sums of floats. A table whose exact p is 1/20 can come out as
// 0.04999999999999994, so "significant" needs a small margin below alpha.
export function isSignificant(p, alpha = ALPHA) {
  return Number.isFinite(p) && p < alpha * (1 - 1e-9);
}

// "p=0.012" or "p<0.001"
export function pText(p) {
  const f = formatP(p);
  return f.startsWith('<') ? `p${f}` : `p=${f}`;
}

const pts = (x) => `${x > 0 ? '+' : x < 0 ? '-' : '±'}${Math.abs(Math.round(x * 100))}`;

// Compare arm A (without skill) and arm B (with skill) on one set of counts.
// Returns numbers plus a verdict that never claims more than the data shows.
// `unit` is what n counts, for the messages ("runs" or "graded runs").
export function compareArms({ passA, nA, passB, nB, unit = 'runs' }) {
  const a = wilson(passA, nA);
  const b = wilson(passB, nB);
  const d = newcombeDiff(passB, nB, passA, nA);
  const p = fisherExact(passB, nB - passB, passA, nA - passA);
  let verdict;
  let message;
  const range = `${pts(d.low)} to ${pts(d.high)} points`;
  const excludesZero = d.low > 0 || d.high < 0;
  if (nA === 0 || nB === 0) {
    verdict = 'no-data';
    message = `No ${unit} in one or both arms, so there is nothing to compare.`;
  } else if (isSignificant(p)) {
    verdict = d.diff > 0 ? 'better' : 'worse';
    message =
      `With the skill the pass rate is ${d.diff > 0 ? 'higher' : 'lower'} by ${Math.abs(Math.round(d.diff * 100))} points ` +
      `(95% CI ${range}), Fisher exact ${pText(p)}.`;
  } else if (Math.min(nA, nB) < MIN_RUNS_PER_ARM) {
    verdict = 'too-small';
    message =
      `Too small to tell: ${Math.min(nA, nB)} ${unit} in the smaller arm (want ${MIN_RUNS_PER_ARM}+), Fisher exact ${pText(p)}. ` +
      `The difference could be anywhere from ${range}` +
      (excludesZero ? ' (that range leaves out zero, but the exact test is not significant).' : ', including no change at all.');
  } else if (a.p === b.p && (a.p === 1 || a.p === 0)) {
    verdict = 'ceiling';
    message = `Both arms ${a.p === 1 ? 'passed' : 'failed'} every run. These tasks can't show a difference; make them harder${a.p === 0 ? ' or check the graders' : ''}.`;
  } else if (excludesZero) {
    // Newcombe's interval can exclude zero while Fisher's exact test (more
    // conservative) is not significant. Say both instead of picking one.
    verdict = 'no-clear-difference';
    message = `Leaning ${d.diff > 0 ? 'better' : 'worse'}, but not significant (Fisher exact ${pText(p)}). Plausible change: ${range}. Run more to confirm.`;
  } else {
    verdict = 'no-clear-difference';
    message = `No clear difference (Fisher exact ${pText(p)}). The true change could be anywhere from ${range}.`;
  }
  let plan = null;
  if (nA > 0 && nB > 0) {
    const target = b.p !== a.p ? b.p : a.p <= 0.8 ? a.p + 0.2 : a.p - 0.2;
    const perArm = runsNeeded(a.p, target);
    if (perArm) plan = { from: a.p, to: target, perArm };
  }
  return { a, b, diff: d, p, verdict, message, plan };
}

// The headline comparison. Errored runs (agent crash, API error, judge with no
// verdict) count as failures, because a skill can cause them; that is the
// conservative reading. The comparison that leaves errors out is computed too,
// and "better"/"worse" is only claimed when both readings agree.
//
// `batchPairs` (when known) is how many A/B batch pairs the runs went in; see
// MIN_BATCH_PAIRS.
export function compareWithErrors(A, B, { batchPairs = null } = {}) {
  const out = compareWithErrorsOnly(A, B);
  if ((out.verdict === 'better' || out.verdict === 'worse') && Number.isInteger(batchPairs) && batchPairs < MIN_BATCH_PAIRS) {
    return {
      ...out,
      verdict: 'few-batches',
      message:
        `${out.message} But the runs went in only ${batchPairs} A/B batch pair(s) (want ${MIN_BATCH_PAIRS}+), so drift over time ` +
        `(rate limits, a model change, caching) could explain it. Treat it as a hint: use more runs per arm.`,
    };
  }
  return out;
}

function compareWithErrorsOnly(A, B) {
  const all = compareArms({ passA: A.passes, nA: A.runs, passB: B.passes, nB: B.runs, unit: 'runs' });
  const graded = compareArms({ passA: A.passes, nA: A.graded, passB: B.passes, nB: B.graded, unit: 'graded runs' });
  const errors = A.errors + B.errors;
  const out = { ...all, graded, errors };
  if (A.graded === 0 || B.graded === 0) {
    return { ...out, verdict: 'no-data', message: `No graded runs in ${A.graded === 0 && B.graded === 0 ? 'either arm' : A.graded === 0 ? 'arm A' : 'arm B'}: every run errored, so there is nothing to compare.` };
  }
  if (errors === 0) return out;
  const decisive = (v) => v === 'better' || v === 'worse';
  if ((decisive(all.verdict) || decisive(graded.verdict)) && all.verdict !== graded.verdict) {
    return {
      ...out,
      verdict: 'errors-disagree',
      message:
        `Inconclusive because of errors (A: ${A.errors}, B: ${B.errors} errored runs). Counting errors as failures: ${all.message} ` +
        `Leaving them out: ${graded.message}`,
    };
  }
  return { ...out, message: `${all.message} (Errored runs count as failures: A ${A.errors}, B ${B.errors}; leaving them out doesn't change the conclusion.)` };
}

export function formatP(p) {
  if (!Number.isFinite(p)) return 'n/a';
  if (p < 0.001) return '<0.001';
  // Near the 0.05 cut-off, three decimals would print a significant p of
  // 0.04999 as "0.050", which reads as "not significant". Show 4 significant
  // figures there instead, and for a significant p as many more as it takes
  // to print below 0.05 (0.0499965 is "0.049997", not "0.05000").
  if (p >= 0.0495 && p < 0.0505) {
    if (isSignificant(p)) {
      for (let digits = 4; digits <= 15; digits++) {
        const shown = p.toPrecision(digits);
        if (Number(shown) < ALPHA) return shown;
      }
    }
    return p.toPrecision(4);
  }
  return p.toFixed(3);
}
