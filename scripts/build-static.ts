import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_TOKEN_BUDGET,
  getBundledDemoCodeDir,
  getBundledDemoDiffPath,
  getBundledDemoDir,
  loadCorpusCatalog,
} from "../src/corpus.ts";
import { FONT_DIR, PLATE_DIR, UI_DIR, renderMentatUiHtml, renderStaticPlatesCss } from "../src/ui.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const DIST_DIR = path.join(ROOT, "dist");

function walkGzFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkGzFiles(full));
    else if (ent.isFile() && ent.name.endsWith(".gz")) out.push(full);
  }
  return out.sort();
}

export function buildStaticSite(outDir = DIST_DIR) {
  fs.rmSync(outDir, { recursive: true, force: true });
  const assetsDir = path.join(outDir, "assets");
  const fontsOut = path.join(assetsDir, "fonts");
  const platesOut = path.join(assetsDir, "plates");
  const demoOut = path.join(outDir, "demo");
  fs.mkdirSync(fontsOut, { recursive: true });
  fs.mkdirSync(platesOut, { recursive: true });
  fs.mkdirSync(demoOut, { recursive: true });

  // Copy UI assets + generate cacheable CSS
  for (const file of ["console.css", "console.js", "browser-engine.js"]) {
    fs.copyFileSync(path.join(UI_DIR, file), path.join(assetsDir, file));
  }
  fs.writeFileSync(path.join(assetsDir, "plates.css"), renderStaticPlatesCss(), "utf8");

  for (const f of fs.readdirSync(FONT_DIR)) {
    fs.copyFileSync(path.join(FONT_DIR, f), path.join(fontsOut, f));
  }
  for (const f of fs.readdirSync(PLATE_DIR)) {
    fs.copyFileSync(path.join(PLATE_DIR, f), path.join(platesOut, f));
  }

  // Copy bundled gzipped demo corpus & write lightweight static manifest
  const catalog = loadCorpusCatalog({ demo: true });
  const diffPath = getBundledDemoDiffPath();
  const sampleDiff = fs.existsSync(diffPath) ? fs.readFileSync(diffPath, "utf8") : "";

  const demoSessSrc = getBundledDemoDir();
  const demoCodeSrc = getBundledDemoCodeDir();
  const files: { path: string; kind: "session" | "codepack"; repo: string; mtimeMs: number }[] = [];

  for (const srcFile of walkGzFiles(demoSessSrc)) {
    const rel = path.relative(demoSessSrc, srcFile).replace(/\\/g, "/");
    const dst = path.join(demoOut, "sessions", rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(srcFile, dst);
    const repo = rel.split("/")[0] || "session";
    files.push({ path: `sessions/${rel}`, kind: "session", repo, mtimeMs: fs.statSync(srcFile).mtimeMs });
  }

  for (const srcFile of walkGzFiles(demoCodeSrc)) {
    const rel = path.relative(demoCodeSrc, srcFile).replace(/\\/g, "/");
    const dst = path.join(demoOut, "code", rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(srcFile, dst);
    const repo = path.basename(rel, ".codepack.jsonl.gz");
    files.push({ path: `code/${rel}`, kind: "codepack", repo, mtimeMs: fs.statSync(srcFile).mtimeMs });
  }

  // Copy recorded Savant runs (demo/replays/*.json) for zero-key static replay
  const replaysSrc = path.join(ROOT, "demo", "replays");
  const replaysOut = path.join(demoOut, "replays");
  let replayCount = 0;
  if (fs.existsSync(replaysSrc)) {
    fs.mkdirSync(replaysOut, { recursive: true });
    for (const f of fs.readdirSync(replaysSrc).sort()) {
      if (!f.endsWith(".json")) continue;
      fs.copyFileSync(path.join(replaysSrc, f), path.join(replaysOut, f));
      replayCount++;
    }
  }

  const manifest = {
    ok: true,
    isDemo: true,
    defaultBudget: DEFAULT_TOKEN_BUDGET,
    maxTokens: catalog.totalTokens,
    sampleDiff,
    sessions: catalog.sessionsNewestFirst.map((s) => ({
      fid: s.fid,
      kind: s.kind,
      repo: s.repo,
      title: s.title,
      startTs: s.startTs,
      endTs: s.endTs,
      chunkCount: s.chunkCount,
      tokens: s.tokens,
    })),
    files,
  };
  fs.writeFileSync(path.join(demoOut, "manifest.json"), JSON.stringify(manifest), "utf8");

  // Write static HTML entry + Cloudflare Pages CDN cache headers
  const html = renderMentatUiHtml(catalog, DEFAULT_TOKEN_BUDGET, sampleDiff, { staticMode: true });
  fs.writeFileSync(path.join(outDir, "index.html"), html, "utf8");

  fs.writeFileSync(
    path.join(outDir, "_headers"),
    [
      "/assets/fonts/*",
      "  Cache-Control: public, max-age=31536000, immutable",
      "",
      "/assets/plates/*",
      "  Cache-Control: public, max-age=31536000, immutable",
      "",
      "/assets/*",
      "  Cache-Control: public, max-age=300, must-revalidate",
      "",
      "/demo/code/*",
      "  Cache-Control: public, max-age=31536000, immutable",
      "",
      "/demo/sessions/*",
      "  Cache-Control: public, max-age=31536000, immutable",
      "",
      "/demo/replays/*",
      "  Cache-Control: public, max-age=300, stale-while-revalidate=600",
      "",
      "/demo/manifest.json",
      "  Cache-Control: public, max-age=60, stale-while-revalidate=300",
      "",
      "/index.html",
      "  Cache-Control: public, max-age=60, stale-while-revalidate=300",
      "",
    ].join("\n"),
    "utf8"
  );

  return { outDir, entryCount: catalog.sessionsNewestFirst.length, fileCount: files.length, replayCount, htmlBytes: html.length };
}

if (import.meta.main) {
  const res = buildStaticSite();
  console.log(
    `[build:static] Wrote Cloudflare Pages static bundle to ${res.outDir} (${res.entryCount} entries, ${res.fileCount} demo .gz files, ${res.replayCount} replays, ${(res.htmlBytes / 1000).toFixed(1)} KB index.html)`
  );
}
