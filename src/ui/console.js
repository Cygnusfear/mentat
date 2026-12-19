// Mentat console client. Endpoints: GET /sessions, GET /record/:id, POST /ask (SSE: fts, status, tick, delta, done, error).
// Two screens. Ask: the question box, example questions, what is in context. Answer: the box docked on top and two
// stamp tabs (Savant's answer, the keyword search baseline). The answer ends with the shelf of everything in context,
// one printed packet per codebase, doc set and session, oldest first; Savant's citations land on it as seals.
(function () {
  "use strict";

  var BOOT = JSON.parse(document.getElementById("boot").textContent);
  var $ = function (id) { return document.getElementById(id); };
  var app = $("app"), q = $("q"), composer = $("composer"), chips = $("chips"), side = $("side");
  var KNOWN = ["gpu-renderer", "deploy-infra", "telemetry-sdk", "sync-daemon", "edge-proxy", "cli-workbench"];
  var REPO_PRINT = { "pi-agent": "telemetry-sdk", "maitake": "deploy-infra", "maiboard": "gpu-renderer", "babelfish": "sync-daemon" };
  var DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
  var CITE_RE = /\[(S\d+:C\d+(?:\s*[,;]\s*S\d+:C\d+)*)\]/g;
  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Example questions shown under the box. Each one runs a tuned lens prompt on the server: the box shows the short
  // question, and an unedited example is sent as its lens id so the server adds the full prompt.
  var EXAMPLES = {
    review: { label: "Review a diff", q: "", icon: '<path d="M6 3v12M18 9v12M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 15c0-4 12-2 12-6" />' },
    conflicts: { label: "Find conflicts across repos", q: "Where did agents contradict each other, rely on an overturned measurement, or break a contract between repos?", icon: '<path d="M7 7h11l-3-3M17 17H6l3 3" />' },
    brief: { label: "Brief me on today", q: "Write me a one-page brief: what shipped and is verified, the top hidden risks, what is stuck, and the one decision for today.", icon: '<path d="M7 3h7l4 4v14H7zM14 3v4h4M10 12h5M10 16h5" />' },
    bluff: { label: "Catch overconfident claims", q: "Where did an agent say done, fixed or verified while the evidence around it says otherwise?", icon: '<circle cx="11" cy="11" r="6" /><path d="M20 20l-4.5-4.5" />' },
    rules: { label: "Draft AGENTS.md rules", q: "Which mistakes repeat across sessions, and which AGENTS.md rules would have prevented them?", icon: '<path d="M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1" />' },
    invariants: { label: "List unwritten rules", q: "Which hard-won limits and quirks are buried in these sessions that nobody wrote down?", icon: '<path d="M14 7a4 4 0 1 1-4 4M10 11l-7 7v3h3l1-1v-2h2v-2h2" />' },
    mirror: { label: "Mirror my habits", q: "Which of my instincts paid off later, where are my blind spots, and what should I change next week?", icon: '<circle cx="12" cy="12" r="8" /><path d="M9 10h.01M15 10h.01M9 15c1.5 1.2 4.5 1.2 6 0" />' },
    roast: { label: "Roast my engineering", q: "Give an honest, unflattering evaluation of the maintainer's engineering skill across these sessions — zero praise without receipts.", icon: '<path d="M12 2c1 4-2 6 0 10 2-2 3-4 2-6 3 2 5 5 5 8a7 7 0 1 1-14 0c0-3 2-6 5-8 0 2 1 3 2 4z" />' },
    judge: { label: "Judge competence", q: "Evaluate technical competence and explanation quality in these transcripts: real depth vs. hand-waving or errors.", icon: '<path d="M12 3v18M5 7h14M6 7l-3 7h6l-3-7zM18 7l-3 7h6l-3-7z" />' },
  };
  var ORDER = ["review", "conflicts", "brief", "bluff", "rules", "invariants", "mirror", "roast", "judge"];

  // workspace
  var Engine = window.MentatBrowserEngine || null;
  var browserFullCatalog = null, staticManifest = null, usingBrowserEngine = BOOT.mode === "static", pendingBody = null;
  var catalog = null, byFid = {}, enabledSet = null, budget = Number(BOOT.defaultBudget) || 3600000, budgetMax = 3850000;
  // question box
  var diffText = BOOT.sampleDiff || "", diffOn = false, chipLens = null;
  // the current run
  var controller = null, lastBody = null, runSessions = [], answerRaw = "", citeState = {}, sealed = {}, kwFids = {};
  var fts = null, noteSeen = {}, renderQueued = false, firstDelta = true, runEnded = false, lastFocus = null;

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; });
  }
  function fmtTok(n) { return n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : Math.round(n / 1e3) + "k"; }
  function fmtShort(n) { return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? (n / 1e3).toFixed(1) + "k" : String(n); }
  function fmtDate(ms) {
    if (!ms || ms <= 1) return "code";
    return new Date(ms).toLocaleString(undefined, { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }
  function fidOf(id) { var m = /^S(\d+):/.exec(id); return m ? Number(m[1]) : null; }

  // The workspace label must never show a home directory on screen (it ends up in demo videos).
  function safeSource(c) {
    if (c.isLocalBrowser) return c.sourceLabel || "Browser IndexedDB workspace";
    if (c.isDemo) return "Bundled 3.15M OSS demo · demo/sessions + demo/code";
    return String(c.sourceLabel || "").replace(/\/(?:Users|home)\/[^/\s)\]]+/g, "~");
  }
  function updateKeyBtn() {
    var kb = $("keyBtn");
    if (!kb || !Engine) return;
    var show = BOOT.mode === "static" || usingBrowserEngine;
    kb.hidden = !show;
    if (show) {
      var has = !!Engine.getApiKey();
      kb.textContent = has ? "API key ✓" : "Set API key";
    }
  }
  // Packet colour follows the repo: the six demo repos keep their own print, others share them by a stable hash.
  function colourOf(s) {
    if (!s || s.kind === "code") return "code";
    if (REPO_PRINT[s.repo]) return REPO_PRINT[s.repo];
    if (KNOWN.indexOf(s.repo) >= 0) return s.repo;
    var h = 0;
    for (var i = 0; i < s.repo.length; i++) h = (h * 31 + s.repo.charCodeAt(i)) >>> 0;
    return KNOWN[h % KNOWN.length];
  }
  function labelOf(s) {
    if (s.kind === "code") return s.repo && s.repo !== "code" ? s.repo : "Code";
    if (s.kind === "doc") return s.repo && s.repo !== "docs" ? s.repo : "Docs";
    return s.repo;
  }
  function tilt(fid, spread, base) { return (base + (((fid * 47) % 17) / 16 - 0.5) * spread).toFixed(1) + "deg"; }

  // ---------- what is in context ----------
  function selectedSessions() {
    if (!catalog) return [];
    var used = 0, picked = [];
    catalog.sessions.forEach(function (s) {
      if (enabledSet && !enabledSet.has(s.fid)) return;
      if (used + s.tokens <= budget || (picked.length === 0 && s.tokens <= budget * 1.35)) { picked.push(s); used += s.tokens; }
    });
    return picked;
  }
  function windowFacts(picked) {
    var code = 0, docs = 0, repos = {}, used = 0, records = 0;
    picked.forEach(function (s) {
      used += s.tokens; records += s.chunkCount;
      if (s.kind === "code") code++; else if (s.kind === "doc") docs++;
      if (s.kind !== "code") repos[s.repo] = 1;
    });
    return { code: code, docs: docs, sessions: picked.length - code - docs, repos: Object.keys(repos).length, used: used, records: records };
  }
  function contextLine() {
    if (!catalog) return;
    var f = windowFacts(selectedSessions()), parts = [];
    if (f.code) parts.push("<b>" + plural(f.code, "codebase", "codebases") + "</b>");
    if (f.docs) parts.push("<b>" + plural(f.docs, "doc set", "doc sets") + "</b>");
    parts.push("<b>" + plural(f.sessions, "agent session", "agent sessions") + "</b>");
    $("ctxLine").innerHTML = "In context: " + parts.join(", ") + (f.repos ? " across <b>" + plural(f.repos, "repo", "repos") + "</b>" : "") +
      " · " + fmtTok(f.used) + " tokens · <u>Change</u>";
  }

  // ---------- question box ----------
  function running() { return !!controller; }
  function canSend() { $("send").disabled = running() || (!q.value.trim() && !diffOn); }
  function grow() {
    if ($("slot").contains(composer) && !$("slot").classList.contains("open")) { q.style.height = ""; return; }
    q.style.height = "auto";
    q.style.height = Math.min(q.scrollHeight, 220) + "px";
  }
  function diffSummary() {
    var files = (diffText.match(/^diff --git /gm) || []).length;
    var adds = (diffText.match(/^\+(?!\+\+)/gm) || []).length, dels = (diffText.match(/^-(?!--)/gm) || []).length;
    if (!diffText.trim()) return "No diff yet";
    return (diffText === BOOT.sampleDiff ? "Sample diff" : "Diff") + " · " + plural(files, "file", "files") + " · +" + adds + " −" + dels;
  }
  function attachDiff(on) {
    diffOn = on;
    $("attach").hidden = !on;
    $("attachText").textContent = diffSummary();
    q.placeholder = on ? "Optional: what should the review focus on?" : "Ask about your code, docs and agent sessions…";
    canSend();
    if (on && !diffText.trim()) openSide("diff", null, true);
  }

  function renderChips() {
    var lenses = BOOT.lenses.slice().sort(function (a, b) {
      var ia = ORDER.indexOf(a.id), ib = ORDER.indexOf(b.id);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    chips.innerHTML = lenses.map(function (l) {
      var e = EXAMPLES[l.id] || { label: l.label, icon: '<circle cx="12" cy="12" r="7" />' };
      return '<button class="chip" type="button" data-lens="' + esc(l.id) + '" title="' + esc(l.shortDesc) + '"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + e.icon + "</svg>" + esc(e.label) + "</button>";
    }).join("");
  }
  function pickExample(id) {
    var l = BOOT.lenses.filter(function (x) { return x.id === id; })[0];
    if (!l) return;
    var e = EXAMPLES[id] || { q: l.shortDesc };
    var text = l.needsDiff ? "" : e.q;
    chipLens = { id: l.id, q: text };
    q.value = text;
    attachDiff(!!l.needsDiff);
    grow();
    q.focus();
  }

  function dock(on) {
    if (on) { $("slot").appendChild(composer); $("slot").appendChild(chips); }
    else { $("ask").insertBefore(chips, $("ctxLine")); $("ask").insertBefore(composer, chips); }
    $("slot").classList.remove("open");
    grow();
  }
  function setState(s) {
    app.dataset.state = s;
    dock(s !== "ask");
    canSend();
  }

  function submit() {
    if (running()) return;
    var text = q.value.trim();
    if (diffOn && !diffText.trim()) { openSide("diff", null, true); return; }
    if (!text && !diffOn) { q.focus(); return; }
    var body = { budgetTokens: budget };
    if (enabledSet) body.enabledFids = Array.from(enabledSet);
    if (diffOn) { body.lens = "review"; body.diff = diffText; body.question = text; }
    else if (chipLens && text === chipLens.q) { body.lens = chipLens.id; body.question = ""; }
    else {
      var matchedLens = ORDER.filter(function (k) { return EXAMPLES[k] && EXAMPLES[k].q && EXAMPLES[k].q === text; })[0];
      if (matchedLens) { body.lens = matchedLens; body.question = ""; }
      else body.question = text;
    }
    start(body);
  }

  // ---------- markdown: a small safe subset, with citation chips and tables ----------
  function citeBtn(id) {
    var st = citeState[id], target = st && st.target ? st.target : id;
    var cls = !st ? "" : st.verified ? " ok" : " bad";
    var label = "Open " + target + (!st ? "" : st.verified ? ", found on disk" : ", not found on disk");
    return '<button class="cite' + cls + '" type="button" data-id="' + esc(target) + '" aria-label="' + esc(label) + '">' + esc(id) + "</button>";
  }
  function inline(s) {
    return esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
      .replace(CITE_RE, function (_, g) { return g.split(/\s*[,;]\s*/).map(citeBtn).join(""); });
  }
  function md(src) {
    var out = [], para = [], list = null, table = null, code = null, blank = false;
    function fp() { if (para.length) { out.push("<p>" + inline(para.join(" ")) + "</p>"); para = []; } }
    function fl() {
      if (!list) return;
      out.push((list.t === "ol" && list.start > 1 ? '<ol start="' + list.start + '">' : "<" + list.t + ">") +
        list.i.map(function (x) { return "<li>" + inline(x) + "</li>"; }).join("") + "</" + list.t + ">");
      list = null; blank = false;
    }
    function ft() {
      if (!table) return;
      var rows = table.filter(function (r) { return !/^\s*\|?\s*:?-{3,}/.test(r); }).map(function (r) {
        return r.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|");
      });
      var head = rows.shift() || [];
      out.push('<div class="tbl"><table><thead><tr>' + head.map(function (c) { return "<th>" + inline(c.trim()) + "</th>"; }).join("") + "</tr></thead><tbody>" +
        rows.map(function (r) { return "<tr>" + r.map(function (c) { return "<td>" + inline(c.trim()) + "</td>"; }).join("") + "</tr>"; }).join("") + "</tbody></table></div>");
      table = null;
    }
    src.replace(/\r/g, "").split("\n").forEach(function (line) {
      if (/^```/.test(line)) {
        if (code) { out.push("<pre><code>" + esc(code.join("\n")) + "</code></pre>"); code = null; }
        else { fp(); fl(); ft(); code = []; }
        return;
      }
      if (code) { code.push(line); return; }
      if (/^\s*\|/.test(line)) { fp(); fl(); (table = table || []).push(line); return; }
      ft();
      var h = /^(#{1,4})\s+(.*)$/.exec(line), ul = /^\s*[-*•]\s+(.*)$/.exec(line), ol = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
      if (h) { fp(); fl(); out.push(h[1].length <= 2 ? "<h3>" + inline(h[2]) + "</h3>" : "<h4>" + inline(h[2]) + "</h4>"); }
      else if (ul || ol) {
        fp();
        var t = ul ? "ul" : "ol";
        if (!list || list.t !== t) { fl(); list = { t: t, i: [], start: ol ? Number(ol[1]) : 1 }; }
        list.i.push(ul ? ul[1] : ol[2]);
        blank = false;
      } else if (!line.trim()) { fp(); if (list) blank = true; }      // a blank line may sit between items of one list
      else if (list && (/^\s{2,}\S/.test(line) || !blank)) { list.i[list.i.length - 1] += " " + line.trim(); }
      else { fl(); para.push(line.trim()); }
    });
    if (code) out.push("<pre><code>" + esc(code.join("\n")) + "</code></pre>");
    ft(); fp(); fl();
    return out.join("");
  }

  // ---------- the shelf: everything in context, oldest first ----------
  function shelfOrder(list) {
    var rank = function (s) { return s.kind === "code" ? 0 : s.kind === "doc" ? 1 : 2; };
    return list.slice().sort(function (a, b) { return rank(a) - rank(b) || (a.startTs || 0) - (b.startTs || 0) || a.fid - b.fid; });
  }
  var fitCache = {}, measure = document.createElement("canvas").getContext("2d");
  function layoutShelf() {
    var shelf = $("shelf"), width = shelf.clientWidth;
    if (!width || !runSessions.length) return;
    var list = shelfOrder(runSessions), n = list.length;
    var gap = width < 600 ? 4 : 8, minW = width < 600 ? 70 : 96, maxW = 118;
    var maxPer = Math.max(1, Math.floor((width * 0.95 + gap) / (minW + gap)));
    var rows = Math.ceil(n / maxPer), per = Math.ceil(n / rows);
    var pw = Math.min(maxW, Math.floor((width - gap * (per - 1)) / (per + 0.8)));
    shelf.style.setProperty("--pw", pw + "px");
    shelf.style.setProperty("--gap", Math.max(gap, Math.round((width - pw * 0.8 - per * pw) / Math.max(1, per - 1))) + "px");
    var html = "";
    for (var r = 0; r < rows; r++) {
      var part = list.slice(r * per, (r + 1) * per);
      if (!part.length) break;
      html += '<div class="row' + (part.length < per * 0.6 ? " sparse" : "") + '"><ol class="packets">' + part.map(function (s, i) {
        var right = s.startTs > 1
          ? "<i>" + DAYS[new Date(s.startTs).getDay()] + "</i><b>" + new Date(s.startTs).getDate() + "</b>"
          : "<i>Recs</i><b>" + s.chunkCount + "</b>";
        var name = "S" + s.fid + " · " + s.repo + " · " + s.title;
        return '<li class="packet" style="--i:' + (r * per + i) + '" data-fid="' + s.fid + '" data-c="' + colourOf(s) + '" title="' + esc(name + " · " + s.tokens.toLocaleString() + " tokens") + '">' +
          '<span class="plate" aria-hidden="true"></span><span class="sr">' + esc(name) + '</span><span class="lab" aria-hidden="true">' + esc(labelOf(s)) + "</span>" +
          '<span class="strip" aria-hidden="true"><span class="tok"><b>' + fmtShort(s.tokens) + '</b><i>Tokens<br>net</i></span><span class="day">' + right + "</span></span></li>";
      }).join("") + '</ol><div class="plank" aria-hidden="true"></div></div>';
    }
    shelf.innerHTML = html;
    // Each label is set as large as its band allows (CODE large, TELEMETRY-SDK smaller), in cqw of the packet.
    measure.font = "700 100px Akshar";
    shelf.querySelectorAll(".lab").forEach(function (el) {
      var t = el.textContent.toUpperCase();
      if (!(t in fitCache)) fitCache[t] = Math.min(27, 7800 / (measure.measureText(t).width || 1)).toFixed(2);
      el.style.setProperty("--fit", fitCache[t]);
    });
    Object.keys(sealed).forEach(function (f) { paintSeal(Number(f), false); });
    Object.keys(kwFids).forEach(function (f) { paintKw(Number(f)); });
  }
  function packetEl(fid) { return $("shelf").querySelector('.packet[data-fid="' + fid + '"]'); }
  function paintSeal(fid, animate) {
    var p = packetEl(fid), st = sealed[fid];
    if (!p || !st) return;
    var s = p.querySelector(".seal");
    if (!s) {
      s = document.createElement("button");
      s.type = "button";
      s.className = "seal" + (animate && !reduceMotion ? " landing" : "");
      s.style.setProperty("--rot", tilt(fid, 18, -6));
      p.appendChild(s);
    }
    var first = st.ids[0], more = st.ids.length > 1 ? " +" + (st.ids.length - 1) : "";
    var sub = st.state === "ok" ? "on disk" : st.state === "bad" ? "not found" : "cited";
    s.dataset.id = (citeState[first] && citeState[first].target) || first;
    s.classList.toggle("bad", st.state === "bad");
    s.setAttribute("aria-label", "Open " + first + ", cited by Savant" + (st.state === "ok" ? ", found on disk" : st.state === "bad" ? ", not found on disk" : "") +
      (more ? ", and " + (st.ids.length - 1) + " more from this entry" : ""));
    s.innerHTML = "<b>" + esc(first) + "</b><span>" + sub + esc(more) + "</span>";
  }
  function paintKw(fid) {
    var p = packetEl(fid);
    if (!p || p.querySelector(".kw")) return;
    var t = document.createElement("span");
    t.className = "kw";
    t.textContent = "KW";
    t.setAttribute("aria-label", "Keyword search matched this entry");
    t.style.setProperty("--kr", tilt(fid, 10, -8));
    p.appendChild(t);
  }
  // New citations in the streamed text stamp their packets as they arrive.
  function stampFromText(text) {
    var m, re = /S(\d+):C\d+/g;
    while ((m = re.exec(text))) {
      var fid = Number(m[1]);
      if (!byFid[fid]) continue;
      var st = sealed[fid] || (sealed[fid] = { ids: [], state: "pending" });
      if (st.ids.indexOf(m[0]) < 0) { st.ids.push(m[0]); paintSeal(fid, st.ids.length === 1); }
    }
  }

  // ---------- marginalia: the packets each paragraph cites, in the left margin ----------
  function offTop(el, stop) { var t = 0; while (el && el !== stop) { t += el.offsetTop; el = el.offsetParent; } return t; }
  function marginalia(animate) {
    var mdEl = $("md");
    mdEl.querySelectorAll(".mnote").forEach(function (n) { n.remove(); });
    mdEl.querySelectorAll("p, li, tr").forEach(function (block, bi) {
      var fids = [], first = {};
      block.querySelectorAll(":scope > .cite, :scope > td > .cite, :scope > strong > .cite, :scope > em > .cite").forEach(function (c) {
        var fid = fidOf(c.dataset.id);
        if (fid != null && byFid[fid] && fids.indexOf(fid) < 0) { fids.push(fid); first[fid] = c.dataset.id; }
      });
      if (!fids.length) return;
      var k = bi + ":" + fids.join(",");
      var note = document.createElement("div");
      note.className = "mnote" + (animate && !noteSeen[k] && !reduceMotion ? " landing" : "");
      noteSeen[k] = true;
      note.style.top = (offTop(block, mdEl) + 1) + "px";
      note.innerHTML = fids.slice(0, 3).map(function (f, i) {
        var s = byFid[f];
        return '<button type="button" data-c="' + colourOf(s) + '" data-id="' + esc(first[f]) + '" style="--mr:' + ((i % 2 ? 4 : -4) + (f % 3) - 1) + 'deg" title="' +
          esc("S" + f + " · " + s.repo + " · " + s.title) + '" aria-label="' + esc("Open " + first[f] + " from " + s.repo) + '"></button>';
      }).join("") + (fids.length > 3 ? "<span>+" + (fids.length - 3) + "</span>" : "");
      mdEl.appendChild(note);
    });
  }

  function renderAnswer(streaming) {
    $("md").innerHTML = md(answerRaw);
    $("md").classList.toggle("streaming", streaming);
    stampFromText(answerRaw);
    marginalia(streaming);
  }
  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(function () { renderQueued = false; if (!runEnded) renderAnswer(true); });
  }

  // ---------- tabs: each is the top half of a round stamp, cut on the divider ----------
  // kind: ghost (no verdict yet), neutral, ok, part, bad. num null = still working (blinking dots).
  function stampTab(el, kind, num, cap, land) {
    var label = el.id === "tabS" ? "Savant 1.4" : "Keyword search", k = el.id;
    el.dataset.k = kind;
    el.innerHTML = '<span class="tw"><span class="wash"></span><span class="ink"></span><svg viewBox="0 0 100 100" aria-hidden="true"><defs>' +
      '<path id="' + k + 'Arc" d="M15.4,50 A34.6,34.6 0 0 1 84.6,50"/></defs>' +
      '<text class="arc"><textPath href="#' + k + 'Arc" startOffset="50%" text-anchor="middle">' + label + "</textPath></text>" +
      (num === null
        ? '<g class="wait"><circle cx="44" cy="36" r="1.7"/><circle cx="50" cy="36" r="1.7"/><circle cx="56" cy="36" r="1.7"/></g>'
        : '<text class="num" x="50" y="35.6" text-anchor="middle" dominant-baseline="central">' + esc(num) + "</text>") +
      (cap ? '<text class="cap" x="50" y="47.6" text-anchor="middle">' + esc(cap) + "</text>" : "") +
      "</svg></span>";
    el.setAttribute("aria-label", label + (num !== null && num !== "" ? ", " + String(num).replace("/", " of ") : "") + (cap ? " " + cap : ""));
    el.classList.remove("landing");
    if (land && !reduceMotion) { void el.offsetWidth; el.classList.add("landing"); }
  }
  function tab(which, focus) {
    var k = which === "k";
    $("tabS").setAttribute("aria-selected", String(!k)); $("tabS").tabIndex = k ? -1 : 0;
    $("tabK").setAttribute("aria-selected", String(k)); $("tabK").tabIndex = k ? 0 : -1;
    $("panelS").hidden = k; $("panelK").hidden = !k;
    $("scroll").scrollTop = 0;
    if (focus) $(k ? "tabK" : "tabS").focus();
    if (!k) requestAnimationFrame(function () { layoutShelf(); marginalia(false); });
  }

  // ---------- keyword search panel ----------
  function kwPanel(reach) {
    if (!fts) { $("panelK").innerHTML = ""; return; }
    var hits = fts.hits || [];
    var lead = !reach
      ? "Keyword search returned " + plural(hits.length, "match", "matches") + " in " + fts.searchMs + " ms."
      : reach.found === 0
      ? "Keyword search found <em>none</em> of the " + reach.of + " records Savant cited."
      : "Keyword search found " + reach.found + " of the " + reach.of + " records Savant cited.";
    $("panelK").innerHTML = '<h2 class="kw-lead">' + lead + "</h2>" +
      '<p class="kw-why">It is fast because it only looks up the words in your question. Evidence written in other words stays out of reach. This is the retrieval step most RAG tools rely on.</p>' +
      ((fts.queryTerms || []).length ? '<p class="terms">Searched for ' + fts.queryTerms.slice(0, 12).map(function (t) { return "<code>" + esc(t) + "</code>"; }).join("") + "</p>" : "") +
      '<div class="hits">' + hits.map(function (h) {
        return '<article class="hit"><div class="hit-h"><button class="linkish" type="button" data-id="' + esc(h.id) + '">' + esc(h.id) + "</button><span>" + esc(h.repo) + " · " + esc(fmtDate(h.ts)) + "</span></div><p>" + esc(h.text) + "…</p></article>";
      }).join("") + "</div>";
  }

  function legend(done) {
    var n = runSessions.length;
    if (!done) {
      $("legend").innerHTML = "<span>All <b>" + n + "</b> entries in context, oldest first · <b>" + fmtTok(windowFacts(runSessions).used) + "</b> tokens</span>";
      return;
    }
    var cited = Object.keys(sealed).length, kws = Object.keys(kwFids).length;
    $("legend").innerHTML = '<span><i class="l-seal"></i>Cited by Savant: <b>' + cited + " of " + n + "</b></span>" +
      '<span><i class="l-kw"></i>Matched by keyword search: <b>' + kws + " of " + n + "</b></span>";
  }

  // ---------- a run ----------
  function clearRun() {
    answerRaw = ""; citeState = {}; sealed = {}; kwFids = {}; fts = null; noteSeen = {}; firstDelta = true; runEnded = false;
    $("md").innerHTML = ""; $("md").classList.remove("streaming");
    $("banner").hidden = true; $("banner").textContent = "";
    $("stamp").hidden = true; $("stamp").className = "stamp";
    $("facts").innerHTML = ""; $("legend").innerHTML = ""; $("status").textContent = ""; $("timer").textContent = "";
    $("sources").hidden = false; $("shelf").classList.remove("reading"); $("shelf").innerHTML = "";
    $("srcTitle").textContent = "Where this answer comes from";
    removeBlock(".thinking"); removeBlock(".error");
    stampTab($("tabS"), "ghost", null, ""); stampTab($("tabK"), "ghost", null, "");
    kwPanel(null);
    tab("s");
  }
  function removeBlock(sel) { var el = $("panelS").querySelector(sel); if (el) el.remove(); }

  function canReplayLens(body) {
    if (!body || !body.lens || ORDER.indexOf(body.lens) < 0) return false;
    if (catalog && catalog.isLocalBrowser) return false;
    if (body.enabledFids && catalog && body.enabledFids.length !== catalog.sessions.length) return false;
    if (body.lens === "review") return !(body.question || "").trim() && (body.diff || "").trim() === (BOOT.sampleDiff || "").trim();
    return !(body.question || "").trim();
  }

  function playRecordedRun(lensId, body) {
    clearRun();
    lastBody = body;
    runSessions = selectedSessions();
    controller = new AbortController();
    var ctl = controller;
    setState("thinking");
    q.blur();

    var th = document.createElement("div");
    th.className = "thinking";
    th.innerHTML = '<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><span>Replaying recorded Savant 1.4 run across ' + runSessions.length + " entries…</span>";
    $("panelS").insertBefore(th, $("md"));
    $("srcTitle").textContent = "What Savant is reading";
    $("shelf").classList.add("reading");
    legend(false);
    stampTab($("tabS"), "ghost", null, "replaying");
    $("status").textContent = "Loading recorded run…";
    requestAnimationFrame(layoutShelf);

    var t0 = performance.now();
    var tickTimer = setInterval(function () {
      if (ctl === controller) $("timer").textContent = ((performance.now() - t0) / 1000).toFixed(1) + " s";
    }, 100);

    fetch("./demo/replays/" + encodeURIComponent(lensId) + ".json", { signal: ctl.signal })
      .then(function (r) {
        if (!r.ok) throw new Error("No recorded run available for " + lensId + " (HTTP " + r.status + ")");
        return r.json();
      })
      .then(function (rep) {
        if (ctl !== controller) return;
        if (rep.fts) onFts(rep.fts);
        var full = String(rep.answer || ""), pos = 0;
        var chunkSize = Math.max(40, Math.ceil(full.length / 75));
        return new Promise(function (resolve) {
          function step() {
            if (ctl !== controller) return resolve();
            if (pos >= full.length) {
              clearInterval(tickTimer);
              onDone(rep.done || {});
              $("status").textContent = "Recorded run, 18 Dec";
              return resolve();
            }
            onDelta({ text: full.slice(pos, pos + chunkSize) });
            pos += chunkSize;
            setTimeout(step, 18);
          }
          setTimeout(step, 120);
        });
      })
      .catch(function (err) {
        clearInterval(tickTimer);
        if (ctl !== controller) return;
        if (err && err.name === "AbortError") onStopped(); else onError(err ? err.message : String(err));
      })
      .then(function () {
        clearInterval(tickTimer);
        if (ctl !== controller) return;
        if (!runEnded && app.dataset.state !== "ask") onError("Recorded run ended before completion.");
        controller = null;
        if (app.dataset.state === "thinking") setState("answer");
        canSend();
      });
  }

  function start(body) {
    if (controller) controller.abort();
    closeSide();
    if ((usingBrowserEngine || BOOT.mode === "static") && Engine && !Engine.getApiKey()) {
      if (canReplayLens(body)) {
        playRecordedRun(body.lens, body);
        return;
      }
      pendingBody = body;
      openSide("key");
      return;
    }
    clearRun();
    lastBody = body;
    runSessions = selectedSessions();
    controller = new AbortController();
    setState("thinking");
    q.blur();

    var th = document.createElement("div");
    th.className = "thinking";
    th.innerHTML = '<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><span>Savant is reading all ' + runSessions.length + " entries in one request. The answer appears here as it is written.</span>";
    $("panelS").insertBefore(th, $("md"));
    $("srcTitle").textContent = "What Savant is reading";
    $("shelf").classList.add("reading");
    legend(false);
    stampTab($("tabS"), "ghost", null, "reading");
    $("status").textContent = "Packing code, docs and sessions, oldest first";
    requestAnimationFrame(layoutShelf);

    var ctl = controller;
    if ((usingBrowserEngine || BOOT.mode === "static") && Engine) {
      var loadP = browserFullCatalog
        ? Promise.resolve(browserFullCatalog)
        : Engine.loadStaticDemoCatalog(staticManifest, function (done, tot) {
            if (ctl === controller) $("status").textContent = "Unpacking demo workspace into browser memory (" + done + "/" + tot + ")…";
          }).then(function (fc) { browserFullCatalog = fc; return fc; });

      loadP.then(function (fc) {
        if (ctl !== controller) return;
        return Engine.askDirectSavant(fc, body, BOOT.lenses, ctl.signal, {
          onFts: function (p) { if (ctl === controller) onFts(p); },
          onStatus: function (p) { if (ctl === controller) $("status").textContent = p.message; },
          onTick: function (p) { if (ctl === controller) $("timer").textContent = (p.elapsedMs / 1000).toFixed(1) + " s"; },
          onDelta: function (p) { if (ctl === controller) onDelta(p); },
          onDone: function (p) { if (ctl === controller) onDone(p); },
        });
      }).catch(function (err) {
        if (ctl !== controller) return;
        if (err && err.message === "NO_API_KEY") {
          pendingBody = body;
          controller = null;
          setState("ask");
          openSide("key");
          return;
        }
        if (err && err.name === "AbortError") onStopped(); else onError(err ? err.message : String(err));
      }).then(function () {
        if (ctl !== controller) return;
        if (!runEnded && app.dataset.state !== "ask") onError("Savant stream ended before completion.");
        controller = null;
        if (app.dataset.state === "thinking") setState("answer");
        canSend();
      });
      return;
    }

    fetch("/ask", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal })
      .then(function (res) {
        if (!res.ok) return res.json().catch(function () { return { error: "HTTP " + res.status }; }).then(function (e) { throw new Error(e.error || "Request failed"); });
        var reader = res.body.getReader(), dec = new TextDecoder(), buf = "";
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) return;
            buf += dec.decode(r.value, { stream: true });
            var parts = buf.split("\n\n");
            buf = parts.pop() || "";
            parts.forEach(function (raw) {
              var data = "", ev = "message";
              raw.split("\n").forEach(function (line) {
                if (line.indexOf("event:") === 0) ev = line.slice(6).trim();
                else if (line.indexOf("data:") === 0) data += line.slice(5).trim();
              });
              if (!data || ctl !== controller) return;
              var p = JSON.parse(data);
              if (ev === "fts") onFts(p);
              else if (ev === "status") $("status").textContent = p.message;
              else if (ev === "tick") $("timer").textContent = (p.elapsedMs / 1000).toFixed(1) + " s";
              else if (ev === "delta") onDelta(p);
              else if (ev === "done") onDone(p);
              else if (ev === "error") onError(p.message);
            });
            return pump();
          });
        }
        return pump();
      })
      .catch(function (err) {
        if (ctl !== controller) return;
        if (err.name === "AbortError") onStopped(); else onError(err.message);
      })
      .then(function () {
        if (ctl !== controller) return;
        if (!runEnded) onError("The connection closed before Savant finished.");
        controller = null;
        if (app.dataset.state === "thinking") setState("answer");
        canSend();
      });
  }

  function onFts(p) {
    fts = p;
    (p.hits || []).forEach(function (h) {
      var fid = fidOf(h.id);
      if (fid != null && byFid[fid] && !kwFids[fid]) { kwFids[fid] = true; paintKw(fid); }
    });
    var n = (p.hits || []).length;
    stampTab($("tabK"), "neutral", String(n), (n === 1 ? "match · " : "matches · ") + p.searchMs + " ms");
    kwPanel(null);
  }

  function endThinking() {
    removeBlock(".thinking");
    $("shelf").classList.remove("reading");
    $("srcTitle").textContent = "Where this answer comes from";
  }

  function onDelta(p) {
    if (firstDelta) {
      firstDelta = false;
      endThinking();
      stampTab($("tabS"), "ghost", null, "writing");
      $("status").textContent = "Writing, with citations";
    }
    answerRaw += p.text;
    queueRender();
  }

  // Keyword search never answered (the request failed before it ran): its stamp stops waiting.
  function settleKeywordTab() { if (!fts) stampTab($("tabK"), "ghost", "—", ""); }

  function onDone(p) {
    runEnded = true;
    endThinking();
    var cites = p.citations || [], seen = {};
    cites.forEach(function (c) {
      var st = { verified: !!c.verified, target: c.resolvedId || c.id };
      citeState[c.id] = st;
      if (c.resolvedId) citeState[c.resolvedId] = st;
    });
    renderAnswer(false);
    cites.forEach(function (c) { stampFromText(c.id); });
    Object.keys(sealed).forEach(function (f) {
      var st = sealed[f];
      st.state = st.ids.some(function (id) { return citeState[id] && citeState[id].verified; }) ? "ok" : "bad";
      paintSeal(Number(f), false);
    });

    var uniq = cites.filter(function (c) { if (seen[c.id]) return false; seen[c.id] = 1; return true; });
    var total = uniq.length, ok = uniq.filter(function (c) { return c.verified; }).length;
    var low = total > 0 && ok / total < 0.5;
    var kind = !total ? "neutral" : ok === total ? "ok" : low ? "bad" : "part";
    var land = true;
    stampTab($("tabS"), kind, total ? ok + "/" + total : "0", total ? "on disk" : "citations", land);
    if (total) {
      $("stampN").textContent = ok + "/" + total;
      $("stamp").className = "stamp" + (kind === "ok" ? "" : " " + kind);
      $("stamp").hidden = false;
    }
    if (low) {
      $("banner").textContent = "Only " + ok + " of " + plural(total, "citation", "citations") + " match a record on disk. Treat the red ones as unverified.";
      $("banner").hidden = false;
    } else if (!total && answerRaw.trim()) {
      $("banner").textContent = "This answer cites no records, so nothing could be checked on disk.";
      $("banner").hidden = false;
    }

    // How much of Savant's verified evidence keyword search reached: the honest comparison.
    var citedOk = [];
    uniq.forEach(function (c) { var id = c.resolvedId || c.id; if (c.verified && citedOk.indexOf(id) < 0) citedOk.push(id); });
    var ftsIds = fts ? fts.hits.map(function (h) { return h.id; }) : [];
    var found = citedOk.filter(function (id) { return ftsIds.indexOf(id) >= 0; }).length, of = citedOk.length;
    if (of && fts) {
      stampTab($("tabK"), found === of ? "ok" : found / of >= 0.5 ? "part" : "bad", found + "/" + of, "found · " + fts.searchMs + " ms", land);
      kwPanel({ found: found, of: of });
    }

    legend(true);
    var warm = p.inputTokens > 0 && p.cachedTokens / p.inputTokens > 0.5;
    $("facts").innerHTML =
      "<span><b>" + p.inputTokens.toLocaleString() + "</b> tokens in one request</span>" +
      "<span><b>" + (p.totalMs / 1000).toFixed(1) + " s</b>, first text at " + (p.firstTextMs / 1000).toFixed(1) + " s</span>" +
      "<span>" + (warm ? "Warm cache, " + Math.round((p.cachedTokens / p.inputTokens) * 100) + "% reused" : "Cold cache") + "</span>" +
      "<span><b>$" + p.costUsd.toFixed(4) + "</b></span>";
    $("status").textContent = "";
    $("timer").textContent = "";
    setState("answer");
  }

  function onError(message) {
    runEnded = true;
    endThinking();
    if (answerRaw.trim()) renderAnswer(false); else $("md").classList.remove("streaming");
    settleKeywordTab();
    removeBlock(".error");
    var er = document.createElement("div");
    er.className = "error";
    er.setAttribute("role", "alert");
    er.innerHTML = "<h3>Savant could not answer</h3><p class=\"why\">" + esc(message) + "</p><p>Nothing more will arrive for this question.</p><button type=\"button\" data-retry>Try again</button>";
    $("panelS").insertBefore(er, $("md"));
    if (!answerRaw.trim()) $("sources").hidden = true;
    stampTab($("tabS"), "bad", "—", "no answer");
    $("status").textContent = "";
    $("timer").textContent = "";
    setState("answer");
  }

  function onStopped() {
    runEnded = true;
    endThinking();
    renderAnswer(false);
    settleKeywordTab();
    stampTab($("tabS"), "ghost", "—", "stopped");
    $("status").textContent = "Stopped.";
    $("timer").textContent = "";
    setState("answer");
  }

  function goHome() {
    if (controller) { var c = controller; controller = null; c.abort(); }
    closeSide();
    clearRun();
    runSessions = [];
    chipLens = null;
    q.value = "";
    attachDiff(false);
    setState("ask");
    q.focus();
  }

  // ---------- side panel: a source record, the diff, or what is in context ----------
  function sideOpen() { return side.classList.contains("on"); }
  function showSide() {
    side.classList.add("on");
    side.removeAttribute("aria-hidden");
    side.inert = false;
    $("scrim").classList.add("on");
    var first = side.querySelector("[data-close]");
    if (first) first.focus();
  }
  function closeSide() {
    if (!sideOpen()) return;
    side.classList.remove("on");
    side.setAttribute("aria-hidden", "true");
    side.inert = true;
    $("scrim").classList.remove("on");
    if (side.dataset.kind === "diff" && diffOn && !diffText.trim()) attachDiff(false);
    if (lastFocus && document.contains(lastFocus) && !lastFocus.closest("[inert]")) lastFocus.focus();
  }
  function head(title, actions) {
    return '<div class="side-h"><h2 id="sideTitle">' + title + '</h2><div class="side-act">' + (actions || "") + '<button class="linkish" type="button" data-close>Close</button></div></div>';
  }

  function openSide(kind, id, edit) {
    if (!sideOpen()) lastFocus = document.activeElement;
    side.dataset.kind = kind;
    if (kind === "record") renderRecord(id);
    else if (kind === "diff") renderDiffSide(!!edit);
    else if (kind === "key") renderKeySide();
    else renderContext();
    showSide();
    if (kind === "diff" && edit) $("diffBox").focus();
    if (kind === "key" && $("byokInput")) $("byokInput").focus();
  }

  function renderKeySide() {
    var cur = Engine ? Engine.getApiKey() : "";
    var replayId = pendingBody && canReplayLens(pendingBody) ? pendingBody.lens : (!catalog || !catalog.isLocalBrowser ? "review" : "");
    side.innerHTML = head("Your SubQ API key") +
      '<p class="lead">Your key stays in this browser. Mentat sends it only to api.subq.ai, over HTTPS, and SubQ does not store your questions.</p>' +
      '<div class="byok-box">' +
      '<label for="byokInput">SubQ API key</label>' +
      '<input class="byok-input" id="byokInput" type="password" autocomplete="off" placeholder="sk-... / subq_..." value="' + esc(cur) + '" />' +
      '<div class="byok-actions">' +
      '<button class="btn-primary" type="button" id="saveKeyBtn">' + (pendingBody ? "Save key & run" : "Save key") + "</button>" +
      (replayId ? '<button class="btn-soft" type="button" id="watchReplayBtn" data-replay="' + esc(replayId) + '">Watch a recorded run</button>' : "") +
      (cur ? '<button class="btn-soft" type="button" id="clearKeyBtn">Remove key</button>' : "") +
      "</div></div>";
  }

  function renderRecord(id) {
    function paintRecordData(data) {
      if (side.dataset.kind !== "record") return;
      if (!data || !data.ok) { side.innerHTML = head(esc(id)) + '<p class="lead">No record with this id exists on disk.</p>'; side.querySelector("[data-close]").focus(); return; }
      var t = data.target, isCode = /^File: /.test(t.text);
      var src = isCode ? "Code · <b>" + esc((/^File: (.+?:\d+-\d+)/.exec(t.text) || [])[1] || t.repo) + "</b>"
        : "Agent session · <b>" + esc(t.repo) + "</b> · " + esc(t.title) + " · " + esc(fmtDate(t.ts));
      side.innerHTML = head(esc(t.id)) +
        '<p class="src">' + src + '</p><span class="found">Found on disk' + (data.snappedFrom ? " · cited as " + esc(data.snappedFrom) : "") + "</span>" +
        data.neighbors.map(function (r) {
          var on = r.id === t.id;
          return '<div class="rec' + (on ? " target" : "") + '"><div class="rec-meta">' + esc(r.id) + (isCode ? "" : " · " + esc(fmtDate(r.ts))) + (on ? " · cited" : "") + "</div>" + recordText(r) + "</div>";
        }).join("");
      side.querySelector("[data-close]").focus();
    }

    if ((usingBrowserEngine || BOOT.mode === "static") && Engine) {
      if (browserFullCatalog) { paintRecordData(Engine.lookupRecord(browserFullCatalog, id, 2)); return; }
      side.innerHTML = head(esc(id)) + '<p class="lead">Unpacking workspace to inspect record…</p>';
      Engine.loadStaticDemoCatalog(staticManifest).then(function (fc) {
        browserFullCatalog = fc;
        paintRecordData(Engine.lookupRecord(fc, id, 2));
      }).catch(function (e) {
        side.innerHTML = head(esc(id)) + '<p class="lead">Could not open record: ' + esc(e.message) + "</p>";
      });
      return;
    }

    side.innerHTML = head(esc(id)) + '<p class="lead">Opening the record…</p>';
    fetch("/record/" + encodeURIComponent(id)).then(function (r) { return r.json(); }).then(paintRecordData).catch(function (e) {
      side.innerHTML = head(esc(id)) + '<p class="lead">Could not open the record: ' + esc(e.message) + "</p>";
    });
  }
  function recordText(r) {
    var m = /^File: (.+?):(\d+)-(\d+)\n([\s\S]*)$/.exec(r.text);
    if (!m) return esc(r.text);
    var startLine = Number(m[2]);
    return '<pre class="lines">' + m[4].split("\n").map(function (l, i) { return "<span><i>" + (startLine + i) + "</i>" + (esc(l) || " ") + "</span>"; }).join("") + "</pre>";
  }

  function diffHtml(text) {
    return text.split("\n").map(function (line) {
      var cls = "";
      if (line.indexOf("diff --git") === 0) { cls = "file"; var m = / b\/(.+)$/.exec(line); if (m) line = m[1]; }
      else if (line.indexOf("@@") === 0) cls = "hunk";
      else if (line.indexOf("+++") === 0 || line.indexOf("---") === 0 || line.indexOf("index ") === 0) cls = "meta";
      else if (line[0] === "+") cls = "add";
      else if (line[0] === "-") cls = "del";
      return '<span class="' + cls + '">' + (esc(line) || " ") + "</span>";
    }).join("");
  }
  function renderDiffSide(edit) {
    side.innerHTML = head("Diff to review", '<button class="linkish" type="button" id="diffEdit">' + (edit ? "Done editing" : "Edit") + "</button>") +
      '<p class="src" id="diffSum">' + esc(diffSummary()) + "</p>" +
      (edit
        ? '<textarea class="diff-box" id="diffBox" spellcheck="false" aria-label="Git diff to review" placeholder="Paste a git diff to check against the code and every agent session…">' + esc(diffText) + "</textarea>"
        : '<pre class="diffv">' + diffHtml(diffText) + "</pre>");
    side.dataset.edit = edit ? "1" : "";
  }

  function renderContext() {
    var max = budgetMax, ticks = [];
    for (var i = 0; i <= 4; i++) ticks.push("<span>" + (i === 0 ? "0" : fmtTok((max * i) / 4)) + "</span>");
    var localActions = Engine
      ? '<div class="ctx-actions">' +
        '<button class="btn-soft" type="button" id="ctxDropFilesBtn">Add files</button>' +
        '<button class="btn-soft" type="button" id="ctxDropDirBtn">Add folder</button>' +
        (catalog && catalog.isLocalBrowser ? '<button class="btn-soft" type="button" id="ctxUseDemoBtn">Switch to bundled demo</button>' : "") +
        (catalog && catalog.isLocalBrowser ? '<button class="btn-soft" type="button" id="ctxClearIdbBtn">Clear added files</button>' : "") +
        "</div>"
      : "";
    side.innerHTML = head("In context") +
      '<p class="src">' + esc(catalog ? safeSource(catalog) : "Loading the workspace…") + "</p>" +
      localActions +
      '<div class="cap"><b id="capUsed"></b><small id="capSmall"></small>' +
      '<label class="sr" for="budget">Token cap</label><input id="budget" type="range" min="100000" max="' + max + '" step="50000" value="' + budget + '" />' +
      '<div class="ticks" aria-hidden="true">' + ticks.join("") + '</div><div class="cap-meta" id="capMeta"></div></div>' +
      '<input class="filter" id="sessFilter" aria-label="Filter the workspace" placeholder="Filter by repo or title…" />' +
      '<p class="sess-sum" id="sessSum"></p><div id="sessList"></div>';
    updateContext();
  }
  function updateContext() {
    if (!catalog || !$("capUsed")) return;
    var picked = selectedSessions(), f = windowFacts(picked), inSet = {};
    picked.forEach(function (s) { inSet[s.fid] = 1; });
    var ts = picked.filter(function (s) { return s.startTs > 1; }).map(function (s) { return s.startTs; });
    var minTs = ts.length ? Math.min.apply(null, ts) : 0;
    var maxTs = picked.length ? Math.max.apply(null, picked.map(function (s) { return s.endTs; })) : 0;
    $("capUsed").textContent = fmtTok(f.used);
    $("capSmall").textContent = "tokens packed, cap " + fmtTok(budget) + " of a 4M window";
    $("capMeta").innerHTML =
      (f.code ? "<span><b>" + f.code + "</b> codebase</span>" : "") + (f.docs ? "<span><b>" + f.docs + "</b> doc sets</span>" : "") +
      "<span><b>" + f.sessions + "</b> agent sessions</span><span><b>" + f.repos + "</b> repos</span><span><b>" + f.records.toLocaleString() + "</b> records</span>" +
      "<span>" + esc(fmtDate(minTs)) + " → " + esc(fmtDate(maxTs)) + "</span>" +
      "<span>About <b>$" + ((f.used / 1e6) * 0.1).toFixed(3) + "</b> cold, $" + ((f.used / 1e6) * 0.01).toFixed(4) + " warm</span>";
    $("sessSum").textContent = picked.length + " of " + catalog.sessions.length + " entries fit under the cap";
    var fq = $("sessFilter").value.trim().toLowerCase();
    $("sessList").innerHTML = catalog.sessions.filter(function (s) {
      return !fq || (s.repo + " " + s.title + " " + s.kind + " s" + s.fid).toLowerCase().indexOf(fq) >= 0;
    }).map(function (s) {
      var checked = !enabledSet || enabledSet.has(s.fid);
      var kind = s.kind === "code" ? "Code" : s.kind === "doc" ? "Docs" : "Session";
      return '<label class="sess' + (inSet[s.fid] ? "" : " out") + '"><input type="checkbox" data-fid="' + s.fid + '"' + (checked ? " checked" : "") + ' /><span class="thumb" data-c="' + colourOf(s) + '" aria-hidden="true"></span>' +
        "<span><b>S" + s.fid + " · " + esc(s.repo) + "</b><small>" + esc(s.title) + " · " + kind + " · " + s.tokens.toLocaleString() + " tokens" + (inSet[s.fid] ? "" : checked ? " · over the cap" : " · left out") + "</small></span></label>";
    }).join("");
    contextLine();
  }

  // Keep Tab inside the open side panel, as a modal dialog should.
  function trapTab(e) {
    var items = Array.prototype.filter.call(side.querySelectorAll("button, [href], input, textarea"), function (el) { return !el.disabled && el.offsetParent !== null; });
    if (!items.length) { e.preventDefault(); return; }
    var first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    else if (!side.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
  }

  // ---------- wiring ----------
  renderChips();
  stampTab($("tabS"), "ghost", null, "");
  stampTab($("tabK"), "ghost", null, "");

  chips.addEventListener("click", function (e) { var b = e.target.closest(".chip"); if (b) pickExample(b.dataset.lens); });
  q.addEventListener("input", function () { if (chipLens && q.value.trim() !== chipLens.q) chipLens = null; canSend(); grow(); });
  q.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!$("send").disabled) submit(); }
  });
  composer.addEventListener("submit", function (e) { e.preventDefault(); submit(); });
  $("attachBtn").addEventListener("click", function () { chipLens = null; attachDiff(true); if (diffText.trim()) q.focus(); });
  $("attachX").addEventListener("click", function () { attachDiff(false); q.focus(); });
  $("attachView").addEventListener("click", function () { openSide("diff"); });
  $("stop").addEventListener("click", function () { if (controller) controller.abort(); });
  $("slot").addEventListener("focusin", function () { $("slot").classList.add("open"); grow(); });
  document.addEventListener("pointerdown", function (e) {
    if ($("slot").classList.contains("open") && !$("slot").contains(e.target)) { $("slot").classList.remove("open"); grow(); }
  });
  $("homeLink").addEventListener("click", function (e) { e.preventDefault(); goHome(); });
  $("ctxBtn").addEventListener("click", function () { openSide("context"); });
  $("ctxLine").addEventListener("click", function () { openSide("context"); });
  if ($("keyBtn")) $("keyBtn").addEventListener("click", function () { openSide("key"); });
  $("scrim").addEventListener("click", closeSide);

  if ($("pickFilesBtn")) $("pickFilesBtn").addEventListener("click", function () { $("fileInput").click(); });
  if ($("pickFolderBtn")) $("pickFolderBtn").addEventListener("click", function () { $("dirInput").click(); });

  function ingestBrowserFiles(rawList) {
    if (!Engine || !rawList || !rawList.length) return;
    $("ctxLine").textContent = "Preparing your files in this browser…";
    Promise.all(rawList.map(function (entry) {
      return Engine.decodeFileRecord(entry.file || entry, entry.rel);
    })).then(function (decoded) {
      var valid = decoded.filter(Boolean);
      if (!valid.length) {
        contextLine();
        return;
      }
      return Engine.idbPutFiles(valid).then(function () {
        Engine.setWorkspaceMode("local");
        return loadFromIndexedDb();
      });
    }).catch(function () { contextLine(); });
  }

  if ($("fileInput")) $("fileInput").addEventListener("change", function (e) {
    var fl = Array.from(e.target.files || []);
    e.target.value = "";
    ingestBrowserFiles(fl);
  });
  if ($("dirInput")) $("dirInput").addEventListener("change", function (e) {
    var fl = Array.from(e.target.files || []);
    e.target.value = "";
    ingestBrowserFiles(fl);
  });

  var dragDepth = 0;
  document.addEventListener("dragenter", function (e) {
    if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") >= 0) {
      dragDepth++;
      app.classList.add("dragging");
    }
  });
  document.addEventListener("dragover", function (e) {
    if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") >= 0) e.preventDefault();
  });
  document.addEventListener("dragleave", function () {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) app.classList.remove("dragging");
  });
  document.addEventListener("drop", function (e) {
    dragDepth = 0;
    app.classList.remove("dragging");
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    e.preventDefault();
    if (!Engine) return;
    Engine.collectDataTransferFiles(e.dataTransfer).then(ingestBrowserFiles);
  });

  $("tabS").addEventListener("click", function () { tab("s"); });
  $("tabK").addEventListener("click", function () { tab("k"); });
  document.querySelector(".tabs").addEventListener("keydown", function (e) {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].indexOf(e.key) < 0) return;
    e.preventDefault();
    tab(e.key === "Home" ? "s" : e.key === "End" ? "k" : $("tabS").getAttribute("aria-selected") === "true" ? "k" : "s", true);
  });

  document.addEventListener("click", function (e) {
    var c = e.target.closest(".cite, .seal, .mnote button, .hit-h [data-id]");
    if (c && c.dataset.id) { openSide("record", c.dataset.id); return; }
    if (e.target.closest("[data-close]")) { pendingBody = null; closeSide(); return; }
    if (e.target.closest("[data-retry]") && lastBody) { start(lastBody); return; }
    if (e.target.closest("#saveKeyBtn") && Engine) {
      Engine.setApiKey($("byokInput") ? $("byokInput").value : "");
      updateKeyBtn();
      var toRun = pendingBody;
      pendingBody = null;
      closeSide();
      if (toRun && Engine.getApiKey()) start(toRun);
      return;
    }
    if (e.target.closest("#watchReplayBtn")) {
      var rid = e.target.closest("#watchReplayBtn").dataset.replay || "review";
      pendingBody = null;
      closeSide();
      playRecordedRun(rid, { lens: rid, budgetTokens: budget, diff: rid === "review" ? BOOT.sampleDiff : undefined, question: "" });
      return;
    }
    if (e.target.closest("#clearKeyBtn") && Engine) {
      Engine.setApiKey("");
      updateKeyBtn();
      renderKeySide();
      return;
    }
    if (e.target.closest("#ctxDropFilesBtn")) { $("fileInput").click(); return; }
    if (e.target.closest("#ctxDropDirBtn")) { $("dirInput").click(); return; }
    if (e.target.closest("#ctxClearIdbBtn") && Engine) {
      Engine.idbClear().then(function () {
        Engine.setWorkspaceMode("demo");
        browserFullCatalog = null;
        return initWorkspace();
      });
      return;
    }
    if (e.target.closest("#ctxUseDemoBtn") && Engine) {
      Engine.setWorkspaceMode("demo");
      browserFullCatalog = null;
      initWorkspace();
      return;
    }
    if (e.target.closest("#diffEdit")) {
      var editing = side.dataset.edit === "1";
      if (editing) { diffText = $("diffBox").value; $("attachText").textContent = diffSummary(); }
      renderDiffSide(!editing);
      if (!editing) $("diffBox").focus(); else $("diffEdit").focus();
    }
  });
  side.addEventListener("input", function (e) {
    if (e.target.id === "diffBox") { diffText = e.target.value; $("diffSum").textContent = diffSummary(); $("attachText").textContent = diffSummary(); canSend(); }
    else if (e.target.id === "budget") { budget = Number(e.target.value); updateContext(); }
    else if (e.target.id === "sessFilter") updateContext();
  });
  side.addEventListener("change", function (e) {
    var cb = e.target.closest("input[type='checkbox']");
    if (!cb || !catalog) return;
    if (!enabledSet) enabledSet = new Set(catalog.sessions.map(function (s) { return s.fid; }));
    if (cb.checked) enabledSet.add(Number(cb.dataset.fid)); else enabledSet.delete(Number(cb.dataset.fid));
    updateContext();
  });
  document.addEventListener("keydown", function (e) {
    if (sideOpen()) {
      if (e.key === "Escape") { e.preventDefault(); closeSide(); }
      else if (e.key === "Tab") trapTab(e);
    } else if (e.key === "Escape" && $("slot").classList.contains("open")) { $("slot").classList.remove("open"); q.blur(); grow(); }
  });

  var lastShelfW = 0, lastMdW = 0;
  new ResizeObserver(function () {
    var w = $("shelf").clientWidth, mw = $("md").clientWidth;
    if (Math.abs(w - lastShelfW) > 2) { lastShelfW = w; layoutShelf(); }
    if (Math.abs(mw - lastMdW) > 2) { lastMdW = mw; marginalia(false); }
  }).observe($("scroll"));

  function applyCatalog(c, isBrowser) {
    usingBrowserEngine = !!isBrowser;
    catalog = c;
    enabledSet = null;
    byFid = {};
    c.sessions.forEach(function (s) { byFid[s.fid] = s; });
    budgetMax = Math.max(400000, Math.min(3850000, Math.ceil((c.maxTokens || 3600000) / 50000) * 50000), c.defaultBudget || 3600000);
    budget = Math.min(budgetMax, c.defaultBudget || 3600000);
    updateKeyBtn();
    contextLine();
    if (sideOpen() && side.dataset.kind === "context") renderContext();
  }

  function loadFromIndexedDb() {
    if (!Engine) return Promise.resolve(false);
    return Engine.idbListFiles().then(function (files) {
      if (!files.length) return false;
      var built = Engine.compileBrowserCatalog(files, {
        isDemo: false,
        sourceLabel: "Browser storage (" + files.length + " added files · kept locally)",
      });
      built.defaultBudget = Math.max(400000, Math.min(3600000, built.maxTokens || 3600000));
      browserFullCatalog = built;
      applyCatalog(built, true);
      return true;
    });
  }

  function initWorkspace() {
    var modePref = Engine ? Engine.getWorkspaceMode() : "auto";
    return (Engine ? Engine.idbListFiles() : Promise.resolve([])).then(function (idbFiles) {
      if (idbFiles.length && (modePref === "local" || BOOT.mode === "static")) {
        return loadFromIndexedDb();
      }
      if (BOOT.mode === "static") {
        return fetch("./demo/manifest.json").then(function (r) { return r.json(); }).then(function (man) {
          staticManifest = man;
          if (!diffText && man.sampleDiff) diffText = man.sampleDiff;
          applyCatalog({
            ok: true,
            isDemo: true,
            defaultBudget: man.defaultBudget || BOOT.defaultBudget || 3600000,
            maxTokens: man.maxTokens,
            sessions: man.sessions || [],
          }, true);
        });
      }
      return fetch("/sessions").then(function (r) { return r.json(); }).then(function (c) {
        browserFullCatalog = null;
        applyCatalog(c, false);
      });
    }).catch(function () { $("ctxLine").textContent = "Drop .jsonl files above or reload to try again."; });
  }

  initWorkspace();
})();
