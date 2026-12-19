import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CorpusCatalog, PackedWindow, TranscriptRecord } from "./corpus.ts";

export const SUBQ_API_BASE = process.env.SUBQ_API_BASE || "https://api.subq.ai/v1";
export const SAVANT_MODEL = process.env.SAVANT_MODEL || "subq-savant-1.4";

export const MENTAT_INSTRUCTIONS =
  "You are Mentat, an analytical engine holding raw multi-agent coding transcripts, documentation, and repository source files across projects in one context window. Answer the user's question directly, specifically, and concisely from the loaded records only. Focus on the top 3 to 5 strongest concrete examples rather than scanning exhaustively. Name exact agents, repositories, files, or decisions involved, and cite exact [S<session>:C<chunk>] record IDs for every factual claim. NEVER invent, guess, or extrapolate session IDs, chunk IDs, agent names, or events: if fewer genuine cases exist than requested (or none exist), state that plainly rather than fabricating.";

const WARM_CACHE_FILE = path.join(os.homedir(), ".cache", "mentat", "warmed-keys.json");
const INFLIGHT_DIR = path.join(os.homedir(), ".cache", "mentat", "inflight");
const ACCOUNT_INFLIGHT_TOKEN_LIMIT = 4_750_000; // SubQ enforces ~5M input tokens in flight across the account

function readActiveInflightTokens(): { total: number; count: number } {
  try {
    if (!fs.existsSync(INFLIGHT_DIR)) return { total: 0, count: 0 };
    let total = 0;
    let count = 0;
    for (const f of fs.readdirSync(INFLIGHT_DIR)) {
      if (!f.endsWith(".json")) continue;
      const full = path.join(INFLIGHT_DIR, f);
      try {
        const rec = JSON.parse(fs.readFileSync(full, "utf8")) as { pid: number; tokens: number; startedAt: number };
        // Drop stale (>7 min) or dead PID leases
        let alive = Date.now() - rec.startedAt < 7 * 60 * 1000;
        if (alive && rec.pid) {
          try {
            process.kill(rec.pid, 0);
          } catch {
            alive = false;
          }
        }
        if (!alive) {
          fs.unlinkSync(full);
          continue;
        }
        total += Number(rec.tokens) || 0;
        count++;
      } catch {
        try {
          fs.unlinkSync(full);
        } catch {
          /* ignore */
        }
      }
    }
    return { total, count };
  } catch {
    return { total: 0, count: 0 };
  }
}

async function acquireInflightSlot(
  neededTokens: number,
  onWait?: (msg: string, elapsedMs: number) => void,
  signal?: AbortSignal
): Promise<() => void> {
  fs.mkdirSync(INFLIGHT_DIR, { recursive: true });
  const t0 = performance.now();
  while (true) {
    if (signal?.aborted) throw new Error("Aborted while waiting for SubQ in-flight slot.");
    const { total, count } = readActiveInflightTokens();
    if (count === 0 || total + neededTokens <= ACCOUNT_INFLIGHT_TOKEN_LIMIT) break;
    onWait?.(
      `Queued locally: ${(total / 1e6).toFixed(2)}M tokens already in flight across ${count} Mentat run(s) (SubQ 5M account cap)...`,
      Math.round(performance.now() - t0)
    );
    await Bun.sleep(2000);
  }
  const slotFile = path.join(INFLIGHT_DIR, `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`);
  fs.writeFileSync(slotFile, JSON.stringify({ pid: process.pid, tokens: neededTokens, startedAt: Date.now() }));
  return () => {
    try {
      fs.unlinkSync(slotFile);
    } catch {
      /* ignore */
    }
  };
}

export function isCacheKeyKnownWarm(cacheKey: string): boolean {
  try {
    const data = JSON.parse(fs.readFileSync(WARM_CACHE_FILE, "utf8")) as Record<string, number>;
    const ts = data[cacheKey];
    // Prefix KV caches typically stay warm for ~15-60 min
    return typeof ts === "number" && Date.now() - ts < 45 * 60 * 1000;
  } catch {
    return false;
  }
}

export function markCacheKeyWarm(cacheKey: string): void {
  try {
    fs.mkdirSync(path.dirname(WARM_CACHE_FILE), { recursive: true });
    let data: Record<string, number> = {};
    try {
      data = JSON.parse(fs.readFileSync(WARM_CACHE_FILE, "utf8"));
    } catch {
      /* ignore */
    }
    data[cacheKey] = Date.now();
    fs.writeFileSync(WARM_CACHE_FILE, JSON.stringify(data, null, 2));
  } catch {
    /* ignore */
  }
}

export interface VerifiedCitation {
  id: string;
  resolvedId?: string;
  verified: boolean;
  snapped?: "chunk-id" | "neighbor-quote";
  offsetChunks?: number;
  sessionExists: boolean;
  record?: TranscriptRecord;
}

export interface SavantAnswer {
  text: string;
  status: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  firstTextMs: number;
  totalMs: number;
  costUsd: number;
  citations: VerifiedCitation[];
}

export interface AskCallbacks {
  onStatus?: (msg: string, elapsedMs: number) => void;
  onDelta?: (delta: string, firstTextMs: number) => void;
  signal?: AbortSignal;
  maxOutputTokens?: number;
}

export function computeSavantCostUsd(inputTokens: number, cachedTokens: number, outputTokens: number): number {
  const uncached = Math.max(0, inputTokens - cachedTokens);
  // Savant 1.4 list rates: $0.10 / 1M input, $0.01 / 1M cached input, $0.50 / 1M output
  return Number(((uncached / 1e6) * 0.1 + (cachedTokens / 1e6) * 0.01 + (outputTokens / 1e6) * 0.5).toFixed(4));
}

export function verifyCitations(catalog: CorpusCatalog, text: string): VerifiedCitation[] {
  const raw = [...new Set(text.match(/S\d+:C\d+/gi) ?? [])].map((s) => s.toUpperCase());
  const sessionByFid = new Map(catalog.sessionsNewestFirst.map((s) => [s.fid, s]));

  return raw.map((id) => {
    const parts = id.split(":");
    const fid = Number(parts[0]?.slice(1) ?? "0");
    const cid = Number(parts[1]?.slice(1) ?? "0");

    // Extract surrounding ~180 chars of Savant's sentence around this citation to check quote alignment
    const pos = text.toUpperCase().indexOf(id);
    const ctxWindow = pos >= 0 ? text.slice(Math.max(0, pos - 180), Math.min(text.length, pos + 80)) : "";
    const quotedPhrases = [...ctxWindow.matchAll(/["']([^"'\n]{10,90})["']/g)].map((m) => m[1]!.toLowerCase());

    let baseRec = catalog.recordMap.get(id);
    let snapped: "chunk-id" | "neighbor-quote" | undefined;

    // 1. If S<fid>:C<cid> wasn't exact, check if global chunk ID C<cid> exists on another session
    if (!baseRec && cid > 0) {
      const byCid = catalog.recordByChunkId.get(cid);
      if (byCid) {
        baseRec = byCid;
        snapped = "chunk-id";
      }
    }

    if (!baseRec) {
      return { id, verified: false, sessionExists: sessionByFid.has(fid) };
    }

    // 2. If Savant quoted a verbatim phrase that sits 1-4 chunks away from the cited chunk (loose pointer), snap to the exact quote chunk
    if (quotedPhrases.length > 0) {
      const hasQuoteHere = quotedPhrases.some((q) => baseRec!.text.toLowerCase().includes(q));
      if (!hasQuoteHere) {
        const sess = sessionByFid.get(baseRec.fid);
        if (sess) {
          const idx = sess.records.findIndex((r) => r.id === baseRec!.id);
          if (idx >= 0) {
            for (let delta = 1; delta <= 4; delta++) {
              for (const candIdx of [idx - delta, idx + delta]) {
                const cand = sess.records[candIdx];
                if (cand && quotedPhrases.some((q) => cand.text.toLowerCase().includes(q))) {
                  return {
                    id,
                    resolvedId: cand.id,
                    verified: true,
                    snapped: "neighbor-quote",
                    offsetChunks: candIdx - idx,
                    sessionExists: true,
                    record: cand,
                  };
                }
              }
            }
          }
        }
      }
    }

    return {
      id,
      resolvedId: baseRec.id,
      verified: true,
      ...(snapped ? { snapped } : {}),
      sessionExists: true,
      record: baseRec,
    };
  });
}

export async function askSavant(
  catalog: CorpusCatalog,
  window: PackedWindow,
  question: string,
  cb: AskCallbacks = {}
): Promise<SavantAnswer> {
  const apiKey = process.env.SUBQ_API_KEY;
  if (!apiKey) {
    throw new Error("SUBQ_API_KEY is not set in the environment.");
  }

  // Savant /v1/responses counts hidden reasoning tokens inside max_output_tokens; on open synthesis over >1M tokens, reasoning alone can exceed 4k-8k tokens.
  const maxOutputTokens = Math.max(16384, cb.maxOutputTokens ?? 32768);
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  const convIds = new Set<string>();
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  const releaseSlot = await acquireInflightSlot(window.estTokens, cb.onStatus, cb.signal);

  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      cb.onStatus?.(
        attempt === 1
          ? `Sending ${window.selectedChronological.length} sessions (~${window.estTokens.toLocaleString()} tokens) to ${SAVANT_MODEL}...`
          : `Retrying after rate limit (attempt ${attempt}/3)...`,
        ms()
      );

      const res = await fetch(`${SUBQ_API_BASE}/responses`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: SAVANT_MODEL,
          stream: true,
          prompt_cache_key: window.cacheKey,
          input: window.promptPrefix + question.trim(),
          instructions: MENTAT_INSTRUCTIONS,
          reasoning: { effort: "low" },
          max_output_tokens: maxOutputTokens,
        }),
        signal: cb.signal ?? AbortSignal.timeout(420_000),
        // @ts-ignore Bun fetch option disables default 300s socket timeout
        timeout: false,
      });

      if (res.status === 429 && attempt < 3) {
        const retrySec = Number(res.headers.get("retry-after") || "0");
        const waitMs = retrySec > 0 ? retrySec * 1000 : 20_000 * attempt;
        cb.onStatus?.(`Rate-limited (HTTP 429); waiting ${Math.round(waitMs / 1000)}s...`, ms());
        await Bun.sleep(waitMs);
        continue;
      }

      if (!res.ok || !res.body) {
        const body = await res.text().catch(() => "");
        throw new Error(`SubQ HTTP ${res.status}: ${body.slice(0, 240)}`);
      }

      let buf = "";
      let fullText = "";
      let firstTextMs: number | undefined;
      let sawReasoning = false;

      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        const lines = (buf + chunk).split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
          const evt = JSON.parse(line.slice(5));
          const cid = evt.response?.conversation?.id;
          if (cid && /^conv_[a-zA-Z0-9_-]+$/.test(cid)) convIds.add(cid);

          if (!sawReasoning && typeof evt.type === "string" && evt.type.includes("reasoning")) {
            sawReasoning = true;
            cb.onStatus?.(`Savant reasoning across ${window.selectedChronological.length} sessions...`, ms());
          }

          if (evt.type === "response.output_text.delta" && evt.delta) {
            if (firstTextMs === undefined) firstTextMs = ms();
            fullText += evt.delta;
            cb.onDelta?.(evt.delta, firstTextMs);
          }

          if (evt.type === "response.failed" || evt.type === "error") {
            throw new Error(`Savant stream failed: ${JSON.stringify(evt.response?.error ?? evt.error)}`);
          }

          if (evt.type === "response.completed" || evt.type === "response.incomplete") {
            markCacheKeyWarm(window.cacheKey);
            const usage = evt.response?.usage ?? {};
            const inputTokens = usage.input_tokens ?? window.estTokens;
            const cachedTokens = usage.input_tokens_details?.cached_tokens ?? 0;
            const outputTokens = usage.output_tokens ?? 0;
            const reasoningTokens = usage.output_tokens_details?.reasoning_tokens ?? 0;
            const costUsd = computeSavantCostUsd(inputTokens, cachedTokens, outputTokens);
            return {
              text: fullText.trim(),
              status: evt.response?.status ?? "completed",
              inputTokens,
              cachedTokens,
              outputTokens,
              reasoningTokens,
              firstTextMs: firstTextMs ?? ms(),
              totalMs: ms(),
              costUsd,
              citations: verifyCitations(catalog, fullText),
            };
          }
        }
      }
      throw new Error("Savant stream closed before response.completed event.");
    }
    throw new Error("Exhausted SubQ retries.");
  } finally {
    releaseSlot();
    for (const id of convIds) {
      await fetch(`${SUBQ_API_BASE}/conversations/${id}`, {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
    }
  }
}
