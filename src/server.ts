import fs from "node:fs";
import {
  DEFAULT_TOKEN_BUDGET,
  type CorpusCatalog,
  getBundledDemoDiffPath,
  lookupRecordWithNeighbors,
  parseTokenBudget,
  selectAndPackWindow,
} from "./corpus.ts";
import { runKeywordBaseline } from "./fts.ts";
import { FLAGSHIP_LENSES, buildReviewPrompt, getLensById } from "./lenses.ts";
import { askSavant, isCacheKeyKnownWarm } from "./savant.ts";
import { renderMentatUiHtml } from "./ui.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Private-Network": "true",
};

export function startMentatServer(catalog: CorpusCatalog, port = 39299, defaultBudget = DEFAULT_TOKEN_BUDGET) {
  const demoDiffPath = getBundledDemoDiffPath();
  const sampleDiff = catalog.isDemo && fs.existsSync(demoDiffPath) ? fs.readFileSync(demoDiffPath, "utf8") : "";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

      if (url.pathname === "/favicon.ico") {
        return new Response(null, { status: 204, headers: CORS });
      }

      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(renderMentatUiHtml(catalog, defaultBudget, sampleDiff), {
          headers: { ...CORS, "Content-Type": "text/html; charset=utf-8" },
        });
      }

      if (url.pathname === "/lenses") {
        return Response.json({ ok: true, lenses: FLAGSHIP_LENSES, sampleDiff }, { headers: CORS });
      }

      if (url.pathname === "/health" || url.pathname === "/sessions") {
        const defWin = selectAndPackWindow(catalog, { budgetTokens: defaultBudget });
        return Response.json(
          {
            ok: true,
            isDemo: catalog.isDemo,
            sourceLabel: catalog.sourceLabel,
            defaultBudget,
            maxTokens: catalog.totalTokens,
            defaultWarm: isCacheKeyKnownWarm(defWin.cacheKey),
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
          },
          { headers: CORS }
        );
      }

      if (url.pathname.startsWith("/record/")) {
        const id = decodeURIComponent(url.pathname.slice("/record/".length));
        const found = lookupRecordWithNeighbors(catalog, id, 2);
        if (!found) return Response.json({ ok: false, error: `Record ${id} not found` }, { status: 404, headers: CORS });
        return Response.json({ ok: true, ...found }, { headers: CORS });
      }

      if (url.pathname === "/ask" && req.method === "POST") {
        let body: {
          question?: string;
          lens?: string;
          diff?: string;
          budgetTokens?: number | string;
          enabledFids?: number[];
          repos?: string[];
        };
        try {
          body = await req.json();
        } catch {
          return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400, headers: CORS });
        }

        let question = (body.question ?? "").trim();
        const diffText = (body.diff ?? "").trim();
        if (body.lens) {
          const spec = getLensById(body.lens);
          if (!spec) {
            return Response.json({ ok: false, error: `Unknown lens '${body.lens}'` }, { status: 400, headers: CORS });
          }
          if (spec.needsDiff) {
            if (!diffText) {
              return Response.json({ ok: false, error: "Paste a git diff first for PR Fleet Oracle." }, { status: 400, headers: CORS });
            }
            question = buildReviewPrompt(diffText, question);
          } else if (!question) {
            question = spec.prompt;
          }
        } else if (diffText) {
          question = buildReviewPrompt(diffText, question);
        }

        if (!question) {
          return Response.json({ ok: false, error: "Enter a question or select a lens first." }, { status: 400, headers: CORS });
        }

        const budgetTokens = parseTokenBudget(body.budgetTokens, defaultBudget);
        const win = selectAndPackWindow(catalog, {
          budgetTokens,
          enabledFids: body.enabledFids,
          repos: body.repos,
        });

        if (win.selectedChronological.length === 0) {
          return Response.json({ ok: false, error: "No sessions inside current token cap." }, { status: 400, headers: CORS });
        }

        const fts = runKeywordBaseline(win, question.slice(0, 600), 4);
        const warmHint = isCacheKeyKnownWarm(win.cacheKey);
        const enc = new TextEncoder();

        const stream = new ReadableStream({
          async start(controller) {
            const send = (event: string, data: unknown) => {
              try {
                controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
              } catch {
                /* closed */
              }
            };

            const t0 = performance.now();
            const tick = setInterval(() => {
              send("tick", { elapsedMs: Math.round(performance.now() - t0), warmHint });
            }, 1000);

            send("fts", {
              queryTerms: fts.queryTerms,
              searchMs: fts.searchMs,
              hits: fts.hits.map((h) => ({
                id: h.id,
                repo: h.repo,
                title: h.title,
                ts: h.ts,
                text: h.text.slice(0, 260),
              })),
            });

            try {
              const ans = await askSavant(catalog, win, question, {
                signal: req.signal,
                onStatus: (message, elapsedMs) => send("status", { message, elapsedMs, warmHint, estTokens: win.estTokens }),
                onDelta: (text, firstTextMs) => send("delta", { text, firstTextMs }),
              });

              send("done", {
                status: ans.status,
                sessions: win.selectedChronological.length,
                inputTokens: ans.inputTokens,
                cachedTokens: ans.cachedTokens,
                outputTokens: ans.outputTokens,
                reasoningTokens: ans.reasoningTokens,
                firstTextMs: ans.firstTextMs,
                totalMs: ans.totalMs,
                costUsd: ans.costUsd,
                citations: ans.citations.map((c) => ({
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
                })),
              });
            } catch (err: unknown) {
              send("error", { message: err instanceof Error ? err.message : String(err) });
            } finally {
              clearInterval(tick);
              try {
                controller.close();
              } catch {
                /* closed */
              }
            }
          },
        });

        return new Response(stream, {
          headers: {
            ...CORS,
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          },
        });
      }

      return Response.json({ ok: false, error: "Not found" }, { status: 404, headers: CORS });
    },
  });

  return server;
}
