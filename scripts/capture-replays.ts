import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_TOKEN_BUDGET,
  getBundledDemoDiffPath,
  loadCorpusCatalog,
  selectAndPackWindow,
} from "../src/corpus.ts";
import { runKeywordBaseline } from "../src/fts.ts";
import { FLAGSHIP_LENSES, buildReviewPrompt } from "../src/lenses.ts";
import { askSavant } from "../src/savant.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const REPLAY_DIR = path.join(ROOT, "demo", "replays");
const ORDER = ["review", "conflicts", "brief", "bluff", "rules", "invariants", "mirror", "roast", "judge"];

const STRICT_PRIVACY_RE =
  /(\/Users\/(?:alex|ale\b)|round-qa|mahadevi|bhaktiram|alexander-pa|sapho|satsang|manada|ramram|forgejo|\bgso\b|\btrek\b|\bforesight\b|\bsanga\b|\bfrontpage\b|pi-extensions|pi-durable|ramboard|hooman|sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

const onlyArg = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
const onlySet = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;
const skipExisting = process.argv.includes("--skip-existing");

fs.mkdirSync(REPLAY_DIR, { recursive: true });
const catalog = loadCorpusCatalog({ demo: true });
const window = selectAndPackWindow(catalog, { budgetTokens: DEFAULT_TOKEN_BUDGET });
const sampleDiff = fs.readFileSync(getBundledDemoDiffPath(), "utf8");

let totalUsd = 0;
let totalVerified = 0;
let totalCitations = 0;

for (const id of ORDER) {
  if (onlySet && !onlySet.has(id)) continue;
  const outPath = path.join(REPLAY_DIR, `${id}.json`);
  if (skipExisting && fs.existsSync(outPath)) {
    console.log(`[skip] ${id} (already exists at ${outPath})`);
    continue;
  }

  const lens = FLAGSHIP_LENSES.find((l) => l.id === id);
  if (!lens) throw new Error(`Missing lens: ${id}`);

  const question = lens.needsDiff ? buildReviewPrompt(sampleDiff, "") : lens.prompt;
  const fts = runKeywordBaseline(window, question.slice(0, 600), 4);
  console.log(`\n[capture] Running ${id} (${lens.label}) across ${window.selectedChronological.length} entries...`);

  let ans;
  for (let retry = 1; retry <= 12; retry++) {
    try {
      ans = await askSavant(catalog, window, question, {
        onStatus: (msg, elapsedMs) => console.log(`  [${id}] ${(elapsedMs / 1000).toFixed(1)}s ${msg}`),
      });
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/429/.test(msg) && retry < 12) {
        console.log(`  [${id}] Organization concurrent-token 429; waiting 12s (attempt ${retry}/12)...`);
        await new Promise((r) => setTimeout(r, 12_000));
        continue;
      }
      throw err;
    }
  }
  if (!ans) throw new Error(`Failed capturing ${id}`);

  const cites = ans.citations.map((c) => ({
    id: c.id,
    resolvedId: c.resolvedId,
    verified: c.verified,
    snapped: c.snapped,
    offsetChunks: c.offsetChunks,
    sessionExists: c.sessionExists,
    repo: c.record?.repo,
    title: c.record?.title,
    ts: c.record?.ts,
    text: c.record?.text.slice(0, 520),
  }));

  const payload = {
    lens: id,
    recordedAt: "2026-12-18",
    fts: {
      queryTerms: fts.queryTerms,
      searchMs: fts.searchMs,
      hits: fts.hits.map((h) => ({
        id: h.id,
        repo: h.repo,
        title: h.title,
        ts: h.ts,
        text: h.text.slice(0, 260),
      })),
    },
    answer: ans.text,
    done: {
      status: ans.status,
      sessions: window.selectedChronological.length,
      inputTokens: ans.inputTokens,
      cachedTokens: ans.cachedTokens,
      outputTokens: ans.outputTokens,
      reasoningTokens: ans.reasoningTokens,
      firstTextMs: ans.firstTextMs,
      totalMs: ans.totalMs,
      costUsd: ans.costUsd,
      citations: cites,
    },
  };

  const jsonText = JSON.stringify(payload, null, 2);
  if (STRICT_PRIVACY_RE.test(jsonText)) {
    const m = STRICT_PRIVACY_RE.exec(jsonText);
    throw new Error(`Privacy audit matched ${m?.[0]} in captured replay ${id}`);
  }

  fs.writeFileSync(outPath, jsonText + "\n", "utf8");
  const seen = new Set<string>();
  const uniq = cites.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
  const okCount = uniq.filter((c) => c.verified).length;
  totalUsd += ans.costUsd;
  totalVerified += okCount;
  totalCitations += uniq.length;

  console.log(
    `[done] ${id}: ${okCount}/${uniq.length} verified | input=${ans.inputTokens} cached=${ans.cachedTokens} | ${(ans.totalMs / 1000).toFixed(1)}s | $${ans.costUsd.toFixed(4)}`
  );
}

console.log(
  `\n[capture] Complete! ${totalVerified}/${totalCitations} verified citations | $${totalUsd.toFixed(4)} total cost`
);
