/**
 * Ranked typo-tolerant fuzzy matching (case/diacritic/punctuation folding,
 * word-boundary & consecutive-run subsequence scoring, Damerau-Levenshtein + unordered tokens).
 */

export function foldText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function damerauLevenshtein(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;
  if (Math.abs(la - lb) > 3) return Math.abs(la - lb);

  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array<number>(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i]![0] = i;
  for (let j = 0; j <= lb; j++) dp[0]![j] = j;

  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, dp[i - 2]![j - 2]! + 1);
      }
      dp[i]![j] = best;
    }
  }
  return dp[la]![lb]!;
}

export function fuzzyScore(query: string, candidate: string): number {
  const q = foldText(query);
  if (!q) return 1;
  const t = foldText(candidate);
  if (!t) return -1;

  const words = t.split(" ").filter(Boolean);
  const tokens = q.split(" ").filter(Boolean);
  let score = 0;

  for (const tok of tokens) {
    if (words.some((w) => w === tok)) {
      score += 120;
      continue;
    }
    if (words.some((w) => w.startsWith(tok))) {
      score += 100;
      continue;
    }
    const subIdx = t.indexOf(tok);
    if (subIdx >= 0) {
      score += 75;
      continue;
    }
    // Consecutive-run subsequence check
    let qi = 0;
    let run = 0;
    let bestRun = 0;
    for (let ti = 0; ti < t.length && qi < tok.length; ti++) {
      if (t[ti] === tok[qi]) {
        qi++;
        run++;
        if (run > bestRun) bestRun = run;
      } else {
        run = 0;
      }
    }
    if (qi === tok.length && tok.length >= 3) {
      score += 35 + bestRun * 8;
      continue;
    }
    // Damerau-Levenshtein typo tolerance against candidate words
    const maxDist = tok.length >= 5 ? 2 : tok.length >= 3 ? 1 : 0;
    let bestDist = 99;
    for (const w of words) {
      const prefix = w.length > tok.length + 2 ? w.slice(0, tok.length + 2) : w;
      const d = damerauLevenshtein(tok, prefix);
      if (d < bestDist) bestDist = d;
    }
    if (bestDist <= maxDist) {
      score += 60 - bestDist * 18;
      continue;
    }
    return -1;
  }

  return score;
}

export function rankFuzzy<T>(items: readonly T[], query: string, keyOf: (item: T) => string): T[] {
  if (!query.trim()) return [...items];
  return items
    .map((item, idx) => ({ item, idx, score: fuzzyScore(query, keyOf(item)) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((x) => x.item);
}
