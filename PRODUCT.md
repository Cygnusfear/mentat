# Product

<!-- impeccable:product-schema 1 -->

Facts below come from the repository (README.md, src/server.ts, src/lenses.ts, demo/) and from the requests of Fred Horizon Penzias and Alexander on 17 Dec 2026. Items marked (inferred) were not confirmed in words.

## Platform

web

## Users

- Primary: judges and viewers of the SubQ Contextmaxxing Contest, who see Mentat first as a 30 to 40 second screen recording posted on X, then may clone the repo and run `bun run demo` themselves.
- Secondary: engineers who run 5 to 15 coding agents in parallel across repositories and want to check a pull request, or their whole agent day, against everything those agents did. (inferred from README)

## Product Purpose

Mentat packs a codebase, its docs and every coding-agent session of the day into one SubQ Savant 1.4 request (4M token context) and asks one question of all of it at once. It finds cross-repo regressions, contradictions, agent bluffs and unwritten rules that keyword search and per-session summaries cannot reach, and it checks every citation it gives against the records on disk.

Success for the console: in one screen, a viewer sees that keyword search reaches none of the evidence and that every citation Savant gives exists on disk, then opens one cited record and reads it.

## Positioning

- One request over the whole window, not retrieval: the comparison against SQLite FTS5 (BM25) runs beside every answer, on the same window.
- Every `[S<session>:C<chunk>]` citation is verified locally; failures are shown, never hidden (LOW GROUNDING).
- The prefix is stable, so follow-up questions are warm: 100.0% KV cache, $0.0044 on the demo.

## Operating Context

- Local web console served by `bun ./bin/mentat.ts serve` on 127.0.0.1; one HTML response, no build step, works offline.
- Recorded at 1600×900 on a Retina screen for the clip; also used on laptops by people who cloned the repo.
- Runs take 15 to 110 seconds; the console streams the answer while the timer runs.

## Capabilities and Constraints

- Endpoints: `GET /sessions`, `GET /record/:id`, `POST /ask` (SSE events `fts`, `status`, `tick`, `delta`, `done`, `error`). These and the element ids in `src/ui.ts` must not change.
- Seven lenses: PR Fleet Oracle (needs a diff; the lead), Cross-Repo Conflicts, Chief-of-Staff Brief, Bluff Detector, AGENTS.md Rule-Miner, Tribal Invariants, Cognitive Mirror. Free questions are also allowed.
- Token cap slider (100k to the corpus size, model window 4M), per-entry include/exclude.
- Record inspector: code chunks carry `File: path:start-end`; session chunks carry a timestamp, repo and title; neighbours come with each record.
- Demo data only on screen. No home-directory paths, no private names.

## Brand Commitments

- Name: Mentat. Model name as SubQ writes it: SubQ Savant 1.4 (`subq-savant-1.4`).
- Binding visual reference (Alexander, 17 Dec 2026): David Lynch's film Dune (1984). No imagery, logos, sigils or quotes from the film or the books; the reference lends a world, not assets.

## Evidence on Hand

- Real captured runs on the bundled demo (review, brief, compare): answer text, FTS hits and done payloads with citations.
- README benchmarks: review 3/3 caught, 10/10 verified, 33.9 s, $0.0292 cold; brief 24/24, 100.0% KV, 44.0 s, $0.0044 warm; FTS5 0/5 conflicts, 0.36 ms; 0/316 keyword overlap across the 1.2M-token evaluation.
- No real low-grounding capture exists on the demo; that state is shown with labelled synthetic data only.

## Product Principles

- Show the evidence, not the claim: every number on screen is computed from the run.
- Failure is visible: an unverified citation looks different from a verified one at a glance.
- One question, the whole window: nothing on screen suggests retrieval or chunk ranking on the Savant side.

## Accessibility & Inclusion

WCAG 2.2 AA at least; body text aims for 7:1. Full keyboard use, including the inspector. Reduced motion respected.
