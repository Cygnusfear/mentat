// Browser-local IndexedDB workspace, secret scrubber, keyword search baseline, citation verifier,
// and direct BYOK SubQ Savant 1.4 streaming client (zero backend uploads; works on static Cloudflare Pages).
(function () {
  "use strict";

  var SUBQ_URL = "https://api.subq.ai/v1/responses";
  var KEY_STORAGE = "mentat_subq_api_key";
  var WORKSPACE_MODE_KEY = "mentat_workspace_mode"; // "demo" | "local"
  var IDB_NAME = "mentat_workspace_v1";
  var IDB_STORE = "files";
  var CHARS_PER_TOKEN = 3.36;

  var MENTAT_INSTRUCTIONS =
    "You are Mentat, an analytical engine holding raw multi-agent coding transcripts, documentation, and repository source files across projects in one context window. Answer the user's question directly, specifically, and concisely from the loaded records only. Focus on the top 3 to 5 strongest concrete examples rather than scanning exhaustively. Name exact agents, repositories, files, or decisions involved, and cite exact [S<session>:C<chunk>] record IDs for every factual claim. NEVER invent, guess, or extrapolate session IDs, chunk IDs, agent names, or events: if fewer genuine cases exist than requested (or none exist), state that plainly rather than fabricating.";

  var PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
  var SECRET_RE = /\b(?:sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{12,}|gho_[a-zA-Z0-9]{12,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|eyJ[a-zA-Z0-9_-]{15,}\.[a-zA-Z0-9_-]{10,}(?:\.[a-zA-Z0-9_-]{6,})?)\b/g;
  var BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}\b/g;
  var PAUSE_RE = /\[(?:pause|breath|sigh|laugh)[^\]]*\]/g;
  var STAR_REPEAT_RE = /\*…[^*\n]{10,}\*\s*/g;
  var EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  var XML_WRAPPER_RE = /<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|SYSTEM_MESSAGE|system-reminder)[^>]*>/g;

  var CODE_EXTS = {
    ".ts": 1, ".tsx": 1, ".js": 1, ".jsx": 1, ".mjs": 1, ".cjs": 1, ".py": 1, ".rs": 1, ".go": 1,
    ".zig": 1, ".c": 1, ".cc": 1, ".cpp": 1, ".h": 1, ".hpp": 1, ".wgsl": 1, ".metal": 1, ".glsl": 1,
    ".sql": 1, ".sh": 1, ".bash": 1, ".zsh": 1, ".toml": 1, ".yaml": 1, ".yml": 1, ".json": 1,
    ".tf": 1, ".tfvars": 1, ".nix": 1, ".css": 1, ".html": 1,
  };
  var DOC_EXTS = { ".md": 1, ".txt": 1, ".log": 1, ".srt": 1, ".vtt": 1 };
  var STOPWORDS = {
    "the": 1, "and": 1, "for": 1, "that": 1, "this": 1, "with": 1, "from": 1, "what": 1, "which": 1, "where": 1,
    "when": 1, "who": 1, "why": 1, "how": 1, "did": 1, "does": 1, "have": 1, "has": 1, "had": 1, "were": 1,
    "was": 1, "are": 1, "our": 1, "your": 1, "their": 1, "across": 1, "sessions": 1, "session": 1, "agents": 1,
    "agent": 1, "any": 1, "all": 1, "into": 1, "over": 1, "about": 1, "between": 1, "without": 1, "each": 1,
    "other": 1, "same": 1, "today": 1, "week": 1, "work": 1, "keep": 1, "kept": 1, "made": 1,
  };

  function scrubText(raw) {
    var pre = String(raw || "")
      .replace(PRIVATE_KEY_RE, "[redacted-private-key]")
      .replace(XML_WRAPPER_RE, "")
      .replace(PAUSE_RE, "")
      .replace(STAR_REPEAT_RE, "");
    var dedup = pre.replace(/([^\n(]{1,120}?)\s*\(also heard:\s*([^)]*)\)/gi, function (_, before, alt) {
      var a = String(before).toLowerCase().replace(/[^a-z0-9]/g, "");
      var b = String(alt).toLowerCase().replace(/[^a-z0-9]/g, "");
      if (!b || a.slice(-b.length) === b || b === a) return String(before).trimEnd();
      return String(before).trimEnd() + " (also heard: " + String(alt).trim() + ")";
    });
    return dedup
      .replace(EMAIL_RE, "<email>")
      .replace(BEARER_RE, "$1[redacted]")
      .replace(SECRET_RE, "[redacted]")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function extOf(name) {
    var i = name.lastIndexOf(".");
    return i >= 0 ? name.slice(i).toLowerCase() : "";
  }

  function extractJsonlText(obj) {
    if (!obj || typeof obj !== "object") return "";
    if (obj.type === "custom" || (obj.type === "custom_message" && obj.display === false)) return "";
    var msg = obj.message && typeof obj.message === "object" ? obj.message : null;
    var payload = obj.payload && typeof obj.payload === "object" ? obj.payload : null;
    var role = String(obj.role || (msg && msg.role) || (payload && payload.role) || obj.type || "");
    if (role === "tool" || role === "system" || role === "progress" || role === "file-history-snapshot") return "";
    if (role === "toolResult") {
      if (msg && msg.isError) {
        var ec = msg.content;
        var et = Array.isArray(ec)
          ? ec.map(function (p) { return p && typeof p === "object" ? String(p.text || "") : ""; }).join(" ")
          : String(ec || "");
        return et.trim() ? "[tool_error] " + et.trim().slice(0, 400) : "";
      }
      return "";
    }
    var content = obj.content !== undefined ? obj.content : (msg && msg.content !== undefined ? msg.content : (payload && payload.content !== undefined ? payload.content : (obj.text || "")));
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.map(function (part) {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (part.type === "text" || part.type === "input_text" || part.type === "output_text") return String(part.text || "");
          if ((part.type === "tool_use" || part.type === "toolCall") && part.name) {
            var inp = part.input || part.arguments || {};
            var target = inp.path || inp.file_path || inp.command || "";
            return target ? "[" + String(part.name) + " " + String(target).replace(/\s+/g, " ").slice(0, 160) + "]" : "";
          }
        }
        return "";
      }).filter(Boolean).join("\n");
    }
    return "";
  }

  function gunzipBytes(bytes) {
    if (typeof DecompressionStream === "undefined") {
      return Promise.reject(new Error("This browser does not support DecompressionStream for .gz files."));
    }
    var ds = new DecompressionStream("gzip");
    var stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Response(stream).text();
  }

  function openDb() {
    return new Promise(function (resolve, reject) {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is unavailable in this browser."));
        return;
      }
      var req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("Failed to open IndexedDB")); };
    });
  }

  function idbListFiles() {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(IDB_STORE, "readonly");
        var req = tx.objectStore(IDB_STORE).getAll();
        req.onsuccess = function () { db.close(); resolve(req.result || []); };
        req.onerror = function () { db.close(); reject(req.error); };
      });
    }).catch(function () { return []; });
  }

  function idbPutFiles(items) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(IDB_STORE, "readwrite");
        var store = tx.objectStore(IDB_STORE);
        items.forEach(function (it) { store.put(it); });
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    });
  }

  function idbClear() {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = function () { db.close(); reject(tx.error); };
      });
    });
  }

  function sha1CacheUuid(seed) {
    var enc = new TextEncoder().encode(seed);
    return crypto.subtle.digest("SHA-1", enc).then(function (buf) {
      var h = Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
      return h.slice(0, 8) + "-" + h.slice(8, 12) + "-4" + h.slice(13, 16) + "-a" + h.slice(17, 20) + "-" + h.slice(20, 32);
    });
  }

  function inferKind(relPath) {
    var lower = relPath.toLowerCase();
    if (lower.endsWith(".codepack.jsonl.gz")) return "codepack";
    if (lower.endsWith(".jsonl") || lower.endsWith(".jsonl.gz")) return "session";
    var base = relPath.split("/").pop() || "";
    var ext = extOf(base);
    if (DOC_EXTS[ext]) return "doc";
    if (CODE_EXTS[ext] || base === "Dockerfile" || base === "Makefile") return "code";
    return null;
  }

  function decodeFileRecord(fileObj, relPathOverride) {
    var relPath = (relPathOverride || fileObj.webkitRelativePath || fileObj.name || "file.txt").replace(/\\/g, "/");
    var lower = relPath.toLowerCase();
    var kind = inferKind(relPath);
    if (!kind) return Promise.resolve(null);
    if (fileObj.size === 0 || (fileObj.size > 40 * 1024 * 1024)) return Promise.resolve(null);

    var p = lower.endsWith(".gz")
      ? fileObj.arrayBuffer().then(function (buf) { return gunzipBytes(new Uint8Array(buf)); })
      : fileObj.text();

    return p.then(function (text) {
      if (!text || text.indexOf("\u0000") >= 0) return null;
      var scrubbed = kind === "code" || kind === "codepack" ? scrubText(text) : text;
      var parts = relPath.split("/").filter(Boolean);
      var repo = parts.length >= 2 ? parts[parts.length - 2] : "local-drop";
      if (repo.indexOf("-") === 0 && repo.indexOf("-") >= 0) {
        var segs = repo.split("-").filter(Boolean);
        if (segs.length) repo = segs[segs.length - 1];
      }
      return {
        id: relPath,
        name: parts[parts.length - 1] || relPath,
        relPath: relPath,
        repo: kind === "code" && parts.length >= 3 ? parts[0] : repo,
        kind: kind,
        size: text.length,
        mtimeMs: fileObj.lastModified || Date.now(),
        text: scrubbed,
      };
    });
  }

  function collectDataTransferFiles(dataTransfer) {
    var items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
    var entries = items.map(function (it) { return it.webkitGetAsEntry ? it.webkitGetAsEntry() : null; }).filter(Boolean);
    if (!entries.length) {
      return Promise.resolve(Array.from(dataTransfer.files || []).map(function (f) { return { file: f, rel: f.webkitRelativePath || f.name }; }));
    }
    var collected = [];
    function walk(entry, prefix) {
      if (entry.isFile) {
        return new Promise(function (resolve) {
          entry.file(function (f) { collected.push({ file: f, rel: prefix + entry.name }); resolve(); }, function () { resolve(); });
        });
      }
      if (entry.isDirectory) {
        if (/^(\.git|node_modules|dist|build|target|\.next|\.venv|__pycache__)$/.test(entry.name)) return Promise.resolve();
        var reader = entry.createReader();
        return new Promise(function (resolve) {
          var all = [];
          function readBatch() {
            reader.readEntries(function (batch) {
              if (!batch.length) {
                Promise.all(all.map(function (c) { return walk(c, prefix + entry.name + "/"); })).then(resolve);
              } else {
                all = all.concat(Array.from(batch));
                readBatch();
              }
            }, function () { resolve(); });
          }
          readBatch();
        });
      }
      return Promise.resolve();
    }
    return Promise.all(entries.map(function (e) { return walk(e, ""); })).then(function () { return collected; });
  }

  function compileBrowserCatalog(rawFiles, opts) {
    opts = opts || {};
    var sessionsList = [];
    var recordMap = {};
    var recordByChunkId = {};
    var seenChunkIds = {};
    var docAndJsonl = rawFiles.filter(function (f) { return f.kind === "session" || f.kind === "doc"; });
    var codePacks = rawFiles.filter(function (f) { return f.kind === "codepack"; });
    var rawCodes = rawFiles.filter(function (f) { return f.kind === "code"; });

    var parsedSessions = [];
    docAndJsonl.forEach(function (f) {
      var repo = f.repo || "local";
      var base = f.name.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "");
      var title = base.slice(0, 68);
      var rawRecords = [];
      var tMin = Infinity, tMax = 0, hasTs = false;

      if (f.kind === "doc") {
        var paras = f.text.split(/\n{2,}/);
        var buf = "", cid = 1;
        function flushDoc() {
          var clean = scrubText(buf);
          buf = "";
          if (clean.length < 16) return;
          var ts = f.mtimeMs || Date.now();
          var iso = new Date(ts).toISOString();
          rawRecords.push({ cid: cid++, ts: ts, isoUtc: iso, shortUtc: iso.slice(0, 16).replace("T", " ") + "Z", clean: clean });
          if (ts < tMin) tMin = ts;
          if (ts > tMax) tMax = ts;
        }
        paras.forEach(function (p) {
          if (buf.length + p.length > 2200 && buf.length > 0) flushDoc();
          buf = buf ? buf + "\n\n" + p : p;
        });
        if (buf) flushDoc();
      } else {
        var lines = f.text.split("\n");
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i].trim();
          if (!line) continue;
          try {
            var obj = JSON.parse(line);
            if (obj.type === "session_info" && typeof obj.name === "string" && obj.name.trim()) {
              title = scrubText(obj.name.trim()).slice(0, 68);
              continue;
            }
            if (typeof obj.cwd === "string" && obj.cwd.trim() && repo === "local-drop") {
              var seg = obj.cwd.trim().split("/").filter(Boolean).pop();
              if (seg) repo = seg;
            }
            var txt = extractJsonlText(obj);
            if (!txt) continue;
            var clean = scrubText(txt);
            if (clean.length < 16) continue;
            var rawTs = obj.timestamp || (obj.message && obj.message.timestamp);
            var parsedTs = typeof rawTs === "number" ? rawTs : typeof rawTs === "string" ? Date.parse(rawTs) : NaN;
            var validTs = Number.isFinite(parsedTs) && parsedTs > 0;
            if (validTs) hasTs = true;
            var ts = validTs ? parsedTs : (f.mtimeMs || Date.now());
            var iso = new Date(ts).toISOString();
            rawRecords.push({ cid: i + 1, ts: ts, isoUtc: iso, shortUtc: iso.slice(0, 16).replace("T", " ") + "Z", clean: clean });
            if (ts < tMin) tMin = ts;
            if (ts > tMax) tMax = ts;
          } catch (e) {}
        }
      }

      if (rawRecords.length) {
        var startTs = Number.isFinite(tMin) ? tMin : f.mtimeMs;
        var endTs = tMax > 0 ? tMax : f.mtimeMs;
        parsedSessions.push({
          relPath: f.relPath, kind: f.kind, repo: repo, title: title,
          startTs: startTs, endTs: endTs, sortTs: hasTs ? endTs : f.mtimeMs, rawRecords: rawRecords,
        });
      }
    });

    parsedSessions.sort(function (a, b) { return b.sortTs - a.sortTs || a.relPath.localeCompare(b.relPath); });

    var nextFid = 1;
    var maxCatalogChars = 13_800_000;
    var cumChars = 0;

    parsedSessions.forEach(function (cand) {
      if (cumChars >= maxCatalogChars) return;
      var fid = nextFid++;
      var recs = [], sChars = 0;
      var prefix = cand.kind === "doc" ? "doc:" + cand.repo : cand.repo;
      cand.rawRecords.forEach(function (r) {
        var id = "S" + fid + ":C" + r.cid;
        var formatted = "[" + id + " | " + r.shortUtc + " | " + prefix + " | " + cand.title + "]\n" + r.clean;
        var rec = { id: id, fid: fid, cid: r.cid, ts: r.ts, isoUtc: r.isoUtc, repo: cand.repo, title: cand.title, text: r.clean, formatted: formatted };
        recs.push(rec);
        recordMap[id] = rec;
        if (seenChunkIds[r.cid]) delete recordByChunkId[r.cid];
        else { seenChunkIds[r.cid] = true; recordByChunkId[r.cid] = rec; }
        sChars += formatted.length + 2;
      });
      var tokens = Math.max(80, Math.round(sChars / CHARS_PER_TOKEN));
      sessionsList.push({
        fid: fid, kind: cand.kind, repo: cand.repo, title: cand.title,
        startTs: cand.startTs, endTs: cand.endTs, chunkCount: recs.length, chars: sChars, tokens: tokens, records: recs,
      });
      cumChars += sChars;
    });

    // Pack code files / codepacks grouped by repo, anchored at startTs = 1
    var codeGroups = [];
    codePacks.sort(function (a, b) { return a.name.localeCompare(b.name); });
    codePacks.forEach(function (cp) {
      var repoName = cp.name.replace(/\.codepack\.jsonl\.gz$/i, "");
      var files = [];
      cp.text.split("\n").forEach(function (line) {
        if (!line.trim()) return;
        try {
          var o = JSON.parse(line);
          if (o.path && o.content) files.push({ rel: o.path, ts: o.ts || Date.now(), content: o.content });
        } catch (e) {}
      });
      files.sort(function (a, b) { return a.rel.localeCompare(b.rel); });
      if (files.length) codeGroups.push({ repo: repoName, files: files });
    });

    if (rawCodes.length) {
      var byRepo = {};
      rawCodes.forEach(function (f) {
        var r = f.repo || "code";
        if (!byRepo[r]) byRepo[r] = [];
        byRepo[r].push({ rel: f.relPath, ts: f.mtimeMs || Date.now(), content: f.text });
      });
      Object.keys(byRepo).sort().forEach(function (r) {
        var arr = byRepo[r];
        arr.sort(function (a, b) { return a.rel.localeCompare(b.rel); });
        codeGroups.push({ repo: r, files: arr });
      });
    }

    codeGroups.forEach(function (grp) {
      var fid = nextFid++;
      var recs = [], sChars = 0, cid = 1, tMax = 0;
      grp.files.forEach(function (sf) {
        var lines = sf.content.split("\n");
        for (var start = 0; start < lines.length; start += 140) {
          var clean = scrubText(lines.slice(start, start + 140).join("\n"));
          if (clean.length < 16) continue;
          var endLine = Math.min(lines.length, start + 140);
          var ts = sf.ts;
          var iso = new Date(ts).toISOString();
          var id = "S" + fid + ":C" + cid;
          var label = sf.rel + ":" + (start + 1) + "-" + endLine;
          var formatted = "[" + id + " | " + iso.slice(0, 16).replace("T", " ") + "Z | code:" + grp.repo + " | " + label + "]\n" + clean;
          var rec = { id: id, fid: fid, cid: cid, ts: ts, isoUtc: iso, repo: grp.repo, title: "code:" + grp.repo, text: "File: " + label + "\n" + clean, formatted: formatted };
          recs.push(rec);
          recordMap[id] = rec;
          if (seenChunkIds[cid]) delete recordByChunkId[cid];
          else { seenChunkIds[cid] = true; recordByChunkId[cid] = rec; }
          cid++;
          sChars += formatted.length + 2;
          if (ts > tMax) tMax = ts;
        }
      });
      if (recs.length) {
        sessionsList.unshift({
          fid: fid, kind: "code", repo: grp.repo, title: "codebase:" + grp.repo + " (" + recs.length + " file chunks)",
          startTs: 1, endTs: tMax || Date.now(), chunkCount: recs.length, chars: sChars,
          tokens: Math.max(80, Math.round(sChars / CHARS_PER_TOKEN)), records: recs,
        });
      }
    });

    return {
      isDemo: !!opts.isDemo,
      isLocalBrowser: !opts.isDemo,
      sourceLabel: opts.sourceLabel || "Browser IndexedDB (" + rawFiles.length + " files)",
      sessions: sessionsList,
      sessionsNewestFirst: sessionsList,
      recordMap: recordMap,
      recordByChunkId: recordByChunkId,
      maxTokens: sessionsList.reduce(function (a, s) { return a + s.tokens; }, 0),
    };
  }

  function runKeywordBaseline(win, question, limit) {
    limit = limit || 8;
    var qt0 = performance.now();
    var rawWords = (question.toLowerCase().match(/[a-z0-9]{3,}/g) || []);
    var seen = {}, queryTerms = [];
    for (var i = 0; i < rawWords.length; i++) {
      var w = rawWords[i];
      if (!STOPWORDS[w] && !seen[w]) { seen[w] = 1; queryTerms.push(w); if (queryTerms.length >= 12) break; }
    }
    if (!queryTerms.length) return { queryTerms: [], indexMs: 0, searchMs: 0, hits: [] };

    var scored = [];
    win.selectedChronological.forEach(function (s) {
      s.records.forEach(function (r) {
        var low = r.text.toLowerCase();
        var score = 0;
        for (var j = 0; j < queryTerms.length; j++) {
          if (low.indexOf(queryTerms[j]) >= 0) score++;
        }
        if (score > 0) scored.push({ score: score, r: r });
      });
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    return {
      queryTerms: queryTerms,
      indexMs: 0,
      searchMs: Number((performance.now() - qt0).toFixed(2)),
      hits: scored.slice(0, limit).map(function (x) {
        return { id: x.r.id, repo: x.r.repo, title: x.r.title, ts: x.r.ts, text: x.r.text.slice(0, 260) };
      }),
    };
  }

  function verifyCitations(cat, text) {
    var matches = text.match(/S\d+:C\d+/gi) || [];
    var seen = {}, uniq = [];
    matches.forEach(function (m) { var u = m.toUpperCase(); if (!seen[u]) { seen[u] = 1; uniq.push(u); } });
    var byFid = {};
    cat.sessions.forEach(function (s) { byFid[s.fid] = s; });

    return uniq.map(function (id) {
      var parts = id.split(":");
      var fid = Number(parts[0].slice(1) || 0);
      var cid = Number(parts[1].slice(1) || 0);
      var pos = text.toUpperCase().indexOf(id);
      var ctxWin = pos >= 0 ? text.slice(Math.max(0, pos - 180), Math.min(text.length, pos + 80)) : "";
      var phrases = [], pm;
      var pqRe = /["']([^"'\n]{10,90})["']/g;
      while ((pm = pqRe.exec(ctxWin))) phrases.push(pm[1].toLowerCase());

      var baseRec = cat.recordMap[id];
      var snapped = null;
      if (!baseRec && cid > 0 && cat.recordByChunkId[cid]) {
        baseRec = cat.recordByChunkId[cid];
        snapped = "chunk-id";
      }
      if (!baseRec) return { id: id, verified: false, sessionExists: !!byFid[fid] };

      if (phrases.length) {
        var baseLow = baseRec.text.toLowerCase();
        var hasHere = phrases.some(function (q) { return baseLow.indexOf(q) >= 0; });
        if (!hasHere && byFid[baseRec.fid]) {
          var recs = byFid[baseRec.fid].records;
          var idx = recs.findIndex(function (r) { return r.id === baseRec.id; });
          if (idx >= 0) {
            for (var d = 1; d <= 4; d++) {
              var cands = [idx - d, idx + d];
              for (var k = 0; k < 2; k++) {
                var cand = recs[cands[k]];
                if (cand) {
                  var cLow = cand.text.toLowerCase();
                  if (phrases.some(function (q) { return cLow.indexOf(q) >= 0; })) {
                    return {
                      id: id, resolvedId: cand.id, verified: true, snapped: "neighbor-quote",
                      offsetChunks: cands[k] - idx, sessionExists: true,
                      repo: cand.repo, title: cand.title, ts: cand.ts, text: cand.text.slice(0, 520),
                    };
                  }
                }
              }
            }
          }
        }
      }
      return {
        id: id, resolvedId: baseRec.id, verified: true, snapped: snapped, sessionExists: true,
        repo: baseRec.repo, title: baseRec.title, ts: baseRec.ts, text: baseRec.text.slice(0, 520),
      };
    });
  }

  function lookupRecord(cat, id, radius) {
    radius = radius || 2;
    var norm = id.trim().replace(/^\[|\]$/g, "").toUpperCase();
    var rec = cat.recordMap[norm];
    var snappedFrom = null;
    if (!rec) {
      var m = /:C(\d+)$/.exec(norm);
      if (m && cat.recordByChunkId[Number(m[1])]) {
        rec = cat.recordByChunkId[Number(m[1])];
        snappedFrom = norm;
      }
    }
    if (!rec) return null;
    var sess = null;
    for (var i = 0; i < cat.sessions.length; i++) if (cat.sessions[i].fid === rec.fid) { sess = cat.sessions[i]; break; }
    if (!sess) return { ok: true, target: rec, snappedFrom: snappedFrom, neighbors: [rec] };
    var idx = sess.records.findIndex(function (r) { return r.id === rec.id; });
    return {
      ok: true,
      target: rec,
      snappedFrom: snappedFrom,
      neighbors: sess.records.slice(Math.max(0, idx - radius), Math.min(sess.records.length, idx + radius + 1)),
    };
  }

  function packWindow(cat, opts) {
    var budget = Number(opts.budgetTokens) || 3_600_000;
    var enabledSet = Array.isArray(opts.enabledFids) ? new Set(opts.enabledFids) : null;
    var pickedNewest = [], used = 0;
    cat.sessions.forEach(function (s) {
      if (enabledSet && !enabledSet.has(s.fid)) return;
      if (used + s.tokens <= budget || (pickedNewest.length === 0 && s.tokens <= budget * 1.35)) {
        pickedNewest.push(s);
        used += s.tokens;
      }
    });
    var pickedChron = pickedNewest.slice().sort(function (a, b) { return a.startTs - b.startTs || a.fid - b.fid; });
    var body = pickedChron.map(function (s) { return s.records.map(function (r) { return r.formatted; }).join("\n\n"); }).join("\n\n");
    var sig = pickedChron.map(function (s) { return String(s.fid); }).join(",");
    return sha1CacheUuid("mentat-savant-1.4:" + sig).then(function (cacheKey) {
      return {
        selectedChronological: pickedChron,
        estTokens: used,
        cacheKey: cacheKey,
        promptPrefix: "=== MULTI-AGENT WORKSPACE (CODE, DOCS & CHRONOLOGICAL SESSION TRANSCRIPTS) ===\n\n" + body + "\n\n=== QUESTION ===\n",
      };
    });
  }

  function askDirectSavant(cat, body, lenses, signal, cb) {
    var apiKey = getApiKey();
    if (!apiKey) return Promise.reject(new Error("NO_API_KEY"));

    var question = (body.question || "").trim();
    var diff = (body.diff || "").trim();
    if (body.lens) {
      var spec = lenses.filter(function (l) { return l.id === body.lens; })[0];
      if (!spec) return Promise.reject(new Error("Unknown lens '" + body.lens + "'"));
      if (spec.needsDiff) {
        if (!diff) return Promise.reject(new Error("Attach or paste a git diff first."));
        var clipped = diff.length > 18000 ? diff.slice(0, 18000) + "\n... [diff truncated at 18,000 chars]" : diff;
        question = spec.prompt + (question ? "\nAdditional reviewer focus: " + question + "\n" : "") + "\n\n=== PROPOSED GIT DIFF ===\n```diff\n" + clipped + "\n```";
      } else if (!question) {
        question = spec.prompt;
      }
    } else if (diff) {
      var revSpec = lenses.filter(function (l) { return l.id === "review"; })[0];
      question = (revSpec ? revSpec.prompt : "Review this diff:") + (question ? "\nFocus: " + question : "") + "\n\n=== PROPOSED GIT DIFF ===\n```diff\n" + diff.slice(0, 18000) + "\n```";
    }
    if (!question) return Promise.reject(new Error("Enter a question or pick an example first."));

    return packWindow(cat, body).then(function (win) {
      if (!win.selectedChronological.length) throw new Error("No entries inside the current token cap.");
      var fts = runKeywordBaseline(win, question.slice(0, 600), 4);
      cb.onFts(fts);

      var t0 = performance.now();
      var ms = function () { return Math.round(performance.now() - t0); };
      var timer = setInterval(function () { cb.onTick({ elapsedMs: ms(), warmHint: false }); }, 1000);
      cb.onStatus({ message: "Sending " + win.selectedChronological.length + " entries (~" + win.estTokens.toLocaleString() + " tokens) directly to subq-savant-1.4...", elapsedMs: 0 });

      return fetch(SUBQ_URL, {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "subq-savant-1.4",
          stream: true,
          store: false,
          prompt_cache_key: win.cacheKey,
          input: win.promptPrefix + question,
          instructions: MENTAT_INSTRUCTIONS,
          reasoning: { effort: "low" },
          max_output_tokens: 32768,
        }),
        signal: signal,
      }).then(function (res) {
        if (!res.ok || !res.body) {
          return res.text().catch(function () { return ""; }).then(function (t) {
            if (res.status === 401 || res.status === 403) {
              throw new Error("SubQ API key rejected (HTTP " + res.status + "). Check your key in API key settings.");
            }
            throw new Error("SubQ HTTP " + res.status + ": " + t.slice(0, 220));
          });
        }
        var reader = res.body.getReader(), dec = new TextDecoder(), buf = "", fullText = "", firstTextMs = null, sawReasoning = false;
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) { clearInterval(timer); return; }
            buf += dec.decode(r.value, { stream: true });
            var lines = buf.split("\n");
            buf = lines.pop() || "";
            for (var i = 0; i < lines.length; i++) {
              var line = lines[i].trim();
              if (line.indexOf("data:") !== 0 || line.indexOf("[DONE]") >= 0) continue;
              var evt;
              try { evt = JSON.parse(line.slice(5)); } catch (e) { continue; }
              if (!sawReasoning && typeof evt.type === "string" && evt.type.indexOf("reasoning") >= 0) {
                sawReasoning = true;
                cb.onStatus({ message: "Savant reasoning across " + win.selectedChronological.length + " entries...", elapsedMs: ms() });
              }
              if (evt.type === "response.output_text.delta" && evt.delta) {
                if (firstTextMs === null) firstTextMs = ms();
                fullText += evt.delta;
                cb.onDelta({ text: evt.delta, firstTextMs: firstTextMs });
              } else if (evt.type === "response.failed" || evt.type === "error") {
                throw new Error("Savant stream failed: " + JSON.stringify((evt.response && evt.response.error) || evt.error));
              } else if (evt.type === "response.completed" || evt.type === "response.incomplete") {
                clearInterval(timer);
                var usage = (evt.response && evt.response.usage) || {};
                var inputTokens = usage.input_tokens || win.estTokens;
                var cachedTokens = (usage.input_tokens_details && usage.input_tokens_details.cached_tokens) || 0;
                var outputTokens = usage.output_tokens || 0;
                var reasoningTokens = (usage.output_tokens_details && usage.output_tokens_details.reasoning_tokens) || 0;
                var uncached = Math.max(0, inputTokens - cachedTokens);
                var costUsd = Number(((uncached / 1e6) * 0.1 + (cachedTokens / 1e6) * 0.01 + (outputTokens / 1e6) * 0.5).toFixed(4));
                cb.onDone({
                  status: (evt.response && evt.response.status) || "completed",
                  sessions: win.selectedChronological.length,
                  inputTokens: inputTokens,
                  cachedTokens: cachedTokens,
                  outputTokens: outputTokens,
                  reasoningTokens: reasoningTokens,
                  firstTextMs: firstTextMs !== null ? firstTextMs : ms(),
                  totalMs: ms(),
                  costUsd: costUsd,
                  citations: verifyCitations(cat, fullText),
                });
                return;
              }
            }
            return pump();
          });
        }
        return pump().catch(function (err) { clearInterval(timer); throw err; });
      }, function (err) { clearInterval(timer); throw err; });
    });
  }

  // Lazy-fetch the 2.7 MB gzipped open-source demo workspace on static Cloudflare Pages and cache in memory
  var demoCachePromise = null;
  function loadStaticDemoCatalog(manifest, onProgress) {
    if (demoCachePromise) return demoCachePromise;
    var items = manifest.files || [];
    var done = 0;
    demoCachePromise = Promise.all(items.map(function (item) {
      return fetch("./demo/" + item.path).then(function (r) {
        if (!r.ok) throw new Error("Failed to fetch demo file " + item.path);
        return r.arrayBuffer();
      }).then(function (buf) {
        return item.path.endsWith(".gz") ? gunzipBytes(new Uint8Array(buf)) : new TextDecoder().decode(buf);
      }).then(function (text) {
        done++;
        if (onProgress) onProgress(done, items.length);
        return {
          id: item.path,
          name: item.path.split("/").pop(),
          relPath: item.path,
          repo: item.repo,
          kind: item.kind,
          size: text.length,
          mtimeMs: item.mtimeMs || Date.now(),
          text: text,
        };
      });
    })).then(function (rawFiles) {
      return compileBrowserCatalog(rawFiles, {
        isDemo: true,
        sourceLabel: "Bundled 3.15M open-source workspace · 3 codebases + 49 agent sessions",
      });
    }).catch(function (err) {
      demoCachePromise = null;
      throw err;
    });
    return demoCachePromise;
  }

  function getApiKey() {
    try { return (localStorage.getItem(KEY_STORAGE) || "").trim(); } catch (e) { return ""; }
  }
  function setApiKey(k) {
    try {
      var trimmed = String(k || "").trim();
      if (trimmed) localStorage.setItem(KEY_STORAGE, trimmed);
      else localStorage.removeItem(KEY_STORAGE);
    } catch (e) {}
  }
  function getWorkspaceMode() {
    try { return localStorage.getItem(WORKSPACE_MODE_KEY) || "auto"; } catch (e) { return "auto"; }
  }
  function setWorkspaceMode(m) {
    try { localStorage.setItem(WORKSPACE_MODE_KEY, m); } catch (e) {}
  }

  window.MentatBrowserEngine = {
    getApiKey: getApiKey,
    setApiKey: setApiKey,
    getWorkspaceMode: getWorkspaceMode,
    setWorkspaceMode: setWorkspaceMode,
    idbListFiles: idbListFiles,
    idbPutFiles: idbPutFiles,
    idbClear: idbClear,
    decodeFileRecord: decodeFileRecord,
    collectDataTransferFiles: collectDataTransferFiles,
    compileBrowserCatalog: compileBrowserCatalog,
    loadStaticDemoCatalog: loadStaticDemoCatalog,
    lookupRecord: lookupRecord,
    askDirectSavant: askDirectSavant,
  };
})();
