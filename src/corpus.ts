import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rankFuzzy } from "./fuzzy.ts";

export const SAVANT_MAX_CONTEXT_TOKENS = 4_000_000;
export const DEFAULT_TOKEN_BUDGET = 3_600_000;
// Calibrated on subq-savant-1.4: 6,097,200 scrubbed chars measured 1,814,512 input tokens (3.36 chars/tok)
export const CHARS_PER_TOKEN = 3.36;

export const DEFAULT_EXCLUDED_TERMS = ["private", "personal"];

export const WORK_ONLY_EXCLUDED_TERMS = [
  "voice call",
  "group call",
  "morning call",
  "phone call",
  "whatsapp",
  "imessage",
  "telegram",
  "direct-message",
  "private",
  "personal",
  "sleep",
];

const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const SECRET_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{12,}|gho_[a-zA-Z0-9]{12,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|eyJ[a-zA-Z0-9_-]{15,}\.[a-zA-Z0-9_-]{10,}(?:\.[a-zA-Z0-9_-]{6,})?)\b/g;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}\b/g;
const PAUSE_RE = /\[(?:pause|breath|sigh|laugh)[^\]]*\]/g;
const STAR_REPEAT_RE = /\*…[^*\n]{10,}\*\s*/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const XML_WRAPPER_RE =
  /<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|SYSTEM_MESSAGE|system-reminder)[^>]*>/g;

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go", ".zig", ".c", ".cc", ".cpp", ".h", ".hpp",
  ".wgsl", ".metal", ".glsl", ".sql", ".sh", ".bash", ".zsh", ".toml", ".yaml", ".yml", ".json", ".tf", ".tfvars",
  ".nix", ".md", ".txt", ".dockerfile", ".env.example",
]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", ".next", ".venv", "__pycache__", "coverage"]);
const SKIP_FILES = new Set(["package-lock.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "SUBMISSION-DRAFT.md"]);

export function scrubTranscriptText(raw: string): string {
  const preCleaned = raw
    .replace(PRIVATE_KEY_RE, "[redacted-private-key]")
    .replace(XML_WRAPPER_RE, "")
    .replace(PAUSE_RE, "")
    .replace(STAR_REPEAT_RE, "");

  // Keep (also heard: ...) when it differs from the preceding phrase (useful for ASR-mishear audits),
  // strip only when it merely repeats the same words.
  const dedupedAsr = preCleaned.replace(/([^\n(]{1,120}?)\s*\(also heard:\s*([^)]*)\)/gi, (_full, before, alt) => {
    const normA = String(before).toLowerCase().replace(/[^a-z0-9]/g, "");
    const normB = String(alt).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!normB || normA.endsWith(normB) || normB === normA) return String(before).trimEnd();
    return `${String(before).trimEnd()} (also heard: ${String(alt).trim()})`;
  });

  return dedupedAsr
    .replace(EMAIL_RE, "<email>")
    .replace(BEARER_RE, "$1[redacted]")
    .replace(SECRET_RE, "[redacted]")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseTokenBudget(raw: string | number | undefined, fallback = DEFAULT_TOKEN_BUDGET): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "number") return Math.max(10_000, Math.min(3_850_000, Math.round(raw)));
  const s = String(raw).trim().toLowerCase().replace(/,/g, "").replace(/_/g, "");
  const m = /^([0-9]*\.?[0-9]+)\s*([km])?(?:tok|tokens)?$/.exec(s);
  if (!m) throw new Error(`Invalid token budget '${raw}' (examples: 3m, 1.5m, 500k, 2000000)`);
  const val = Number(m[1]);
  const mult = m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1_000 : 1;
  return Math.max(10_000, Math.min(3_850_000, Math.round(val * mult)));
}

export function formatLocalTime(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

export type SessionKind = "session" | "code" | "doc";

export interface TranscriptRecord {
  id: string; // S<fid>:C<cid>
  fid: number;
  cid: number;
  ts: number;
  isoUtc: string;
  repo: string;
  title: string;
  text: string;
  formatted: string;
}

export interface SessionEntry {
  fid: number;
  kind: SessionKind;
  repo: string;
  title: string;
  startTs: number;
  endTs: number;
  chunkCount: number;
  chars: number;
  tokens: number;
  records: TranscriptRecord[];
}

export interface CorpusCatalog {
  sourceLabel: string;
  isDemo: boolean;
  sessionsNewestFirst: SessionEntry[];
  recordMap: Map<string, TranscriptRecord>;
  recordByChunkId: Map<number, TranscriptRecord>;
  totalTokens: number;
}

export interface LoadOptions {
  indexDbPath?: string;
  jsonlDir?: string;
  codeDirs?: string[];
  demo?: boolean;
  workOnly?: boolean;
  maxCatalogTokens?: number;
  excludeTerms?: string[];
}

export function getBundledDemoDir(): string {
  return path.resolve(import.meta.dir, "..", "demo", "sessions");
}

export function getBundledDemoCodeDir(): string {
  return path.resolve(import.meta.dir, "..", "demo", "code");
}

export function getBundledDemoDiffPath(): string {
  return path.resolve(import.meta.dir, "..", "demo", "sample-pr.diff");
}

function resolveUserPath(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : path.resolve(p);
}

function dirHasIngestibleFiles(dir: string, depth = 0): boolean {
  if (depth > 3 || !fs.existsSync(dir)) return false;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile() && (ent.name.endsWith(".jsonl") || ent.name.endsWith(".md") || ent.name.endsWith(".txt"))) {
        return true;
      }
      if (ent.isDirectory() && !SKIP_DIRS.has(ent.name)) {
        if (dirHasIngestibleFiles(path.join(dir, ent.name), depth + 1)) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function matchesExcluded(text: string, excluded: string[]): boolean {
  const norm = text.toLowerCase().replace(/[-_]+/g, " ");
  return excluded.some((term) => term && norm.includes(term.replace(/[-_]+/g, " ")));
}

function buildExcludedList(opts: LoadOptions): string[] {
  const envExcludes = (process.env.MENTAT_EXCLUDE ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const base = opts.excludeTerms ?? DEFAULT_EXCLUDED_TERMS;
  const work = opts.workOnly ? WORK_ONLY_EXCLUDED_TERMS : [];
  return [...new Set([...base, ...work, ...envExcludes].map((x) => x.toLowerCase()).filter(Boolean))];
}

function mergeCodeDirectories(base: CorpusCatalog, codeDirs: string[], excluded: string[], maxExtraChars: number): CorpusCatalog {
  if (codeDirs.length === 0) return base;
  const sessions = [...base.sessionsNewestFirst];
  const recordMap = new Map(base.recordMap);
  const recordByChunkId = new Map(base.recordByChunkId);
  const seenChunkIds = new Set<number>(recordByChunkId.keys());

  let nextFid = sessions.reduce((m, s) => Math.max(m, s.fid), 0) + 1;
  let addedChars = 0;
  const addedLabels: string[] = [];

  // Expand any directory that holds pre-packed *.codepack.jsonl.gz archives into individual targets
  const expandedTargets: string[] = [];
  for (const rawDir of codeDirs) {
    const resolved = resolveUserPath(rawDir);
    if (!fs.existsSync(resolved)) continue;
    const st = fs.statSync(resolved);
    if (st.isDirectory()) {
      const packs = fs
        .readdirSync(resolved)
        .filter((n) => n.endsWith(".codepack.jsonl.gz"))
        .sort();
      if (packs.length > 0) {
        for (const p of packs) expandedTargets.push(path.join(resolved, p));
        continue;
      }
    }
    expandedTargets.push(resolved);
  }

  for (const root of expandedTargets) {
    if (addedChars >= maxExtraChars) break;
    if (!fs.existsSync(root)) continue;
    const rootStat = fs.statSync(root);
    const isCodepack = rootStat.isFile() && root.endsWith(".codepack.jsonl.gz");
    if (!rootStat.isDirectory() && !isCodepack) continue;

    const repoName = isCodepack ? path.basename(root, ".codepack.jsonl.gz") : path.basename(root);
    addedLabels.push(repoName);

    const sourceFiles: { rel: string; ts: number; rawText: string }[] = [];
    if (isCodepack) {
      const decompressed = Buffer.from(Bun.gunzipSync(fs.readFileSync(root))).toString("utf8");
      for (const line of decompressed.split("\n")) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as { path: string; ts?: number; content: string };
          if (!obj.path || !obj.content) continue;
          if (matchesExcluded(obj.path, excluded)) continue;
          sourceFiles.push({
            rel: obj.path,
            ts: typeof obj.ts === "number" && obj.ts > 0 ? obj.ts : 1_785_000_000_000,
            rawText: obj.content,
          });
        } catch {
          /* skip malformed pack line */
        }
      }
      sourceFiles.sort((a, b) => a.rel.localeCompare(b.rel));
    } else {
      // Prefer `git ls-files` inside git repos so .gitignore is automatically respected
      let relFiles: string[] = [];
      if (fs.existsSync(path.join(root, ".git"))) {
        try {
          const out = execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
          relFiles = out.split("\n").map((s) => s.trim()).filter(Boolean);
        } catch {
          relFiles = [];
        }
      }
      if (relFiles.length === 0) {
        const walked: string[] = [];
        const walk = (d: string) => {
          for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, ent.name);
            if (ent.isDirectory()) {
              if (!SKIP_DIRS.has(ent.name)) walk(full);
            } else if (ent.isFile()) {
              walked.push(path.relative(root, full));
            }
          }
        };
        walk(root);
        relFiles = walked;
      }
      relFiles.sort();

      for (const rel of relFiles) {
        const baseName = path.basename(rel);
        if (SKIP_FILES.has(baseName) || baseName.endsWith(".min.js") || baseName.endsWith(".min.css")) continue;
        const ext = path.extname(baseName).toLowerCase();
        if (!CODE_EXTENSIONS.has(ext) && baseName !== "Dockerfile" && baseName !== "Makefile") continue;
        const full = path.join(root, rel);
        if (matchesExcluded(full, excluded)) continue;
        let st: fs.Stats;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (!st.isFile() || st.size === 0 || st.size > 140_000) continue;
        let rawText: string;
        try {
          rawText = fs.readFileSync(full, "utf8");
        } catch {
          continue;
        }
        if (rawText.includes("\u0000")) continue;
        sourceFiles.push({ rel, ts: st.mtimeMs, rawText });
      }
    }

    const fid = nextFid++;
    const records: TranscriptRecord[] = [];
    let sChars = 0;
    let cid = 1;
    let tMin = Infinity;
    let tMax = 0;

    for (const sf of sourceFiles) {
      if (addedChars + sChars >= maxExtraChars) break;
      const { rel, ts, rawText } = sf;
      // Chunk large files into ~140-line blocks so citations point tightly to exact line ranges
      const lines = rawText.split("\n");
      const blockSize = 140;
      for (let start = 0; start < lines.length; start += blockSize) {
        const slice = lines.slice(start, start + blockSize).join("\n");
        const clean = scrubTranscriptText(slice);
        if (clean.length < 16) continue;
        const endLine = Math.min(lines.length, start + blockSize);
        const isoUtc = new Date(ts).toISOString();
        const shortUtc = isoUtc.slice(0, 16).replace("T", " ") + "Z";
        const id = `S${fid}:C${cid}`;
        const label = `${rel}:${start + 1}-${endLine}`;
        const formatted = `[${id} | ${shortUtc} | code:${repoName} | ${label}]\n${clean}`;
        const rec: TranscriptRecord = {
          id,
          fid,
          cid,
          ts,
          isoUtc,
          repo: repoName,
          title: `code:${repoName}`,
          text: `File: ${label}\n${clean}`,
          formatted,
        };
        records.push(rec);
        recordMap.set(id, rec);
        if (seenChunkIds.has(cid)) recordByChunkId.delete(cid);
        else {
          seenChunkIds.add(cid);
          recordByChunkId.set(cid, rec);
        }
        cid++;
        sChars += formatted.length + 2;
        if (ts < tMin) tMin = ts;
        if (ts > tMax) tMax = ts;
      }
    }

    if (records.length > 0) {
      const tokens = Math.max(80, Math.round(sChars / CHARS_PER_TOKEN));
      // Pin code snapshots to the front (newest) so they stay included inside tight token budgets
      // while still packing chronologically earliest in the Savant prefix (startTs = 1)
      sessions.unshift({
        fid,
        kind: "code",
        repo: repoName,
        title: `codebase:${repoName} (${records.length} file chunks)`,
        startTs: 1,
        endTs: tMax > 0 ? tMax : Date.now(),
        chunkCount: records.length,
        chars: sChars,
        tokens,
        records,
      });
      addedChars += sChars;
    }
  }

  return {
    sourceLabel: addedLabels.length > 0 ? `${base.sourceLabel} + code[${addedLabels.join(",")}]` : base.sourceLabel,
    isDemo: base.isDemo,
    sessionsNewestFirst: sessions,
    recordMap,
    recordByChunkId,
    totalTokens: sessions.reduce((a, s) => a + s.tokens, 0),
  };
}

export function loadCorpusCatalog(opts: LoadOptions = {}): CorpusCatalog {
  const maxCatalogTokens = opts.maxCatalogTokens ?? 3_850_000;
  const maxChars = Math.round(maxCatalogTokens * CHARS_PER_TOKEN * 1.08);
  const excluded = buildExcludedList(opts);
  const envCodeDirs = (process.env.MENTAT_CODE_DIRS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const explicitCodeDirs = [...(opts.codeDirs ?? []), ...envCodeDirs];

  let catalog: CorpusCatalog;

  if (opts.demo) {
    const demoDir = getBundledDemoDir();
    if (!fs.existsSync(demoDir)) {
      throw new Error(`Bundled demo directory not found at ${demoDir}. Run 'bun run generate-demo' first.`);
    }
    catalog = loadFromDirectory(demoDir, maxChars, excluded, true);
    const demoCode = getBundledDemoCodeDir();
    const codeList = explicitCodeDirs.length > 0 ? explicitCodeDirs : fs.existsSync(demoCode) ? [demoCode] : [];
    return mergeCodeDirectories(catalog, codeList, excluded, Math.round(maxChars * 0.55));
  }

  const explicitDir = opts.jsonlDir ?? process.env.MENTAT_DIR;
  if (explicitDir) {
    const resolved = resolveUserPath(explicitDir);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Transcript directory not found: ${resolved}`);
    }
    catalog = loadFromDirectory(resolved, maxChars, excluded, false);
    return mergeCodeDirectories(catalog, explicitCodeDirs, excluded, Math.round(maxChars * 0.45));
  }

  if (explicitCodeDirs.length > 0 && !opts.indexDbPath) {
    const empty: CorpusCatalog = {
      sourceLabel: "code-only",
      isDemo: false,
      sessionsNewestFirst: [],
      recordMap: new Map(),
      recordByChunkId: new Map(),
      totalTokens: 0,
    };
    return mergeCodeDirectories(empty, explicitCodeDirs, excluded, maxChars);
  }

  const sqlitePath =
    opts.indexDbPath ?? process.env.MENTAT_SQLITE_INDEX ?? path.join(os.homedir(), ".cache", "mentat", "index.sqlite");
  if (fs.existsSync(sqlitePath)) {
    catalog = loadFromSqliteIndex(sqlitePath, maxChars, excluded);
    return mergeCodeDirectories(catalog, explicitCodeDirs, excluded, Math.round(maxChars * 0.4));
  }

  const autoDirs = [
    path.join(os.homedir(), ".claude", "projects"),
    path.join(os.homedir(), ".codex", "sessions"),
    path.join(os.homedir(), ".pi", "agent", "sessions"),
  ];
  for (const cand of autoDirs) {
    if (dirHasIngestibleFiles(cand)) {
      catalog = loadFromDirectory(cand, maxChars, excluded, false);
      return mergeCodeDirectories(catalog, explicitCodeDirs, excluded, Math.round(maxChars * 0.4));
    }
  }

  const demoDir = getBundledDemoDir();
  if (fs.existsSync(demoDir)) {
    catalog = loadFromDirectory(demoDir, maxChars, excluded, true);
    const demoCode = getBundledDemoCodeDir();
    const codeList = explicitCodeDirs.length > 0 ? explicitCodeDirs : fs.existsSync(demoCode) ? [demoCode] : [];
    return mergeCodeDirectories(catalog, codeList, excluded, Math.round(maxChars * 0.55));
  }

  throw new Error(
    "No transcript corpus found. Pass --demo for the bundled multi-repo demo, --dir ~/.claude/projects for coding sessions, or --code ./my-repo for source code."
  );
}

function loadFromSqliteIndex(dbPath: string, maxChars: number, excluded: string[]): CorpusCatalog {
  const db = new Database(dbPath, { readonly: true });
  try {
    const fileRows = db
      .query<
        { fid: number; source: string; cwd: string; name: string; last_ts: number },
        []
      >(
        `SELECT f.id as fid, f.source as source, coalesce(f.cwd,'') as cwd, coalesce(f.name,'') as name, max(c.ts_end) as last_ts
         FROM files f
         JOIN chunks c ON c.file_id = f.id
         WHERE c.kind != 0 AND c.ts_end IS NOT NULL
         GROUP BY f.id
         ORDER BY last_ts DESC
         LIMIT 220`
      )
      .all();

    const chunkStmt = db.prepare<{ cid: number; ts: number; body: string }, [number]>(
      `SELECT c.id as cid, c.ts_end as ts, d.body as body
       FROM chunks c JOIN docs d ON d.rowid = c.id
       WHERE c.file_id = ? AND c.kind != 0 AND c.ts_end IS NOT NULL
       ORDER BY c.ts_end ASC, c.id ASC`
    );

    const sessionsNewestFirst: SessionEntry[] = [];
    const recordMap = new Map<string, TranscriptRecord>();
    const recordByChunkId = new Map<number, TranscriptRecord>();
    const seenBroadcasts = new Set<string>();
    let cumChars = 0;

    for (const f of fileRows) {
      if (cumChars >= maxChars) break;
      const low = `${f.cwd} ${f.name}`.toLowerCase();
      if (matchesExcluded(low, excluded)) continue;

      let rows = chunkStmt.all(f.fid);
      if (rows.length > 3000 && (low.includes("voice call") || low.includes("group call"))) {
        rows = rows.slice(-3000);
      }

      const repo = f.cwd ? path.basename(f.cwd) : f.source;
      const title = (f.name || `session-${f.fid}`).slice(0, 72);
      const records: TranscriptRecord[] = [];
      let sChars = 0;
      let tMin = Infinity;
      let tMax = 0;

      for (const r of rows) {
        if (!r.body) continue;
        const clean = scrubTranscriptText(r.body);
        if (clean.length < 16) continue;

        const sig = clean.slice(0, 140);
        if (clean.length >= 80 && (clean.includes("started speaking:") || low.includes("call"))) {
          if (seenBroadcasts.has(sig)) continue;
          seenBroadcasts.add(sig);
        }

        const isoUtc = new Date(r.ts).toISOString();
        const shortUtc = isoUtc.slice(0, 16).replace("T", " ") + "Z";
        const id = `S${f.fid}:C${r.cid}`;
        const formatted = `[${id} | ${shortUtc} | ${repo} | ${title.slice(0, 48)}]\n${clean}`;
        const rec: TranscriptRecord = {
          id,
          fid: f.fid,
          cid: r.cid,
          ts: r.ts,
          isoUtc,
          repo,
          title,
          text: clean,
          formatted,
        };
        records.push(rec);
        recordMap.set(id, rec);
        recordByChunkId.set(r.cid, rec);
        sChars += formatted.length + 2;
        if (r.ts < tMin) tMin = r.ts;
        if (r.ts > tMax) tMax = r.ts;
      }

      if (records.length === 0) continue;
      const tokens = Math.max(80, Math.round(sChars / CHARS_PER_TOKEN));
      sessionsNewestFirst.push({
        fid: f.fid,
        kind: "session",
        repo,
        title,
        startTs: tMin,
        endTs: tMax,
        chunkCount: records.length,
        chars: sChars,
        tokens,
        records,
      });
      cumChars += sChars;
    }

    return {
      sourceLabel: dbPath,
      isDemo: false,
      sessionsNewestFirst,
      recordMap,
      recordByChunkId,
      totalTokens: sessionsNewestFirst.reduce((a, s) => a + s.tokens, 0),
    };
  } finally {
    db.close();
  }
}

function extractTextFromJsonlRecord(obj: Record<string, unknown>): string {
  if (obj.type === "custom" || (obj.type === "custom_message" && obj.display === false)) {
    return "";
  }
  const msg = (obj.message && typeof obj.message === "object" ? obj.message : undefined) as
    | Record<string, unknown>
    | undefined;
  const payload = (obj.payload && typeof obj.payload === "object" ? obj.payload : undefined) as
    | Record<string, unknown>
    | undefined;

  const role = String(obj.role ?? msg?.role ?? payload?.role ?? obj.type ?? "");
  if (role === "tool" || role === "system" || role === "progress" || role === "file-history-snapshot") {
    return "";
  }
  if (role === "toolResult") {
    if (msg?.isError) {
      const errContent = msg.content;
      const errText = Array.isArray(errContent)
        ? errContent.map((p) => (p && typeof p === "object" ? String((p as Record<string, unknown>).text ?? "") : "")).join(" ")
        : String(errContent ?? "");
      return errText.trim() ? `[tool_error] ${errText.trim().slice(0, 400)}` : "";
    }
    return "";
  }

  const content = obj.content ?? msg?.content ?? payload?.content ?? obj.text ?? "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (p.type === "text" || p.type === "input_text" || p.type === "output_text") {
            return String(p.text ?? "");
          }
          if ((p.type === "tool_use" || p.type === "toolCall") && p.name) {
            const inp = (p.input ?? p.arguments ?? {}) as Record<string, unknown>;
            const target = inp.path ?? inp.file_path ?? inp.command ?? "";
            return target ? `[${String(p.name)} ${String(target).replace(/\s+/g, " ").slice(0, 160)}]` : "";
          }
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function loadFromDirectory(rootDir: string, maxChars: number, excluded: string[], isDemo: boolean): CorpusCatalog {
  const files: { filePath: string; relPath: string; mtimeMs: number; kind: SessionKind; isGz: boolean }[] = [];
  function walk(dir: string) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(full);
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        const isJsonlGz = lower.endsWith(".jsonl.gz");
        const isJsonl = lower.endsWith(".jsonl") || isJsonlGz;
        const isDoc = lower.endsWith(".md") || lower.endsWith(".txt") || lower.endsWith(".log");
        if (!isJsonl && !isDoc) continue;
        if (matchesExcluded(full, excluded)) continue;
        const st = fs.statSync(full);
        if (st.size === 0 || (isDoc && st.size > 500_000)) continue;
        files.push({
          filePath: full,
          relPath: path.relative(rootDir, full).replace(/\\/g, "/"),
          mtimeMs: st.mtimeMs,
          kind: isJsonl ? "session" : "doc",
          isGz: isJsonlGz,
        });
      }
    }
  }
  walk(rootDir);
  // Pre-sort by mtime descending only when capping large >260-file raw directories;
  // final session ordering below is strictly deterministic by content timestamp + relative path.
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));

  interface ParsedCandidate {
    relPath: string;
    kind: SessionKind;
    repo: string;
    title: string;
    startTs: number;
    endTs: number;
    sortTs: number;
    rawRecords: { cid: number; ts: number; isoUtc: string; shortUtc: string; clean: string }[];
  }

  const candidates: ParsedCandidate[] = [];
  for (const f of files.slice(0, 240)) {
    let repo = path.basename(path.dirname(f.filePath));
    if (repo.startsWith("-") && repo.includes("-")) {
      const segs = repo.split("-").filter(Boolean);
      if (segs.length > 0) repo = segs[segs.length - 1]!;
    }
    const baseNoGz = f.isGz ? f.filePath.slice(0, -3) : f.filePath;
    const ext = path.extname(baseNoGz);
    let title = path.basename(baseNoGz, ext).slice(0, 68);
    const rawContent = f.isGz
      ? Buffer.from(Bun.gunzipSync(fs.readFileSync(f.filePath))).toString("utf8")
      : fs.readFileSync(f.filePath, "utf8");

    const rawRecords: { cid: number; ts: number; isoUtc: string; shortUtc: string; clean: string }[] = [];
    let tMin = Infinity;
    let tMax = 0;
    let hasContentTs = false;

    if (f.kind === "doc") {
      const paras = rawContent.split(/\n{2,}/);
      let buf = "";
      let cid = 1;
      const flush = () => {
        const clean = scrubTranscriptText(buf);
        buf = "";
        if (clean.length < 16) return;
        const ts = f.mtimeMs;
        const isoUtc = new Date(ts).toISOString();
        const shortUtc = isoUtc.slice(0, 16).replace("T", " ") + "Z";
        rawRecords.push({ cid: cid++, ts, isoUtc, shortUtc, clean });
        if (ts < tMin) tMin = ts;
        if (ts > tMax) tMax = ts;
      };
      for (const p of paras) {
        if (buf.length + p.length > 2200 && buf.length > 0) flush();
        buf = buf ? `${buf}\n\n${p}` : p;
      }
      if (buf) flush();
    } else {
      const lines = rawContent.split("\n").filter(Boolean);
      lines.forEach((line, lIdx) => {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj.type === "session_info" && typeof obj.name === "string" && obj.name.trim()) {
            title = scrubTranscriptText(obj.name.trim()).slice(0, 68);
            return;
          }
          if (typeof obj.title === "string" && obj.title.trim() && lIdx === 0) {
            title = scrubTranscriptText(obj.title.trim()).slice(0, 68);
          }
          if (typeof obj.cwd === "string" && obj.cwd.trim() && repo === path.basename(rootDir)) {
            repo = path.basename(obj.cwd.trim());
          }
          const txt = extractTextFromJsonlRecord(obj);
          if (!txt) return;
          const clean = scrubTranscriptText(txt);
          if (clean.length < 16) return;

          const rawTs = obj.timestamp ?? (obj.message as Record<string, unknown> | undefined)?.timestamp;
          const parsedTs =
            typeof rawTs === "number"
              ? rawTs
              : typeof rawTs === "string"
              ? new Date(rawTs).getTime()
              : NaN;
          const validTs = Number.isFinite(parsedTs) && parsedTs > 0;
          if (validTs) hasContentTs = true;
          const ts = validTs ? parsedTs : f.mtimeMs;
          const isoUtc = new Date(ts).toISOString();
          const shortUtc = isoUtc.slice(0, 16).replace("T", " ") + "Z";
          rawRecords.push({ cid: lIdx + 1, ts, isoUtc, shortUtc, clean });
          if (ts < tMin) tMin = ts;
          if (ts > tMax) tMax = ts;
        } catch {
          /* skip malformed line */
        }
      });
    }

    if (rawRecords.length === 0) continue;
    const startTs = Number.isFinite(tMin) ? tMin : f.mtimeMs;
    const endTs = tMax > 0 ? tMax : f.mtimeMs;
    candidates.push({
      relPath: f.relPath,
      kind: f.kind,
      repo,
      title,
      startTs,
      endTs,
      sortTs: hasContentTs ? endTs : f.mtimeMs,
      rawRecords,
    });
  }

  // Deterministic fresh-clone ordering: newest content timestamp first, relative path tiebreak
  candidates.sort((a, b) => b.sortTs - a.sortTs || a.relPath.localeCompare(b.relPath));

  const sessionsNewestFirst: SessionEntry[] = [];
  const recordMap = new Map<string, TranscriptRecord>();
  const recordByChunkId = new Map<number, TranscriptRecord>();
  const seenChunkIds = new Set<number>();
  let cumChars = 0;
  let nextFid = 1;

  for (const cand of candidates) {
    if (cumChars >= maxChars) break;
    const fid = nextFid++;
    const records: TranscriptRecord[] = [];
    let sChars = 0;
    const prefix = cand.kind === "doc" ? `doc:${cand.repo}` : cand.repo;

    for (const r of cand.rawRecords) {
      const id = `S${fid}:C${r.cid}`;
      const formatted = `[${id} | ${r.shortUtc} | ${prefix} | ${cand.title}]\n${r.clean}`;
      const rec: TranscriptRecord = {
        id,
        fid,
        cid: r.cid,
        ts: r.ts,
        isoUtc: r.isoUtc,
        repo: cand.repo,
        title: cand.title,
        text: r.clean,
        formatted,
      };
      records.push(rec);
      recordMap.set(id, rec);
      if (seenChunkIds.has(r.cid)) recordByChunkId.delete(r.cid);
      else {
        seenChunkIds.add(r.cid);
        recordByChunkId.set(r.cid, rec);
      }
      sChars += formatted.length + 2;
    }

    const tokens = Math.max(80, Math.round(sChars / CHARS_PER_TOKEN));
    sessionsNewestFirst.push({
      fid,
      kind: cand.kind,
      repo: cand.repo,
      title: cand.title,
      startTs: cand.startTs,
      endTs: cand.endTs,
      chunkCount: records.length,
      chars: sChars,
      tokens,
      records,
    });
    cumChars += sChars;
  }

  return {
    sourceLabel: isDemo ? `bundled demo (${rootDir})` : rootDir,
    isDemo,
    sessionsNewestFirst,
    recordMap,
    recordByChunkId,
    totalTokens: sessionsNewestFirst.reduce((a, s) => a + s.tokens, 0),
  };
}

export interface WindowSelectionOptions {
  budgetTokens: number;
  repos?: string[];
  fuzzyFilter?: string;
  enabledFids?: number[];
}

export interface PackedWindow {
  selectedChronological: SessionEntry[];
  selectedNewestFirst: SessionEntry[];
  estTokens: number;
  recordCount: number;
  minTs: number;
  maxTs: number;
  cacheKey: string;
  promptPrefix: string;
}

export function deterministicCacheUuid(seed: string): string {
  const h = crypto.createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function selectAndPackWindow(catalog: CorpusCatalog, opts: WindowSelectionOptions): PackedWindow {
  let pool = catalog.sessionsNewestFirst;

  if (opts.repos && opts.repos.length > 0) {
    const repoSet = new Set(opts.repos.map((r) => r.toLowerCase()));
    pool = pool.filter((s) => repoSet.has(s.repo.toLowerCase()));
  }
  if (opts.enabledFids && opts.enabledFids.length > 0) {
    const fidSet = new Set(opts.enabledFids);
    pool = pool.filter((s) => fidSet.has(s.fid));
  }
  if (opts.fuzzyFilter && opts.fuzzyFilter.trim()) {
    const matched = new Set(
      rankFuzzy(pool, opts.fuzzyFilter, (s) => `${s.repo} ${s.title} S${s.fid}`).map((s) => s.fid)
    );
    pool = pool.filter((s) => matched.has(s.fid));
  }

  let used = 0;
  const pickedNewest: SessionEntry[] = [];
  for (const s of pool) {
    if (used + s.tokens <= opts.budgetTokens || (pickedNewest.length === 0 && s.tokens <= opts.budgetTokens * 1.35)) {
      pickedNewest.push(s);
      used += s.tokens;
    }
  }

  // Pack OLDEST-FIRST (with code snapshots anchored first) so Savant's prefix KV cache stays stable across follow-up questions
  const selectedChronological = [...pickedNewest].sort((a, b) => a.startTs - b.startTs || a.fid - b.fid);
  let minTs = Infinity;
  let maxTs = 0;
  let recordCount = 0;
  for (const s of selectedChronological) {
    if (s.startTs > 1 && s.startTs < minTs) minTs = s.startTs;
    if (s.endTs > maxTs) maxTs = s.endTs;
    recordCount += s.chunkCount;
  }

  const corpusBody = selectedChronological
    .map((s) => s.records.map((r) => r.formatted).join("\n\n"))
    .join("\n\n");
  const promptPrefix = `=== MULTI-AGENT WORKSPACE (CODE, DOCS & CHRONOLOGICAL SESSION TRANSCRIPTS) ===\n\n${corpusBody}\n\n=== QUESTION ===\n`;
  const sig = selectedChronological.map((s) => `${s.fid}`).join(",");
  const cacheKey = deterministicCacheUuid(`mentat-savant-1.4:${sig}`);

  return {
    selectedChronological,
    selectedNewestFirst: pickedNewest,
    estTokens: used,
    recordCount,
    minTs: Number.isFinite(minTs) ? minTs : 0,
    maxTs: selectedChronological.length ? maxTs : 0,
    cacheKey,
    promptPrefix,
  };
}

export function lookupRecordWithNeighbors(catalog: CorpusCatalog, id: string, radius = 3) {
  const norm = id.trim().replace(/^\[|\]$/g, "").toUpperCase();
  let rec = catalog.recordMap.get(norm);
  let snappedFrom: string | undefined;
  if (!rec) {
    const cidMatch = /:C(\d+)$/.exec(norm);
    if (cidMatch) {
      const byCid = catalog.recordByChunkId.get(Number(cidMatch[1]));
      if (byCid) {
        rec = byCid;
        snappedFrom = norm;
      }
    }
  }
  if (!rec) return null;
  const sess = catalog.sessionsNewestFirst.find((s) => s.fid === rec.fid);
  if (!sess) return { target: rec, snappedFrom, neighbors: [rec] };
  const idx = sess.records.findIndex((r) => r.id === rec.id);
  const lo = Math.max(0, idx - radius);
  const hi = Math.min(sess.records.length, idx + radius + 1);
  return { target: rec, snappedFrom, session: sess, neighbors: sess.records.slice(lo, hi) };
}
