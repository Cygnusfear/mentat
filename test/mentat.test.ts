import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  deterministicCacheUuid,
  loadCorpusCatalog,
  lookupRecordWithNeighbors,
  parseTokenBudget,
  scrubTranscriptText,
  selectAndPackWindow,
} from "../src/corpus.ts";
import { runKeywordBaseline } from "../src/fts.ts";
import { rankFuzzy } from "../src/fuzzy.ts";
import { FLAGSHIP_LENSES, buildReviewPrompt, getLensById } from "../src/lenses.ts";
import { computeSavantCostUsd, verifyCitations } from "../src/savant.ts";
import { startMentatServer } from "../src/server.ts";
import { buildStaticSite } from "../scripts/build-static.ts";

describe("mentat standalone core", () => {
  test("parses human token slider shorthands", () => {
    expect(parseTokenBudget("3m")).toBe(3_000_000);
    expect(parseTokenBudget("1.5M")).toBe(1_500_000);
    expect(parseTokenBudget("500k")).toBe(500_000);
    expect(parseTokenBudget("250,000")).toBe(250_000);
    expect(parseTokenBudget(undefined, 1_200_000)).toBe(1_200_000);
  });

  test("scrubs ASR repeats, stage cues, XML wrappers, emails, API secrets, and PEM keys", () => {
    const identical =
      "<USER_REQUEST>hello</USER_REQUEST> *…prior streaming repeat words* Real answer [pause:0.35s] (also heard: real answer)";
    expect(scrubTranscriptText(identical)).toBe("hello Real answer");

    const mishear = "Suffer deep call [pause:0.2s] (also heard: Server deep recall)";
    expect(scrubTranscriptText(mishear)).toBe("Suffer deep call (also heard: Server deep recall)");

    const secrets =
      "Contact dev@example.com with sk-1234567890abcdef and ghp_abcdefghij123456 and Bearer tok_1234567890abcdefghij123456 " +
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
    const scrubbed = scrubTranscriptText(secrets);
    expect(scrubbed).not.toContain("dev@example.com");
    expect(scrubbed).not.toContain("sk-1234567890abcdef");
    expect(scrubbed).not.toContain("ghp_abcdefghij123456");
    expect(scrubbed).not.toContain("MIIEowIBAAKCAQEA");
    expect(scrubbed).toContain("<email>");
    expect(scrubbed).toContain("[redacted]");
    expect(scrubbed).toContain("[redacted-private-key]");
  });

  test("ranked fuzzy search tolerates typos and ranks exact prefix higher", () => {
    const items = ["deploy-infra", "sync-daemon", "savant-mentat", "edge-proxy"];
    const ranked = rankFuzzy(items, "savnt", (x) => x);
    expect(ranked[0]).toBe("savant-mentat");
  });

  test("loads raw jsonl directory, enforces workOnly/excludes, packs oldest-first, verifies + snaps citations, and runs FTS", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mentat-test-"));
    try {
      const repoA = path.join(tmp, "gpu-renderer");
      const repoB = path.join(tmp, "edge-proxy");
      const priv = path.join(tmp, "voice-call-notes");
      fs.mkdirSync(repoA);
      fs.mkdirSync(repoB);
      fs.mkdirSync(priv);

      const f1 = path.join(repoA, "older-session.jsonl");
      const f2 = path.join(repoB, "newer-session.jsonl");
      const f3 = path.join(priv, "morning-call.jsonl");
      fs.writeFileSync(
        f1,
        [
          JSON.stringify({ role: "user", timestamp: "2026-12-14T10:00:00Z", content: "Check M-series Metal compute buffer limits." }),
          JSON.stringify({ role: "assistant", timestamp: "2026-12-14T10:02:00Z", content: "Limit compute passes to eight storage buffers on M-series laptops." }),
        ].join("\n") + "\n"
      );
      fs.writeFileSync(
        f2,
        JSON.stringify({ role: "assistant", timestamp: "2026-12-16T15:00:00Z", content: "New cloth stage binds twelve GPU buffers in one pass." }) + "\n"
      );
      fs.writeFileSync(
        f3,
        JSON.stringify({ role: "user", timestamp: "2026-12-16T16:00:00Z", content: "Personal morning call transcript that must be excluded." }) + "\n"
      );
      const now = Date.now() / 1000;
      fs.utimesSync(f1, now - 3600, now - 3600);
      fs.utimesSync(f2, now - 60, now - 60);
      fs.utimesSync(f3, now, now);

      const cat = loadCorpusCatalog({ jsonlDir: tmp, workOnly: true });
      expect(cat.sessionsNewestFirst.length).toBe(2);
      expect(cat.sessionsNewestFirst[0]!.repo).toBe("edge-proxy");

      const win = selectAndPackWindow(cat, { budgetTokens: 500_000 });
      // Packed chronological oldest-first: gpu-renderer first, edge-proxy second
      expect(win.selectedChronological[0]!.repo).toBe("gpu-renderer");
      expect(win.selectedChronological[1]!.repo).toBe("edge-proxy");
      expect(win.cacheKey).toBe(deterministicCacheUuid("mentat-savant-1.4:2,1"));

      const turn1Id = win.selectedChronological[0]!.records[0]!.id;
      const turn2Id = win.selectedChronological[0]!.records[1]!.id;
      // Quote-snap test: citing turn1Id while quoting text from turn2Id snaps +1 chunk
      const ver = verifyCitations(
        cat,
        `Hardware limit says "eight storage buffers on M-series" [${turn1Id}] and fake [S99:C999].`
      );
      const snapped = ver.find((v) => v.id === turn1Id);
      expect(snapped?.verified).toBe(true);
      expect(snapped?.snapped).toBe("neighbor-quote");
      expect(snapped?.resolvedId).toBe(turn2Id);
      expect(ver.find((v) => v.id === "S99:C999")?.verified).toBe(false);

      const shown = lookupRecordWithNeighbors(cat, turn2Id, 1);
      expect(shown?.target.id).toBe(turn2Id);

      const fts = runKeywordBaseline(win, "eight storage buffers");
      expect(fts.hits.length).toBeGreaterThan(0);

      expect(computeSavantCostUsd(1_800_000, 1_800_000, 400)).toBe(0.0182);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("ingests --code repositories and .md/.txt documents alongside JSONL sessions", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mentat-code-doc-"));
    try {
      const docsDir = path.join(tmp, "docs-and-sessions");
      const repoDir = path.join(tmp, "edge-service");
      fs.mkdirSync(docsDir);
      fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });

      fs.writeFileSync(
        path.join(docsDir, "session.jsonl"),
        JSON.stringify({ role: "assistant", timestamp: "2026-12-16T12:00:00Z", content: "Confirmed cold start latency is 3.8s when scaled to zero." }) + "\n"
      );
      fs.writeFileSync(
        path.join(docsDir, "postmortem.md"),
        "# EU West Postmortem\nNever set min_replicas = 0 on gateway-api during peak hours.\nSee latency spike charts from Q4.\n"
      );
      fs.writeFileSync(
        path.join(repoDir, "src", "config.ts"),
        "export const PROD_CONFIG = {\n  minReplicas: 2,\n  requireHeader: 'X-Trace-Timestamp',\n};\n"
      );

      const cat = loadCorpusCatalog({ jsonlDir: docsDir, codeDirs: [repoDir], workOnly: true });
      const kinds = cat.sessionsNewestFirst.map((s) => s.kind);
      expect(kinds).toContain("code");
      expect(kinds).toContain("doc");
      expect(kinds).toContain("session");

      const win = selectAndPackWindow(cat, { budgetTokens: 500_000 });
      // Code snapshot anchors at startTs = 1 so it sits earliest in the stable KV prefix
      expect(win.selectedChronological[0]!.kind).toBe("code");
      expect(win.promptPrefix).toContain("minReplicas: 2");
      expect(win.promptPrefix).toContain("EU West Postmortem");

      const prompt = buildReviewPrompt("--- a/config.ts\n+++ b/config.ts\n- minReplicas: 2\n+ minReplicas: 0", "check SLA");
      expect(prompt).toContain("PROPOSED GIT DIFF");
      expect(prompt).toContain("check SLA");
      expect(getLensById("review")?.needsDiff).toBe(true);
      expect(getLensById("roast")?.label).toBe("Mentat Roast Me");
      expect(getLensById("judge")?.label).toBe("Judge Competence");
      expect(FLAGSHIP_LENSES.length).toBe(9);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("session IDs and KV cache keys are deterministic across fresh clones regardless of filesystem mtime", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mentat-mtime-invariance-"));
    try {
      const repoA = path.join(tmp, "pi-agent");
      const repoB = path.join(tmp, "maitake");
      fs.mkdirSync(repoA);
      fs.mkdirSync(repoB);

      const fOlder = path.join(repoA, "a-older.jsonl");
      const fNewer = path.join(repoB, "b-newer.jsonl");
      fs.writeFileSync(
        fOlder,
        JSON.stringify({ role: "assistant", timestamp: "2026-04-10T10:00:00Z", content: "Older session record content for deterministic sort test." }) + "\n"
      );
      fs.writeFileSync(
        fNewer,
        JSON.stringify({ role: "assistant", timestamp: "2026-08-15T14:00:00Z", content: "Newer session record content for deterministic sort test." }) + "\n"
      );

      // Case 1: older file happens to have a NEWER filesystem mtime (simulating arbitrary git clone checkout order)
      const now = Date.now() / 1000;
      fs.utimesSync(fOlder, now, now);
      fs.utimesSync(fNewer, now - 7200, now - 7200);
      const cat1 = loadCorpusCatalog({ jsonlDir: tmp, workOnly: true });
      const win1 = selectAndPackWindow(cat1, { budgetTokens: 500_000 });

      // Case 2: flip filesystem mtimes completely
      fs.utimesSync(fOlder, now - 9999, now - 9999);
      fs.utimesSync(fNewer, now, now);
      const cat2 = loadCorpusCatalog({ jsonlDir: tmp, workOnly: true });
      const win2 = selectAndPackWindow(cat2, { budgetTokens: 500_000 });

      expect(cat1.sessionsNewestFirst.map((s) => `${s.fid}:${s.repo}`)).toEqual(["1:maitake", "2:pi-agent"]);
      expect(cat2.sessionsNewestFirst.map((s) => `${s.fid}:${s.repo}`)).toEqual(["1:maitake", "2:pi-agent"]);
      expect(win1.cacheKey).toBe(win2.cacheKey);
      expect(win1.promptPrefix).toBe(win2.promptPrefix);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("bundled real 3.2M+ token open-source corpus loads 3 codebases + 49 real agent sessions with zero leaks and serves web UI", async () => {
    const cat = loadCorpusCatalog({ demo: true });
    expect(cat.isDemo).toBe(true);
    expect(cat.sessionsNewestFirst.filter((s) => s.kind === "code").length).toBe(3);
    expect(cat.sessionsNewestFirst.filter((s) => s.kind === "session").length).toBe(49);
    // Must exceed regular 1M and 2M context windows (>3.0M estimated tokens)
    expect(cat.totalTokens).toBeGreaterThan(3_000_000);

    const win = selectAndPackWindow(cat, { budgetTokens: 3_600_000 });
    expect(win.selectedChronological.length).toBe(cat.sessionsNewestFirst.length);
    expect(win.selectedChronological[0]!.kind).toBe("code");
    expect(win.estTokens).toBeGreaterThan(3_000_000);

    // Zero current-machine home paths, internal sibling terms, profanity, or unredacted secrets in sessions
    const sessText = cat.sessionsNewestFirst
      .filter((s) => s.kind === "session")
      .map((s) => s.records.map((r) => r.formatted).join("\n"))
      .join("\n");
    const strictSessAudit =
      /(\/Users\/(?:alex|ale\b)|round-qa|mahadevi|bhaktiram|alexander-pa|sapho|satsang|manada|ramram|forgejo|\bgso\b|\btrek\b|\bforesight\b|\bsanga\b|\bfrontpage\b|pi-extensions|pi-durable|ramboard|hooman|motherfuck|fuck|bullshit|\b(?!shittycodingagent)shit|\bidiot|sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;
    expect(win.promptPrefix.includes(os.homedir())).toBe(false);
    expect(strictSessAudit.test(sessText)).toBe(false);

    const srv = startMentatServer(cat, 0, 3_600_000);
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const htmlRes = await fetch(`${base}/`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("SubQ Savant 1.4");
      expect(html).toContain("PR Fleet Oracle");
      expect(html).toContain("Mentat Roast Me");
      expect(html).toContain("Judge Competence");

      const lensesRes = (await (await fetch(`${base}/lenses`)).json()) as {
        ok: boolean;
        lenses: { id: string }[];
        sampleDiff: string;
      };
      expect(lensesRes.ok).toBe(true);
      expect(lensesRes.lenses.length).toBe(9);
      expect(lensesRes.sampleDiff).toContain("StampDocID");
      expect(lensesRes.sampleDiff).toContain("viewsProjectId");

      const health = (await (await fetch(`${base}/health`)).json()) as {
        ok: boolean;
        isDemo: boolean;
        maxTokens: number;
        sessions: { kind: string; repo: string }[];
      };
      expect(health.ok).toBe(true);
      expect(health.isDemo).toBe(true);
      expect(health.maxTokens).toBeGreaterThan(3_000_000);
      expect(health.sessions.filter((s) => s.kind === "code").length).toBe(3);

      // PR Fleet Oracle lens requires a diff payload
      const badReview = await fetch(`${base}/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lens: "review", diff: "" }),
      });
      expect(badReview.status).toBe(400);

      const firstId = win.selectedChronological[0]!.records[0]!.id;
      const recRes = await fetch(`${base}/record/${encodeURIComponent(firstId)}`);
      expect(recRes.status).toBe(200);
      const missRes = await fetch(`${base}/record/S999:C999999`);
      expect(missRes.status).toBe(404);
    } finally {
      srv.stop(true);
    }
  });

  test("builds pure static Cloudflare Pages dist bundle without private paths", () => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), "mentat-static-"));
    try {
      const built = buildStaticSite(tmpDist);
      expect(built.entryCount).toBe(52);
      expect(built.fileCount).toBe(52);
      expect(built.replayCount).toBe(9);

      for (const l of FLAGSHIP_LENSES) {
        const repPath = path.join(tmpDist, "demo", "replays", `${l.id}.json`);
        expect(fs.existsSync(repPath)).toBe(true);
        const repRaw = fs.readFileSync(repPath, "utf8");
        expect(repRaw.includes(os.homedir())).toBe(false);
        const rep = JSON.parse(repRaw) as {
          lens: string;
          answer: string;
          fts: { hits: unknown[] };
          done: { inputTokens: number; citations: unknown[] };
        };
        expect(rep.lens).toBe(l.id);
        expect(rep.answer.length).toBeGreaterThan(200);
        expect(rep.done.inputTokens).toBeGreaterThan(3_000_000);
        expect(rep.done.citations.length).toBeGreaterThan(5);
      }

      const indexHtml = fs.readFileSync(path.join(tmpDist, "index.html"), "utf8");
      expect(indexHtml).toContain('"mode":"static"');
      expect(indexHtml).toContain("Mentat Roast Me");
      expect(indexHtml).toContain("Judge Competence");
      expect(indexHtml).toContain("assets/browser-engine.js");
      expect(indexHtml).toContain("assets/plates.css");

      const headers = fs.readFileSync(path.join(tmpDist, "_headers"), "utf8");
      expect(headers).toContain("Cache-Control");

      expect(fs.existsSync(path.join(tmpDist, "assets", "browser-engine.js"))).toBe(true);
      expect(fs.existsSync(path.join(tmpDist, "assets", "plates.css"))).toBe(true);
      expect(fs.existsSync(path.join(tmpDist, "assets", "console.js"))).toBe(true);
      expect(fs.existsSync(path.join(tmpDist, "assets", "console.css"))).toBe(true);

      const manifestRaw = fs.readFileSync(path.join(tmpDist, "demo", "manifest.json"), "utf8");
      expect(manifestRaw.includes(os.homedir())).toBe(false);
      const manifest = JSON.parse(manifestRaw) as {
        sessions: { kind: string }[];
        files: { kind: string; path: string }[];
      };
      expect(manifest.sessions.length).toBe(52);
      expect(manifest.sessions.filter((s) => s.kind === "code").length).toBe(3);
      expect(manifest.files.length).toBe(52);
      expect(manifest.files.filter((f) => f.kind === "codepack").length).toBe(3);
      for (const item of manifest.files) {
        expect(fs.existsSync(path.join(tmpDist, "demo", item.path))).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });
});
