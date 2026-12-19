#!/usr/bin/env bun
import { execSync } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import {
  DEFAULT_EXCLUDED_TERMS,
  DEFAULT_TOKEN_BUDGET,
  SAVANT_MAX_CONTEXT_TOKENS,
  type CorpusCatalog,
  formatLocalTime,
  getBundledDemoDiffPath,
  loadCorpusCatalog,
  lookupRecordWithNeighbors,
  parseTokenBudget,
  selectAndPackWindow,
} from "../src/corpus.ts";
import { runKeywordBaseline } from "../src/fts.ts";
import { rankFuzzy } from "../src/fuzzy.ts";
import { FLAGSHIP_LENSES, buildReviewPrompt, getLensById } from "../src/lenses.ts";
import { askSavant, isCacheKeyKnownWarm } from "../src/savant.ts";
import { startMentatServer } from "../src/server.ts";

const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  blue: "\x1b[34m",
};

const LENS_SHORTCUTS = new Set(FLAGSHIP_LENSES.map((l) => l.id));

function printUsage() {
  console.log(`${C.bold}mentat${C.reset} — standalone cross-session + codebase long-context CLI for SubQ Savant 1.4 (4M context)

${C.bold}Usage:${C.reset}
  mentat                                       Interactive REPL (auto-discovers transcripts or bundled demo)
  mentat "<question>" [flags]                  Ask one question over the packed chronological workspace
  mentat compare "<question>" [flags]          Run 1 ms FTS5 keyword search AND Savant 1.4 side-by-side
  mentat review [--diff <file|ref>] [flags]    PR Fleet Oracle: check a git diff against codebase + all agent sessions
  mentat lens <name> [flags]                   Run a flagship lens (or use direct shortcuts below)
  mentat brief | bluff | rules | invariants | mirror | conflicts | roast | judge [flags]
  mentat lenses                                List all 9 flagship lenses with descriptions
  mentat show <S123:C456> [--radius 3]         Inspect exact local record + surrounding turns
  mentat status [flags]                        Show token meter, date span, repos, codebases, and cost ($0.00)
  mentat serve [--port 39299] [--demo]         Start built-in localhost web UI + streaming SSE server

${C.bold}Flags:${C.reset}
  --demo                Load the bundled 18-session + codebase (~300k token) public multi-repo demo
  --dir <path>          Read raw .jsonl transcripts AND .md/.txt/.log docs (e.g. ~/.claude/projects)
  --code <p1,p2>        Also pack tracked source files from one or more code repositories into the same 4M prefix
  --diff <file|ref>     For 'mentat review': read diff from a file path or git ref (also accepts piped stdin)
  --work-only           Exclude voice/group/personal call transcripts so only engineering sessions load
  --exclude <list>      Comma-separated substrings to exclude from paths/titles (or MENTAT_EXCLUDE)
  --tokens, -t <cap>    Token cap slider (default: 3m; examples: 500k, 1.5m, 3m, 3.8m; model cap: 4m)
  --repo, -r <list>     Comma-separated repo filter (e.g. gpu-renderer,edge-proxy,sync-daemon)
  --filter, -f <query>  Ranked typo-tolerant fuzzy filter on session titles/repos
  --compare, -c         Also show top FTS5 keyword matches before Savant's answer
  --max-out <n>         Max output + reasoning tokens (default: 32768; floor: 16384)
  --json                Emit machine-readable JSON output
`);
}

interface ParsedCli {
  cmd: string;
  rest: string[];
  tokensRaw?: string;
  repos?: string[];
  filter?: string;
  dir?: string;
  codeDirs: string[];
  diffRef?: string;
  demo: boolean;
  workOnly: boolean;
  exclude?: string[];
  compare: boolean;
  asJson: boolean;
  port: number;
  radius: number;
  maxOut: number;
}

function parseCli(argv: string[]): ParsedCli {
  const pos: string[] = [];
  let tokensRaw: string | undefined;
  let repos: string[] | undefined;
  let filter: string | undefined;
  let dir: string | undefined;
  const codeDirs: string[] = [];
  let diffRef: string | undefined;
  let demo = false;
  let workOnly = false;
  let exclude: string[] | undefined;
  let compare = false;
  let asJson = false;
  let port = 39299;
  let radius = 3;
  let maxOut = 32768;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h" || a === "help") {
      return { cmd: "help", rest: [], codeDirs, demo, workOnly, compare, asJson, port, radius, maxOut };
    }
    if ((a === "--tokens" || a === "-t") && argv[i + 1]) {
      tokensRaw = argv[++i];
    } else if ((a === "--repo" || a === "--repos" || a === "-r") && argv[i + 1]) {
      repos = argv[++i]!.split(",").map((s) => s.trim()).filter(Boolean);
    } else if ((a === "--filter" || a === "-f") && argv[i + 1]) {
      filter = argv[++i];
    } else if (a === "--dir" && argv[i + 1]) {
      dir = argv[++i];
    } else if (a === "--code" && argv[i + 1]) {
      codeDirs.push(...argv[++i]!.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (a === "--diff" && argv[i + 1]) {
      diffRef = argv[++i];
    } else if (a === "--demo") {
      demo = true;
    } else if (a === "--work-only") {
      workOnly = true;
    } else if (a === "--exclude" && argv[i + 1]) {
      exclude = argv[++i]!.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--port" && argv[i + 1]) {
      port = Number(argv[++i]) || 39299;
    } else if (a === "--radius" && argv[i + 1]) {
      radius = Number(argv[++i]) || 3;
    } else if (a === "--max-out" && argv[i + 1]) {
      maxOut = Number(argv[++i]) || 32768;
    } else if (a === "--compare" || a === "-c") {
      compare = true;
    } else if (a === "--json") {
      asJson = true;
    } else {
      pos.push(a);
    }
  }

  const knownCmds = new Set([
    "ask",
    "compare",
    "show",
    "status",
    "ideas",
    "lenses",
    "lens",
    "serve",
    "repl",
    ...LENS_SHORTCUTS,
  ]);
  let cmd = "repl";
  let rest: string[] = [];
  if (pos.length > 0) {
    if (knownCmds.has(pos[0]!)) {
      cmd = pos[0]!;
      rest = pos.slice(1);
    } else {
      cmd = "ask";
      rest = pos;
    }
  }
  if (cmd === "compare") compare = true;
  return { cmd, rest, tokensRaw, repos, filter, dir, codeDirs, diffRef, demo, workOnly, exclude, compare, asJson, port, radius, maxOut };
}

function renderBar(tokens: number): string {
  const width = 22;
  const filled = Math.max(1, Math.min(width, Math.round((tokens / SAVANT_MAX_CONTEXT_TOKENS) * width)));
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}]`;
}

function printWindowHeader(catalog: CorpusCatalog, budgetTokens: number, repos?: string[], filter?: string) {
  const win = selectAndPackWindow(catalog, { budgetTokens, repos, fuzzyFilter: filter });
  const warm = isCacheKeyKnownWarm(win.cacheKey);
  const coldUsd = ((win.estTokens / 1e6) * 0.1).toFixed(3);
  const warmUsd = ((win.estTokens / 1e6) * 0.01).toFixed(4);
  const repoNames = [...new Set(win.selectedNewestFirst.map((s) => s.repo))];
  const codeCount = win.selectedChronological.filter((s) => s.kind === "code").length;
  const docCount = win.selectedChronological.filter((s) => s.kind === "doc").length;
  const sessCount = win.selectedChronological.length - codeCount - docCount;

  if (catalog.isDemo) {
    console.log(`${C.dim}Source: bundled public multi-repo demo (sessions + codebase; pass --dir / --code for your own repos)${C.reset}`);
  }
  console.log(
    `${C.cyan}${renderBar(win.estTokens)}${C.reset} ${C.bold}${(win.estTokens / 1e6).toFixed(2)}M${C.reset} / 4.00M tok ` +
      `${C.dim}(cap slider: ${(budgetTokens / 1e6).toFixed(2)}M; catalog avail: ${(catalog.totalTokens / 1e6).toFixed(2)}M)${C.reset}`
  );
  if (win.selectedChronological.length > 0) {
    const parts = [`${C.bold}${sessCount} sessions${C.reset}`];
    if (codeCount) parts.push(`${C.green}${codeCount} codebase${C.reset}`);
    if (docCount) parts.push(`${C.cyan}${docCount} docs${C.reset}`);
    console.log(
      `  ${parts.join(" + ")} (${win.recordCount.toLocaleString()} records) across ` +
        `${repoNames.length} repos [${repoNames.slice(0, 8).join(", ")}${repoNames.length > 8 ? ", ..." : ""}]`
    );
    console.log(
      `  Span: ${win.minTs ? formatLocalTime(win.minTs) : "code"} -> ${formatLocalTime(win.maxTs)} · ` +
        `Cost: $${coldUsd} cold / ${C.green}$${warmUsd} warm${C.reset} · ` +
        `KV cache: ${warm ? `${C.green}WARM${C.reset}` : `${C.yellow}COLD (first ask warms it)${C.reset}`}`
    );
  } else {
    console.log(`  ${C.yellow}No sessions matched current filter/cap.${C.reset}`);
  }
  return win;
}

async function resolveReviewDiff(cli: ParsedCli): Promise<string> {
  if (cli.diffRef) {
    if (fs.existsSync(cli.diffRef)) {
      return fs.readFileSync(cli.diffRef, "utf8");
    }
    return execSync(`git diff ${cli.diffRef}`, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  }
  if (!process.stdin.isTTY) {
    const piped = await new Response(Bun.stdin.stream()).text();
    if (piped.trim()) return piped;
  }
  if (cli.demo) {
    const samplePath = getBundledDemoDiffPath();
    if (fs.existsSync(samplePath)) return fs.readFileSync(samplePath, "utf8");
  }
  try {
    const unstaged = execSync("git diff HEAD", { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    if (unstaged.trim()) return unstaged;
    return execSync("git show --no-color HEAD", { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  } catch {
    throw new Error("No diff provided. Pipe a diff (`git diff | mentat review`), pass `--diff <file|ref>`, or pass `--demo`.");
  }
}

async function runSingleQuestion(
  catalog: CorpusCatalog,
  question: string,
  opts: { budgetTokens: number; repos?: string[]; filter?: string; compare: boolean; asJson: boolean; maxOut: number }
) {
  const win = selectAndPackWindow(catalog, {
    budgetTokens: opts.budgetTokens,
    repos: opts.repos,
    fuzzyFilter: opts.filter,
  });
  if (win.selectedChronological.length === 0) {
    console.error("No sessions inside the current token window.");
    process.exit(1);
  }

  const ftsRes = opts.compare ? runKeywordBaseline(win, question.slice(0, 600), 5) : undefined;
  if (ftsRes && !opts.asJson) {
    console.log(
      `\n${C.dim}── FTS5 Keyword Search (${ftsRes.searchMs} ms · terms: ${ftsRes.queryTerms.join(", ") || "none"}) ──${C.reset}`
    );
    if (ftsRes.hits.length === 0) {
      console.log(`  ${C.yellow}0 keyword matches.${C.reset}`);
    } else {
      for (const h of ftsRes.hits) {
        const oneLine = h.text.replace(/\s+/g, " ").slice(0, 115);
        console.log(`  ${C.dim}[${h.id}] (${h.repo}) ${oneLine}...${C.reset}`);
      }
    }
  }

  let startedStream = false;
  let spinnerTimer: ReturnType<typeof setInterval> | null = null;
  let lastStatus = "Connecting to SubQ Savant 1.4...";
  const t0 = performance.now();

  if (!opts.asJson && process.stdout.isTTY) {
    spinnerTimer = setInterval(() => {
      if (!startedStream) {
        const sec = ((performance.now() - t0) / 1000).toFixed(1);
        process.stderr.write(`\r\x1b[K${C.dim}[${sec}s] ${lastStatus}${C.reset}`);
      }
    }, 250);
  }

  try {
    const ans = await askSavant(catalog, win, question, {
      maxOutputTokens: opts.maxOut,
      onStatus: (msg) => {
        lastStatus = msg;
        if (!opts.asJson && !process.stdout.isTTY) {
          console.error(`[mentat] ${msg}`);
        }
      },
      onDelta: (delta) => {
        if (opts.asJson) return;
        if (!startedStream) {
          startedStream = true;
          if (spinnerTimer) {
            clearInterval(spinnerTimer);
            spinnerTimer = null;
          }
          if (process.stdout.isTTY) process.stderr.write("\r\x1b[K");
          console.log(`\n${C.bold}${C.cyan}── Mentat (subq-savant-1.4) ──${C.reset}`);
        }
        process.stdout.write(delta);
      },
    });

    if (spinnerTimer) clearInterval(spinnerTimer);
    if (!opts.asJson && process.stdout.isTTY && !startedStream) process.stderr.write("\r\x1b[K");

    if (opts.asJson) {
      console.log(JSON.stringify({ ok: true, question, fts: ftsRes, answer: ans }, null, 2));
      return;
    }

    if (!startedStream) {
      console.log(`\n${C.bold}${C.cyan}── Mentat (subq-savant-1.4) ──${C.reset}\n${ans.text || "(empty output)"}`);
    } else {
      process.stdout.write("\n");
    }

    const cachePct = ans.inputTokens > 0 ? ((ans.cachedTokens / ans.inputTokens) * 100).toFixed(1) : "0.0";
    const exactCount = ans.citations.filter((c) => c.verified).length;
    const lowGrounding = ans.citations.length > 0 && exactCount / ans.citations.length < 0.5;

    console.log(
      `\n${C.dim}── Telemetry: ${ans.inputTokens.toLocaleString()} in · ` +
        `${ans.cachedTokens.toLocaleString()} cached (${cachePct}%) · ` +
        `${ans.outputTokens} out (${ans.reasoningTokens} reasoning) · ` +
        `${(ans.totalMs / 1000).toFixed(1)}s · $${ans.costUsd.toFixed(4)} ──${C.reset}`
    );

    if (lowGrounding) {
      console.log(
        `${C.red}${C.bold}⚠ LOW GROUNDING WARNING: only ${exactCount}/${ans.citations.length} citations matched local records — inspect carefully before acting!${C.reset}`
      );
    }

    if (ans.citations.length > 0) {
      console.log(`${C.dim}── Local Record Check (${exactCount}/${ans.citations.length} verified) · inspect with: mentat show <ID> ──${C.reset}`);
      for (const c of ans.citations.slice(0, 12)) {
        if (c.verified && c.record) {
          const preview = c.record.text.replace(/\s+/g, " ").slice(0, 100);
          const snapNote =
            c.snapped === "chunk-id"
              ? ` ${C.yellow}(snapped ${c.id} -> ${c.resolvedId})${C.reset}`
              : c.snapped === "neighbor-quote"
              ? ` ${C.yellow}(quote ${c.offsetChunks! > 0 ? "+" : ""}${c.offsetChunks} chunk -> ${c.resolvedId})${C.reset}`
              : "";
          console.log(
            `  ${C.green}✓ [${c.resolvedId ?? c.id}]${C.reset}${snapNote} ${C.bold}${c.record.repo}${C.reset} (${formatLocalTime(c.record.ts)}): ${preview}...`
          );
        } else {
          console.log(
            `  ${C.red}⚠ [${c.id}]${C.reset} chunk ID not in active window${c.sessionExists ? " (session ID exists)" : ""}`
          );
        }
      }
    }
  } finally {
    if (spinnerTimer) clearInterval(spinnerTimer);
  }
}

function showRecord(catalog: CorpusCatalog, idRaw: string, radius: number, asJson: boolean) {
  const found = lookupRecordWithNeighbors(catalog, idRaw, radius);
  if (!found) {
    console.error(`Record '${idRaw}' not found in loaded catalog.`);
    process.exit(1);
  }
  if (asJson) {
    console.log(JSON.stringify({ ok: true, ...found }, null, 2));
    return;
  }
  console.log(
    `${C.bold}${found.target.id}${C.reset} · repo=${C.cyan}${found.target.repo}${C.reset} · ` +
      `${formatLocalTime(found.target.ts)} · ${found.target.title}`
  );
  console.log(`${C.dim}${"─".repeat(76)}${C.reset}`);
  for (const r of found.neighbors) {
    const marker = r.id === found.target.id ? `${C.green}▶ ${r.id}${C.reset}` : `${C.dim}  ${r.id}${C.reset}`;
    console.log(`${marker} ${C.dim}(${formatLocalTime(r.ts)})${C.reset}\n${r.text}\n`);
  }
}

function printLensesList() {
  console.log(`${C.bold}Mentat Flagship Lenses${C.reset} ${C.dim}(run via \`mentat <id>\` or \`mentat lens <id>\`)${C.reset}\n`);
  for (const l of FLAGSHIP_LENSES) {
    console.log(`  ${C.cyan}${l.id.padEnd(11)}${C.reset} ${C.bold}${l.label.padEnd(23)}${C.reset} ${C.dim}[${l.category}]${C.reset}`);
    console.log(`              ${l.shortDesc}`);
  }
}

async function runRepl(catalog: CorpusCatalog, initBudget: number, initRepos?: string[], initFilter?: string, maxOut = 32768) {
  let budget = initBudget;
  let repos = initRepos;
  let filter = initFilter;
  let compareMode = false;

  console.log(`${C.bold}Mentat Interactive Console${C.reset} ${C.dim}(standalone SubQ Savant 1.4 · 4M window)${C.reset}`);
  printWindowHeader(catalog, budget, repos, filter);
  console.log(
    `${C.dim}Commands: /lens <brief|bluff|rules|invariants|mirror|conflicts> · /tokens <cap> · /repos <all|a,b> · /sessions [q] · /show <S:C> · /compare · /quit${C.reset}\n`
  );

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const promptStr = () => `${C.bold}${C.blue}mentat (${(budget / 1e6).toFixed(2)}M${compareMode ? "+fts" : ""})>${C.reset} `;

  const askLine = () => new Promise<string | null>((resolve) => {
    rl.question(promptStr(), (ans) => resolve(ans));
  });
  rl.on("close", () => process.exit(0));

  while (true) {
    const raw = await askLine();
    if (raw === null) break;
    const line = raw.trim();
    if (!line) continue;

    if (line === "/quit" || line === "/exit" || line === "exit" || line === "quit") break;

    if (line === "/help") {
      printUsage();
      continue;
    }

    if (line === "/ideas" || line === "/lenses") {
      printLensesList();
      continue;
    }

    if (line.startsWith("/lens ")) {
      const id = line.slice("/lens ".length).trim();
      const spec = getLensById(id);
      if (!spec || spec.needsDiff) {
        console.log(`${C.yellow}Pick one of: conflicts, brief, bluff, rules, invariants, mirror (use 'mentat review' for git diffs).${C.reset}`);
        continue;
      }
      console.log(`${C.dim}Running lens [${spec.id}]: ${spec.label}${C.reset}`);
      await runSingleQuestion(catalog, spec.prompt, { budgetTokens: budget, repos, filter, compare: compareMode, asJson: false, maxOut }).catch(
        (e) => console.error(`${C.red}Error:${C.reset} ${e instanceof Error ? e.message : String(e)}`)
      );
      console.log();
      continue;
    }

    if (line.startsWith("/tokens")) {
      const arg = line.slice("/tokens".length).trim();
      if (!arg) {
        printWindowHeader(catalog, budget, repos, filter);
      } else {
        try {
          budget = parseTokenBudget(arg, budget);
          printWindowHeader(catalog, budget, repos, filter);
        } catch (e) {
          console.error(`${C.red}${e instanceof Error ? e.message : String(e)}${C.reset}`);
        }
      }
      continue;
    }

    if (line.startsWith("/repos")) {
      const arg = line.slice("/repos".length).trim();
      repos = !arg || arg === "all" ? undefined : arg.split(",").map((s) => s.trim()).filter(Boolean);
      printWindowHeader(catalog, budget, repos, filter);
      continue;
    }

    if (line.startsWith("/sessions")) {
      const q = line.slice("/sessions".length).trim();
      const win = selectAndPackWindow(catalog, { budgetTokens: budget, repos, fuzzyFilter: filter });
      const inSet = new Set(win.selectedNewestFirst.map((s) => s.fid));
      const ranked = rankFuzzy(catalog.sessionsNewestFirst, q, (s) => `${s.repo} ${s.title} ${s.kind} S${s.fid}`).slice(0, 20);
      for (const s of ranked) {
        const badge = inSet.has(s.fid) ? `${C.green}IN ${C.reset}` : `${C.dim}OUT${C.reset}`;
        console.log(
          `  ${badge} [S${s.fid}] ${C.bold}${s.repo.padEnd(14)}${C.reset} ${String(s.tokens.toLocaleString()).padStart(9)} tok · ${formatLocalTime(s.endTs)} · ${s.title}`
        );
      }
      continue;
    }

    if (line.startsWith("/show ")) {
      const id = line.slice("/show ".length).trim();
      const found = lookupRecordWithNeighbors(catalog, id, 2);
      if (!found) console.log(`${C.yellow}Record '${id}' not found.${C.reset}`);
      else showRecord(catalog, id, 2, false);
      continue;
    }

    if (line === "/compare") {
      compareMode = !compareMode;
      console.log(`FTS5 side-by-side comparison: ${compareMode ? `${C.green}ON${C.reset}` : "OFF"}`);
      continue;
    }

    if (line.startsWith("/compare ")) {
      const q = line.slice("/compare ".length).trim();
      await runSingleQuestion(catalog, q, { budgetTokens: budget, repos, filter, compare: true, asJson: false, maxOut }).catch(
        (e) => console.error(`${C.red}Error:${C.reset} ${e instanceof Error ? e.message : String(e)}`)
      );
      console.log();
      continue;
    }

    await runSingleQuestion(catalog, line, { budgetTokens: budget, repos, filter, compare: compareMode, asJson: false, maxOut }).catch(
      (e) => console.error(`${C.red}Error:${C.reset} ${e instanceof Error ? e.message : String(e)}`)
    );
    console.log();
  }
  rl.close();
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  if (cli.cmd === "help") {
    printUsage();
    return;
  }

  if (cli.cmd === "ideas" || cli.cmd === "lenses") {
    printLensesList();
    return;
  }

  const budget = parseTokenBudget(cli.tokensRaw, DEFAULT_TOKEN_BUDGET);
  const excludeTerms = cli.exclude ? [...DEFAULT_EXCLUDED_TERMS, ...cli.exclude] : undefined;
  const catalog = loadCorpusCatalog({
    jsonlDir: cli.dir,
    codeDirs: cli.codeDirs,
    demo: cli.demo,
    workOnly: cli.workOnly,
    excludeTerms,
  });

  if (cli.cmd === "status") {
    const win = printWindowHeader(catalog, budget, cli.repos, cli.filter);
    console.log(`\n${C.bold}Included entries (newest first, top 25):${C.reset}`);
    for (const s of win.selectedNewestFirst.slice(0, 25)) {
      const tag = s.kind === "code" ? "[CODE] " : s.kind === "doc" ? "[DOC]  " : "       ";
      console.log(
        `  ${tag}[S${String(s.fid).padEnd(5)}] ${s.repo.padEnd(14)} ${String(s.tokens.toLocaleString()).padStart(9)} tok · ${formatLocalTime(s.endTs)} · ${s.title}`
      );
    }
    return;
  }

  if (cli.cmd === "show") {
    const id = cli.rest[0];
    if (!id) {
      console.error("Usage: mentat show <S123:C456>");
      process.exit(1);
    }
    showRecord(catalog, id, cli.radius, cli.asJson);
    return;
  }

  if (cli.cmd === "serve") {
    const srv = startMentatServer(catalog, cli.port, budget);
    console.log(`[mentat] Interactive Console + SSE API listening on http://127.0.0.1:${srv.port}`);
    console.log(`[mentat] Loaded ${catalog.sessionsNewestFirst.length} entries (~${catalog.totalTokens.toLocaleString()} tokens) from ${catalog.sourceLabel}`);
    return;
  }

  if (cli.cmd === "review") {
    const diffText = await resolveReviewDiff(cli);
    const prompt = buildReviewPrompt(diffText, cli.rest.join(" "));
    if (!cli.asJson) printWindowHeader(catalog, budget, cli.repos, cli.filter);
    await runSingleQuestion(catalog, prompt, {
      budgetTokens: budget,
      repos: cli.repos,
      filter: cli.filter,
      compare: cli.compare,
      asJson: cli.asJson,
      maxOut: cli.maxOut,
    });
    return;
  }

  if (cli.cmd === "lens" || LENS_SHORTCUTS.has(cli.cmd)) {
    const lensId = cli.cmd === "lens" ? cli.rest[0] ?? "" : cli.cmd;
    const spec = getLensById(lensId);
    if (!spec) {
      console.error(`Unknown lens '${lensId}'. Run 'mentat lenses' to see available lenses.`);
      process.exit(1);
    }
    if (spec.needsDiff) {
      const diffText = await resolveReviewDiff(cli);
      const prompt = buildReviewPrompt(diffText, cli.cmd === "lens" ? cli.rest.slice(1).join(" ") : cli.rest.join(" "));
      if (!cli.asJson) printWindowHeader(catalog, budget, cli.repos, cli.filter);
      await runSingleQuestion(catalog, prompt, {
        budgetTokens: budget,
        repos: cli.repos,
        filter: cli.filter,
        compare: cli.compare,
        asJson: cli.asJson,
        maxOut: cli.maxOut,
      });
      return;
    }
    if (!cli.asJson) {
      printWindowHeader(catalog, budget, cli.repos, cli.filter);
      console.log(`${C.dim}Lens [${spec.id}]: ${spec.label} — ${spec.shortDesc}${C.reset}`);
    }
    await runSingleQuestion(catalog, spec.prompt, {
      budgetTokens: budget,
      repos: cli.repos,
      filter: cli.filter,
      compare: cli.compare,
      asJson: cli.asJson,
      maxOut: cli.maxOut,
    });
    return;
  }

  if (cli.cmd === "ask" || cli.cmd === "compare") {
    const q = cli.rest.join(" ").trim();
    if (!q) {
      console.error("Provide a question, or run `mentat` with no arguments for interactive mode.");
      process.exit(1);
    }
    if (!cli.asJson) printWindowHeader(catalog, budget, cli.repos, cli.filter);
    await runSingleQuestion(catalog, q, {
      budgetTokens: budget,
      repos: cli.repos,
      filter: cli.filter,
      compare: cli.compare,
      asJson: cli.asJson,
      maxOut: cli.maxOut,
    });
    return;
  }

  await runRepl(catalog, budget, cli.repos, cli.filter, cli.maxOut);
}

await main();
