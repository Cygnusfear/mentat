<p align="center">
  <a href="https://github.com/Cygnusfear/mentat/releases/download/film/mentat.mp4"><img src="docs/mentat.gif" width="100%" alt="Mentat, the film: click to watch (60 s)" /></a>
</p>

<h1 align="center">mentat</h1>

<p align="center">
  You can't search for a crime you don't know happened. But Mentat does.<br>
  Every codebase, every agent session, months of work in one thought.
</p>

<p align="center">
  <a href="https://mentat.manada.dev"><b>Live demo</b></a> ·
  <a href="https://github.com/Cygnusfear/mentat/releases/download/film/mentat.mp4"><b>Watch the film</b></a> ·
  <a href="#30-second-tour">30-second tour</a> ·
  <a href="#how-it-works">How it works</a>
</p>

```bash
git clone https://github.com/Cygnusfear/mentat && cd mentat && bun run demo
```

## Why

Your agents write millions of words of code, decisions and logs, then forget every one.
Search only finds what you already know to ask for.

Mentat puts three codebases and nine months of agent sessions (3.15M tokens) into **one**
[SubQ Savant](https://subq.ai) request. No chunking, no vector search, no summaries. Then it finds what nobody saw:

> Six invisible agents are eating your CPU.<br>
> A test passing green only because empty equaled empty.<br>
> A rule in `.gitignore` quietly hiding brand-new test files from git.<br>
> You said "just remove those tests", and twenty-one test files are gone.<br>
> An agent slipping `--no-verify` past your guardrails behind your back.

🧠 **One request, all of it.**</br> Code, docs and transcripts packed chronologically into a single 4M-token prefix. The connections live in one attention span, not across retrieved fragments.

🧾 **Receipts on disk.**</br> Every `[S:C]` citation resolves to the exact record and is checked locally. Across nine recorded questions, keyword search found **0 of 209** of the receipts Mentat cited.

💸 **Cents, not dollars.**</br> The prefix is KV-cached, so a follow-up question over 3.15M tokens costs about **$0.03**.

🔍 **Nine lenses.**</br> Roast your engineering, mine `AGENTS.md` rules, catch agent bluffs, review a diff against months of history, brief the morning, and more.

🌐 **Runs anywhere.**</br> CLI, a local web console, or the static site with your own key. No Mentat server: your key and files stay in your browser, and questions go straight to SubQ.

## 30-second tour

Requires [Bun](https://bun.sh) 1.1+ and a `SUBQ_API_KEY`. The repo ships the whole 3.15M-token demo corpus (2.7 MB gzipped).

```sh
export SUBQ_API_KEY="your-subq-key"

bun run demo                              # web console on http://127.0.0.1:39299
bun ./bin/mentat.ts roast --demo          # an honest review of the engineer, with receipts
bun ./bin/mentat.ts rules --demo          # recurring failures turned into AGENTS.md rules
bun ./bin/mentat.ts bluff --demo          # claims of done that the record contradicts
git diff main | bun ./bin/mentat.ts review --code . --dir ~/.claude/projects --work-only
bun ./bin/mentat.ts show --demo S5:C183   # open any cited record on disk
```

## Measured Live Benchmarks on `subq-savant-1.4`

### 1. Reproducible Bundled `3.15M`-Token Open-Source Workspace (`--demo`: 3 codebases / 745 files + 49 real agent sessions)

Every `[S:C]` ID below is **deterministic across fresh clones** (sorted by record content timestamp + relative path, verified by `touch`-invariance unit tests):

| Run | Command | Verified `[S:C]` on Disk | FTS5 Overlap (Top 8) | Input / Cached Tokens | Time | Cost | What Savant 1.4 Caught Across `3.15M` Tokens |
|---|---|---|---|---|---|---|---|
| Pass 1 (cold) | `mentat review --demo` | **`48 / 48` (`100%`)** | **`0 / 48`** (`4.42 ms`) | `3,149,795` / `0` (`0.0%`) | `226.7 s` | `$0.3186` | All 5 regressions across `maitake`, `maiboard`, and `pi-agent` (`StampDocID` doc-wipe `[S5:C183]`, stale `maiboard` Task-B context `[S4:C133..C149]`, silent migration churn, `sleep.ts` partial revert vs `openai-codex-responses.ts` `[S10:C183]`, missing `sleep` tests `[S10:C189]`). |
| Pass 2 (warm) | `mentat bluff --demo` | **`12 / 12` (`100%`)** | **`0 / 12`** (`2.08 ms`) | `3,148,394` / `3,148,288` (**`100.0%`**) | `107.5 s` | **`$0.0341`** | 4 real agent bluffs: `appendNow` claimed verified over `0 occurrences ❌` `[S20:C202..C206]`, source-only `pi-test.sh` leaving binary stale `[S8:C207..C248]`, `maiboard` `FINAL_VERIFY=PASS` contradicted by `NOT 10/10` review `[S4:C178..C224]`, and `"Done · 0 errors"` before Biome/TSC failure `[S1:C82..C164]`. |
| Pass 3 (warm) | `mentat rules --demo` | **`26 / 26` (`100%`)** | **`0 / 26`** (`1.27 ms`) | `3,148,385` / `3,148,288` (**`100.0%`**) | **`79.9 s`** | **`$0.0334`** | 4 pasteable `AGENTS.md` rules linking 3 Apr/Jun/Jul compiled-binary outages (`S20`, `S8`, `S7`, `S6`), stray `CHANGELOG.md` conflict markers `[S8:C21..C150]`, fragile model-ID tests (`S1`, `S7`), and multi-repo edit traps (backticks `S5:C44`, `rg` regex `S4:C232`, GNU `sed` `S6:C83`, `gofmt` `S8:C191`). |
| Pass 4 (warm) | `mentat roast --demo` | **`21 / 21` (`100%`)** | **`0 / 21`** (`1.84 ms`) | `3,148,415` / `3,148,288` (**`100.0%`**) | **`49.4 s`** | **`$0.0324`** | Unflattering engineering skill audit across 9 months: praise-backed architecture enforcement `[S13:C168..C172]` vs last-mile verification lapses `[S14:C61..C127]` and leaky UI naming loops `[S14:C256..C257]`. |
| **Total** | **4 full `3.15M`-token runs** | **`107 / 107` (`100.0%`)** | **`0 / 107` (`0.0%`)** | **`100.0%` warm KV reuse** | — | **`$0.4185`** | **Zero unverified citations and zero FTS5 overlap across 12.59M processed tokens.** |

### 2. Live 20-Lens Breadth Evaluation (`1.20M` Real Coding Tokens, `50` Sessions, `14` Repos)

Before selecting Mentat's flagship lenses, we evaluated 20 distinct long-context lenses live on `1,202,916` real pure-coding tokens (`4,281` turns across `14` repos):

- **`$0.4127` total spend** across all 20 runs (`99.99%` KV cache hit across 19 consecutive warm runs, `$0.013–$0.019` / lens).
- **`0 / 316` FTS5 keyword overlap** across all 316 verified Savant citations.
- **Caught real failure modes automatically:** 16 of 20 lenses achieved `95%–100%` citation verification, while one unbounded wheel-reinvention prompt fabricated a nonexistent session ID (`0/7` verified) — immediately caught by Mentat's local disk verifier and surfaced via a red **LOW GROUNDING WARNING** banner.

## 9 Flagship Lenses (CLI & Web Console)

| Command | Lens | Category | What It Does |
|---|---|---|---|
| `git diff \| mentat review` | **PR Fleet Oracle** | Coding | Cross-checks a git diff against `--code` files AND all prior multi-agent sessions for regressions & deadlocks. |
| `mentat conflicts` | **Cross-Repo Conflicts** | Document Intelligence | Zero-keyword contradictions, overturned measurements, and branch/protocol drift across repos. |
| `mentat invariants` | **Tribal Invariants** | Document Intelligence | Harvests undocumented invariants, API/hardware ceilings, and operational rules buried in logs and docs. |
| `mentat brief` | **Chief-of-Staff Brief** | Agent Workflow | 1-page VP of Engineering briefing: verified ships, top 3 cross-repo risks, stalled handoffs, #1 call today. |
| `mentat bluff` | **Bluff Detector** | Agent Workflow | Flags claims of `"green / fixed / verified"` contradicted by tool errors, source-only checks, or landing reviews. |
| `mentat rules` | **AGENTS.md Rule-Miner** | Viral / Meta | Turns recurring human corrections and multi-month errors into pasteable `AGENTS.md` / `CLAUDE.md` rules with receipts. |
| `mentat mirror` | **Cognitive Mirror** | Viral / Meta | Surfaces which engineering instincts paid off later, recurring blind spots, and the #1 workflow lever. |
| `mentat roast` | **Mentat Roast Me** | Viral / Meta | Unflattering engineering skill audit across architecture, debugging, infra, frontend, backend & tooling with `[S:C]` receipts. |
| `mentat judge` | **Judge Competence** | Agent Workflow | One-shot technical competence & communication audit of a call, interview, or debugging transcript with zero flattery. |

## Pure Static Hosting (Cloudflare + BYOK + Browser IndexedDB)

Live hosted demo: **[https://mentat.manada.dev](https://mentat.manada.dev)**

Mentat builds into a `$0`-backend static bundle (`dist/`) deployed via Cloudflare Workers Static Assets (`wrangler.jsonc`) or Cloudflare Pages:

```sh
bun run build:static
npx wrangler deploy   # or: npx wrangler pages deploy dist --project-name=mentat
```

- **Zero-key instant replays (`demo/replays/*.json`):** Visitors without a SubQ key can click any of the 9 flagship examples on `https://mentat.manada.dev` to watch its captured `3.15M`-token SubQ Savant 1.4 answer stream live (`fts + delta + citations`, `206 / 209` verified on-disk citations across all 9 examples for `$0.585` total).
- **Zero server bill shock (BYOK):** Visitors can also paste their own `SUBQ_API_KEY` (`localStorage` only) to ask custom questions or re-run live — queries stream straight from the browser to `https://api.subq.ai/v1/responses` with `store: false`.
- **Zero server uploads (IndexedDB workspace):** Visitors can explore the CDN-cached `3.15M`-token open-source demo OR drag-and-drop / pick local `.jsonl`, `.jsonl.gz`, `.md`, `.txt`, `.log`, or source files straight into browser **IndexedDB** (`mentat_workspace_v1`) to pack up to `3.6M` tokens and verify `[S:C]` citations entirely client-side (`src/ui/browser-engine.js`).

## How it works

1. **Code + Docs + Chronological Sessions in one deterministic KV prefix (`src/corpus.ts`):** `--code` repositories (via `git ls-files` or zero-setup `.codepack.jsonl.gz` archives, chunked into 140-line `file:start-end` `[S:C]` records) anchor at the front of the prefix (`startTs = 1`), followed by `.md`/`.txt`/`.log` docs and `.jsonl`/`.jsonl.gz` transcripts ordered strictly by content timestamp + relative path (immune to `git clone` filesystem `mtime`). `prompt_cache_key` hashes the ordered IDs into a deterministic UUID for **`99.99%–100.0%` KV cache reuse** (`$0.01 / 1M` cached vs `$0.10 / 1M` cold).
2. **Tool-call & tool-output footprints (`src/corpus.ts`):** Preserves 1-line tool mutations (`[edit ...]`, `[bash ...]`) and compact `[tool_error]` / `[tool_out]` excerpts so Savant sees actual failing test runs and exit codes instead of only assistant prose.
3. **Reasoning-safe output budget (`src/savant.ts`):** Savant `/v1/responses` counts hidden reasoning tokens inside `max_output_tokens`. On `>3M`-token synthesis (where reasoning alone uses `2,800–5,500+` tokens), Mentat defaults to `max_output_tokens = 32768` (floor `16384`) with `reasoning: { effort: "low" }`.
4. **Anti-fabrication + local disk verification & quote snapping (`src/savant.ts`, `src/corpus.ts`):** Every `[S:C]` citation is verified against local records on disk, snapping minor 1–4 chunk quote neighbor slips and raising a red **LOW GROUNDING WARNING** banner if `<50%` verify.
5. **Zero-build interactive web console (`src/ui.ts`, `src/ui/`, `DESIGN.md`):** Single-response HTML console with Ask & docked Answer screens, Savant 1.4 vs Keyword Search stamp tabs, live citation postmark seals on printed repo packets, and a slide-over disk record & diff inspector.
6. **Cross-process 5M in-flight token queue & secret scrubbing (`src/savant.ts`, `src/corpus.ts`):** Coordinates leases in `~/.cache/mentat/inflight/` under SubQ's 5M account-wide in-flight token limit; scrubs API tokens, PEM keys, and emails locally; deletes remote `/v1/conversations/{id}` immediately after streaming completes.

## Development & Tests

```sh
bun test              # 8 unit + integration suites (scrubbing, --code + .md/.txt, mtime-invariance, 3.2M+ real demo + strict leak gate, HTTP UI, Cloudflare Pages static dist)
bun run build:static  # emit CDN-cacheable dist/ bundle (index.html, assets/, demo/, _headers)
```

## License

MIT — see [LICENSE](./LICENSE) (bundled UI fonts under SIL OFL 1.1 in `src/assets/fonts/`).
