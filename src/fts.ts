import { Database } from "bun:sqlite";
import type { PackedWindow, TranscriptRecord } from "./corpus.ts";

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "what", "which", "where", "when", "who",
  "why", "how", "did", "does", "have", "has", "had", "were", "was", "are", "our", "your", "their",
  "across", "sessions", "session", "agents", "agent", "any", "all", "into", "over", "about",
  "between", "without", "each", "other", "same", "today", "week", "work", "keep", "kept", "made",
]);

export interface FtsComparisonResult {
  queryTerms: string[];
  indexMs: number;
  searchMs: number;
  hits: TranscriptRecord[];
}

/**
 * Plain SQLite FTS5 BM25 keyword search over the exact same active window,
 * so users can compare 1 ms keyword retrieval vs full-context Savant reasoning side-by-side.
 */
export function runKeywordBaseline(window: PackedWindow, question: string, limit = 6): FtsComparisonResult {
  const t0 = performance.now();
  const db = new Database(":memory:");
  try {
    db.run("CREATE VIRTUAL TABLE docs USING fts5(id UNINDEXED, body, tokenize = 'unicode61')");
    const ins = db.prepare("INSERT INTO docs(rowid, id, body) VALUES (?, ?, ?)");
    const recById = new Map<string, TranscriptRecord>();
    let idx = 1;
    db.transaction(() => {
      for (const s of window.selectedChronological) {
        for (const r of s.records) {
          ins.run(idx++, r.id, r.text);
          recById.set(r.id, r);
        }
      }
    })();
    const indexMs = Number((performance.now() - t0).toFixed(2));

    const qt0 = performance.now();
    const rawWords = question.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
    const queryTerms = [...new Set(rawWords.filter((w) => !STOPWORDS.has(w)))].slice(0, 12);
    if (queryTerms.length === 0) {
      return { queryTerms: [], indexMs, searchMs: 0, hits: [] };
    }

    // Try AND of top terms first, then OR BM25 ranking
    const expr = queryTerms.map((w) => `"${w}"`).join(" OR ");
    const rows = db
      .prepare<{ id: string }, [string, number]>("SELECT id FROM docs WHERE docs MATCH ? ORDER BY rank LIMIT ?")
      .all(expr, limit);
    const searchMs = Number((performance.now() - qt0).toFixed(2));

    return {
      queryTerms,
      indexMs,
      searchMs,
      hits: rows.map((r) => recById.get(r.id)).filter((r): r is TranscriptRecord => Boolean(r)),
    };
  } finally {
    db.close();
  }
}
