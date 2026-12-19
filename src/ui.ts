import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { CorpusCatalog } from "./corpus.ts";
import { FLAGSHIP_LENSES } from "./lenses.ts";

// The console supports both single-HTML server responses (via `mentat serve`) and static Cloudflare Pages builds
// (`bun run build:static` -> dist/). Assets live as plain files beside this module (src/ui/, src/assets/).
export const UI_DIR = path.join(import.meta.dir, "ui");
export const FONT_DIR = path.join(import.meta.dir, "assets", "fonts");
export const PLATE_DIR = path.join(import.meta.dir, "assets", "plates");

const LATIN = "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
const LATIN_EXT = "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF";

// Akshar (display, packet labels, numerals), Hind (interface and answer text), Fragment Mono (record ids).
export const FONTS: { family: string; file: string; weight: string; range?: string }[] = [
  { family: "Akshar", file: "akshar-latin.woff2", weight: "300 700", range: LATIN },
  { family: "Akshar", file: "akshar-latin-ext.woff2", weight: "300 700", range: LATIN_EXT },
  { family: "Hind", file: "hind-400-latin.woff2", weight: "400", range: LATIN },
  { family: "Hind", file: "hind-400-latin-ext.woff2", weight: "400", range: LATIN_EXT },
  { family: "Hind", file: "hind-500-latin.woff2", weight: "500", range: LATIN },
  { family: "Hind", file: "hind-500-latin-ext.woff2", weight: "500", range: LATIN_EXT },
  { family: "Hind", file: "hind-600-latin.woff2", weight: "600", range: LATIN },
  { family: "Hind", file: "hind-600-latin-ext.woff2", weight: "600", range: LATIN_EXT },
  { family: "Fragment Mono", file: "fragment-mono.woff2", weight: "400" },
];

// Generated raster plates (see DESIGN.md): one printed packet per repo colour, the shop, the shelf plank,
// the citation seals, the keyword sticker, the certification stamp and the tab stamp (ink masks the page tints).
export const PLATES: Record<string, string> = {
  shop: "shop.webp",
  shelf: "shelf.webp",
  "seal-ink": "seal-ink.webp",
  "seal-red": "seal-red.webp",
  "kw-sticker": "kw-sticker.webp",
  "cert-stamp": "cert-stamp.webp",
  "tab-stamp": "tab-stamp.webp",
  "packet-code": "packet-code.webp",
  "packet-gpu-renderer": "packet-gpu-renderer.webp",
  "packet-deploy-infra": "packet-deploy-infra.webp",
  "packet-telemetry-sdk": "packet-telemetry-sdk.webp",
  "packet-sync-daemon": "packet-sync-daemon.webp",
  "packet-edge-proxy": "packet-edge-proxy.webp",
  "packet-cli-workbench": "packet-cli-workbench.webp",
};

let assets: { css: string; engineJs: string; js: string; head: string } | null = null;

function loadAssets() {
  if (assets) return assets;
  const fontFaces = FONTS.map((f) => {
    const b64 = readFileSync(path.join(FONT_DIR, f.file)).toString("base64");
    return `@font-face{font-family:"${f.family}";src:url(data:font/woff2;base64,${b64}) format("woff2");font-weight:${f.weight};font-style:normal;font-display:swap${f.range ? `;unicode-range:${f.range}` : ""}}`;
  }).join("\n");
  const plateVars = Object.entries(PLATES).map(([name, file]) => {
    const b64 = readFileSync(path.join(PLATE_DIR, file)).toString("base64");
    return `--plate-${name}:url(data:image/webp;base64,${b64});`;
  }).join("\n");
  assets = {
    css: readFileSync(path.join(UI_DIR, "console.css"), "utf8"),
    engineJs: readFileSync(path.join(UI_DIR, "browser-engine.js"), "utf8"),
    js: readFileSync(path.join(UI_DIR, "console.js"), "utf8"),
    head: `${fontFaces}\n:root{\n${plateVars}\n}`,
  };
  return assets;
}

/** Generate cacheable external CSS referencing `./fonts/*` and `./plates/*` for static Cloudflare Pages deployment. */
export function renderStaticPlatesCss(): string {
  const fontFaces = FONTS.map(
    (f) =>
      `@font-face{font-family:"${f.family}";src:url(./fonts/${f.file}) format("woff2");font-weight:${f.weight};font-style:normal;font-display:swap${f.range ? `;unicode-range:${f.range}` : ""}}`
  ).join("\n");
  const plateVars = Object.entries(PLATES)
    .map(([name, file]) => `--plate-${name}:url(./plates/${file});`)
    .join("\n");
  return `${fontFaces}\n:root{\n${plateVars}\n}\n`;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

export function renderMentatUiHtml(
  catalog: CorpusCatalog | null,
  defaultBudget: number,
  sampleDiff = "",
  opts: { staticMode?: boolean } = {}
): string {
  const staticMode = Boolean(opts.staticMode);
  const boot = JSON.stringify({
    mode: staticMode ? "static" : "server",
    isDemo: catalog ? catalog.isDemo : true,
    defaultBudget,
    lenses: FLAGSHIP_LENSES,
    sampleDiff,
  }).replace(/</g, "\\u003c");

  const loaded = loadAssets();
  const platesHash = staticMode ? shortHash(renderStaticPlatesCss()) : "";
  const cssHash = staticMode ? shortHash(loaded.css) : "";
  const engHash = staticMode ? shortHash(loaded.engineJs) : "";
  const jsHash = staticMode ? shortHash(loaded.js) : "";

  const stylesBlock = staticMode
    ? `<link rel="stylesheet" href="./assets/plates.css?v=${platesHash}" />\n<link rel="stylesheet" href="./assets/console.css?v=${cssHash}" />`
    : `<style>\n${loaded.head}\n${loaded.css}\n</style>`;

  const scriptsBlock = staticMode
    ? `<script defer src="./assets/browser-engine.js?v=${engHash}"></script>\n<script defer src="./assets/console.js?v=${jsHash}"></script>`
    : `<script>\n${loaded.engineJs}\n</script>\n<script>\n${loaded.js}\n</script>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Mentat · SubQ Savant 1.4 over code, docs and agent sessions</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='6' fill='%23180e09'/><text x='16' y='23' font-family='serif' font-weight='bold' font-size='22' text-anchor='middle' fill='%23f0b44a'>M</text></svg>" />
${stylesBlock}
</head>
<body>
<div class="app" id="app" data-state="ask">
  <div class="backdrop" aria-hidden="true"></div>

  <header class="top">
    <a class="wm-sm" id="homeLink" href="/">Mentat</a>
    <div class="slot" id="slot"></div>
    <div class="tools">
      <span class="chip-model">subq-savant-1.4&nbsp;<span class="dim">· 4M context</span></span>
      <button class="btn-ghost" id="keyBtn" type="button" hidden aria-haspopup="dialog" aria-controls="side">API key</button>
      <button class="btn-ghost" id="ctxBtn" type="button" aria-haspopup="dialog" aria-controls="side">In context</button>
    </div>
  </header>

  <section class="ask" id="ask" aria-labelledby="appTitle">
    <h1 class="wordmark" id="appTitle">Mentat</h1>
    <p class="pitch">Ask one question across your code, docs and every agent session of the day.<br />Savant 1.4 reads all of it at once and cites every claim, <b>checked on disk</b>.</p>
    <form class="composer" id="composer" autocomplete="off">
      <div class="attach" id="attach" hidden>
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M8 12.5 14.5 6a3 3 0 0 1 4.2 4.2l-8 8a4.5 4.5 0 0 1-6.4-6.4L12 4.3" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <span id="attachText"></span>
        <button class="linkish" type="button" id="attachView">View</button>
        <button class="x" type="button" id="attachX" aria-label="Remove the diff">×</button>
      </div>
      <label class="sr" for="q">Your question</label>
      <textarea id="q" rows="1" placeholder="Ask about your code, docs and agent sessions…"></textarea>
      <div class="bar">
        <button class="icon-btn" type="button" id="attachBtn" aria-label="Attach a git diff" title="Attach a git diff"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round"/></svg></button>
        <span class="hint">Enter to send · Shift+Enter for a new line</span>
        <button class="stop" type="button" id="stop">Stop</button>
        <button class="send" type="submit" id="send" aria-label="Ask Savant 1.4" title="Ask Savant 1.4" disabled><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" stroke="currentColor" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      </div>
    </form>
    <div class="chips" id="chips" role="group" aria-label="Examples"></div>
    <button class="context" id="ctxLine" type="button" aria-haspopup="dialog" aria-controls="side">Loading the workspace…</button>
    <div class="drop-row" id="dropRow">
      <span>Add your own sessions or code. Files stay in this browser: </span>
      <button class="linkish" type="button" id="pickFilesBtn">Choose files</button>
      <span> · </span>
      <button class="linkish" type="button" id="pickFolderBtn">Folder</button>
      <input class="sr" id="fileInput" type="file" multiple />
      <input class="sr" id="dirInput" type="file" webkitdirectory multiple />
    </div>
  </section>

  <section class="answer" id="answer" aria-label="Answer">
    <div class="head">
      <div class="tabs" role="tablist" aria-label="Savant's answer and the keyword search baseline">
        <button class="tab" id="tabS" type="button" role="tab" aria-selected="true" aria-controls="panelS">Savant 1.4</button>
        <button class="tab" id="tabK" type="button" role="tab" aria-selected="false" aria-controls="panelK" tabindex="-1">Keyword search</button>
      </div>
      <p class="status" id="status" aria-live="polite"></p>
      <span class="timer" id="timer"></span>
    </div>
    <div class="scroll" id="scroll">
      <div class="panel" id="panelS" role="tabpanel" aria-labelledby="tabS">
        <p class="banner" id="banner" role="alert" hidden></p>
        <div class="md" id="md"></div>
        <section class="sources" id="sources" aria-labelledby="srcTitle">
          <div class="src-head">
            <div>
              <h2 id="srcTitle">Where this answer comes from</h2>
              <div class="legend" id="legend"></div>
            </div>
            <div class="stamp" id="stamp" hidden><b id="stampN"></b><span>found on disk</span></div>
          </div>
          <div class="shelf" id="shelf"></div>
          <p class="facts" id="facts"></p>
        </section>
      </div>
      <div class="panel" id="panelK" role="tabpanel" aria-labelledby="tabK" hidden></div>
    </div>
  </section>

  <div class="scrim" id="scrim"></div>
  <aside class="side" id="side" role="dialog" aria-modal="true" aria-labelledby="sideTitle" aria-hidden="true" inert></aside>
</div>

<script id="boot" type="application/json">${boot}</script>
${scriptsBlock}
</body>
</html>`;
}
