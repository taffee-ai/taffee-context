/* Context code graph: draws an exported graph.json (Context's static export) on a canvas, in the site's style.
   No libraries. Data: data/context/index.json and data/context/<repo>/{graph,meta,layout,questions}.json.
   Left: repositories, a folder tree of where the nodes come from, and saved MCP answers. Right: graph and details. */
(() => {
  'use strict';
  const DATA = 'data/context/';
  const PALETTE = ['#a78bfa', '#f6a37c', '#7cc4b4', '#8b9bd8', '#f472b6', '#e7c06a', '#6fb7e8', '#9ad07f',
                   '#d9a0f0', '#f0907a', '#5fc9c0', '#c4b5fd'];
  const $ = (s) => document.querySelector(s);
  const canvas = $('#cg-canvas'), ctx = canvas.getContext('2d');
  const tip = $('#cg-tip'), panel = $('#cg-panel'), loading = $('#cg-loading'), focusChip = $('#cg-focus');
  const fmt = (n) => Number(n).toLocaleString('en-US');

  const S = {
    index: [], repo: null, meta: null, qs: null, nodes: [], byId: new Map(), edges: [], out: new Map(), inn: new Map(),
    comms: new Map(), god: [], view: { x: 0, y: 0, k: 1 }, hover: null, sel: null,
    focus: null,            // null | {kind:'comm', id} | {kind:'folder', path} | {kind:'answer', ids:Set, i}
    tree: null, open: new Set(),
    seqs: null, seq: null, seqStep: -1, seqTimer: null, mode: 'graph',   // call sequences
    seqZoom: 1, argsAll: false, argsOne: new Map(), seqFrom: null,       // seqFrom: what to go back to                      // zoom; arguments for all calls, or per call
    hideTests: true, hideNotes: true, W: 0, H: 0, dpr: 1, dirty: false, labelIds: new Set(),
  };

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null) continue;
      if (k === 'class') e.className = v;
      else if (k === 'style') e.style.cssText = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const c of kids.flat(3)) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
    return e;
  }
  const fill = (box, ...kids) => box.replaceChildren(...kids.flat(3).filter((k) => k != null && k !== false));

  const isTest = (f) => /(^|\/)(tests?|__tests__|spec|testing)\//.test(f) || /(^|\/)test_[^/]*$|_test\.[a-z]+$|\.(test|spec)\.[a-z]+$/.test(f);
  const colour = (c) => (c == null || c < 0 ? '#8f7fae' : PALETTE[c % PALETTE.length]);
  const forced = (n) => (S.focus?.kind === 'answer' || S.focus?.kind === 'seq') && S.focus.ids.has(n.id);
  const shown = (n) => forced(n) || (!(S.hideTests && n.test) && !(S.hideNotes && n.note));  // for lists
  const visible = (n) => (S.compact ? S.focus.ids.has(n.id) : shown(n));                    // for drawing
  const inFolder = (n, path) => (path === '' ? !n.file.includes('/') : n.file.startsWith(path + '/'));
  function inFocus(n) {
    const f = S.focus;
    if (!f) return true;
    if (f.kind === 'comm') return n.community === f.id;
    if (f.kind === 'folder') return !!n.file && inFolder(n, f.path);
    return f.ids.has(n.id);  // answer or sequence
  }

  /* ---------- loading ---------- */
  async function getJSON(path, optional) {
    const r = await fetch(DATA + path, { cache: 'no-store' });
    if (!r.ok) { if (optional) return null; throw new Error(`${path}: HTTP ${r.status}`); }
    return r.json();
  }

  async function init() {
    try { S.index = (await getJSON('index.json')).repos; }
    catch (e) { loading.textContent = 'No graph data found.'; return; }
    renderRepos(); renderMine();
    const want = decodeURIComponent(location.hash.slice(1));
    const first = S.index.find((m) => m.repo === want) || S.index[0];
    if (first) await loadRepo(first.repo, new URLSearchParams(location.search));
    if (!new URLSearchParams(location.search).toString()) offerTour();
  }

  /* The repository picker: one line showing the current one; it opens a searchable table. Built for many repositories:
     at most REPO_ROWS rows are drawn, and the search narrows them. */
  const REPO_ROWS = 100;
  S.repoActive = 0;
  function renderRepos() {
    const cur = S.index.find((m) => m.repo === S.repo);
    fill($('#cg-repo-btn'),
      el('span', { class: 'cg-repo-btn-name' }, cur ? cur.repo : 'Choose a repository'),
      cur ? el('span', { class: 'cg-repo-btn-sub' }, `${cur.commitShort} · ${fmt(cur.nodes)} nodes · ${fmt(cur.communities)} communities`) : null,
      el('span', { class: 'cg-repo-caret', 'aria-hidden': 'true' }, '▾'));
    if (!$('#cg-repo-pop').hidden) renderRepoRows();
  }
  function repoMatches() {
    const q = $('#cg-repo-q').value.trim().toLowerCase();
    return q ? S.index.filter((m) => m.repo.toLowerCase().includes(q) || m.commitShort.startsWith(q)) : S.index;
  }
  function renderRepoRows() {
    const all = repoMatches(), rows = all.slice(0, REPO_ROWS);
    S.repoActive = Math.max(0, Math.min(S.repoActive, rows.length - 1));
    fill($('#cg-repo-rows'), rows.length ? rows.map((m, i) => el('tr', {
      class: `${m.repo === S.repo ? 'is-current' : ''}${i === S.repoActive ? ' is-active' : ''}`, role: 'button', tabindex: '-1',
      'aria-current': m.repo === S.repo ? 'true' : null, onclick: () => chooseRepo(m.repo),
    }, el('td', { class: 'cg-repo-n' }, m.repo), el('td', {}, el('code', {}, m.commitShort)),
       el('td', { class: 'is-num' }, fmt(m.nodes)), el('td', { class: 'is-num' }, fmt(m.communities))))
      : el('tr', {}, el('td', { colspan: '4', class: 'cg-repo-none' }, 'No repository matches.')));
    $('#cg-repo-more').textContent = all.length > rows.length ? `Showing ${rows.length} of ${fmt(all.length)}: type to narrow the list.`
      : `${fmt(S.index.length)} repositor${S.index.length === 1 ? 'y' : 'ies'}`;
  }
  function openRepoPop(open) {
    const pop = $('#cg-repo-pop'), btn = $('#cg-repo-btn');
    pop.hidden = !open; btn.setAttribute('aria-expanded', String(open));
    if (open) { $('#cg-repo-q').value = ''; S.repoActive = Math.max(0, S.index.findIndex((m) => m.repo === S.repo)); renderRepoRows(); $('#cg-repo-q').focus(); }
  }
  function chooseRepo(repo) { openRepoPop(false); $('#cg-repo-btn').focus(); loadRepo(repo); }
  $('#cg-repo-btn').addEventListener('click', () => openRepoPop($('#cg-repo-pop').hidden));
  $('#cg-repo-q').addEventListener('input', () => { S.repoActive = 0; renderRepoRows(); });
  $('#cg-repo-q').addEventListener('keydown', (ev) => {
    const n = Math.min(repoMatches().length, REPO_ROWS);
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault(); S.repoActive = (S.repoActive + (ev.key === 'ArrowDown' ? 1 : n - 1)) % Math.max(1, n); renderRepoRows();
      $('#cg-repo-rows .is-active')?.scrollIntoView({ block: 'nearest' });
    } else if (ev.key === 'Enter') { ev.preventDefault(); const m = repoMatches()[S.repoActive]; if (m) chooseRepo(m.repo); }
    else if (ev.key === 'Escape') { ev.stopPropagation(); openRepoPop(false); $('#cg-repo-btn').focus(); }
  });
  document.addEventListener('mousedown', (ev) => {
    if (!$('#cg-repo-pop').hidden && !ev.target.closest('#cg-repo-pop, #cg-repo-btn')) openRepoPop(false);
  });

  // params: the address's options, applied on the first load only
  async function loadRepo(repo, params) {
    if (repo === S.repo) return;
    loading.hidden = false; loading.textContent = 'Loading graph…';
    S.repo = repo; renderRepos(); renderMine();
    history.replaceState(null, '', location.pathname + (params ? location.search : '') + '#' + encodeURIComponent(repo));
    let g, meta, pos, qs, seqs;
    try {
      [g, meta, pos, qs, seqs] = await Promise.all([getJSON(`${repo}/graph.json`), getJSON(`${repo}/meta.json`),
        getJSON(`${repo}/layout.json`), getJSON(`${repo}/questions.json`, true), getJSON(`${repo}/sequences.json`, true)]);
    } catch (e) { loading.textContent = `Could not load ${repo}.`; return; }
    if (S.repo !== repo) return;
    closeSequence(true);
    S.meta = meta; S.qs = qs; S.seqs = seqs; S.byId = new Map(); S.out = new Map(); S.inn = new Map(); S.comms = new Map();
    S.nodes = g.nodes.map((n) => {
      const p = pos[n.id] || [0, 0];
      const node = { ...n, file: n.file || '', x: p[0], y: p[1], r: 2.2 + Math.sqrt(n.degree) * 0.9, test: isTest(n.file || ''),
                     note: n.kind === 'rationale', c: colour(n.community) };
      S.byId.set(n.id, node);
      return node;
    });
    S.edges = g.edges.filter((e) => S.byId.has(e.source) && S.byId.has(e.target))
      .map((e) => ({ a: S.byId.get(e.source), b: S.byId.get(e.target), rel: e.relation }));
    for (const e of S.edges) {
      (S.out.get(e.a.id) || S.out.set(e.a.id, []).get(e.a.id)).push(e);
      (S.inn.get(e.b.id) || S.inn.set(e.b.id, []).get(e.b.id)).push(e);
    }
    for (const c of g.communities) S.comms.set(c.id, c);
    S.god = g.godNodes.map((x) => S.byId.get(x.id)).filter(Boolean);
    S.labelIds = new Set(S.god.slice(0, 14).map((n) => n.id));
    S.sel = null; S.hover = null; S.focus = null; S.compact = false; S.compactKey = null;
    buildTree();
    loading.hidden = true;
    renderMeta(); renderTree(); renderQuestions(); fit(); renderPanel(); renderFocus(); draw();
    // shareable: ?select=<symbol>, ?q=<question number, from 1>, ?folder=<path>, ?ask=<your own question>
    if (!params) return;
    const own = params.get('ask');
    if (own) return askOwn(own, { push: false });
    const want = params.get('select'), qn = Number(params.get('q')), folder = params.get('folder');
    const seqOf = params.get('seq'), qseq = Number(params.get('qseq'));  // ?seq=<symbol>, ?qseq=<question number>
    if (seqOf && S.seqs) {
      const bare = (t) => t.replace(/^\./, '').replace(/\(\)$/, '');
      const n = S.byId.get(seqOf) || S.nodes.find((x) => S.seqs.sequences[x.id] && bare(x.label) === bare(seqOf));
      if (n && S.seqs.sequences[n.id]) return openSequence(fromExport(n.id));
    }
    if (qseq >= 1 && S.qs?.questions[qseq - 1]?.sequence) return openSequence(fromMcp(S.qs.questions[qseq - 1].sequence, S.qs.questions[qseq - 1].q));
    const hit = want && (S.nodes.find((n) => n.label === want) || S.nodes.find((n) => n.label.toLowerCase() === want.toLowerCase()));
    if (hit) pick(hit);
    else if (qn >= 1 && S.qs?.questions[qn - 1]) ask(qn - 1);
    else if (folder != null) {
      for (let p = folder; p.includes('/'); p = p.slice(0, p.lastIndexOf('/'))) S.open.add(p.slice(0, p.lastIndexOf('/')));
      focusFolder(folder);
    }
  }

  /* ---------- structure: a folder tree of where the nodes come from ---------- */
  function buildTree() {
    const root = { name: '', path: '', code: 0, test: 0, kids: new Map() };
    for (const n of S.nodes) {
      if (!n.file || n.note) continue;
      const parts = n.file.split('/'); parts.pop();
      let t = root;
      t[n.test ? 'test' : 'code']++;
      if (!parts.length) {  // files at the top of the repository
        t = t.kids.get('') || t.kids.set('', { name: '(top level)', path: '', code: 0, test: 0, kids: new Map() }).get('');
        t[n.test ? 'test' : 'code']++;
        continue;
      }
      let path = '';
      for (const p of parts) {
        path = path ? `${path}/${p}` : p;
        t = t.kids.get(p) || t.kids.set(p, { name: p, path, code: 0, test: 0, kids: new Map() }).get(p);
        t[n.test ? 'test' : 'code']++;
      }
    }
    // fold chains of single folders into one row: runner/src/work
    const fold = (t) => {
      for (const k of t.kids.values()) fold(k);
      if (t.path && t.kids.size === 1) {
        const [only] = t.kids.values();
        if (only.code + only.test === t.code + t.test && only.path) { t.name = `${t.name}/${only.name}`; t.path = only.path; t.kids = only.kids; }
      }
    };
    fold(root);
    S.tree = root;
    S.open = new Set();
    // open the top-level folder with the most code so the tree shows some depth at first sight
    const top = [...root.kids.values()].sort((a, b) => b.code - a.code)[0];
    if (top && top.kids.size) S.open.add(top.path);
  }

  function renderTree() {
    const box = $('#cg-tree');
    if (!S.tree) return box.replaceChildren();
    const max = Math.max(1, ...[...S.tree.kids.values()].map((k) => k.code + k.test));
    const rows = [];
    const walk = (t, depth) => {
      const kids = [...t.kids.values()].sort((a, b) => (b.code + b.test) - (a.code + a.test));
      for (const k of kids) {
        const total = k.code + k.test, open = S.open.has(k.path), hasKids = k.kids.size > 0;
        const selected = S.focus?.kind === 'folder' && S.focus.path === k.path;
        const allTest = k.code === 0;
        rows.push(el('div', {
          class: 'cg-trow', role: 'treeitem', 'aria-selected': String(selected), 'aria-expanded': hasKids ? String(open) : null,
          style: `padding-left:${0.3 + depth * 0.85}rem`, title: `${k.path || '(top level)'}: ${fmt(k.code)} code, ${fmt(k.test)} test nodes`,
          onclick: () => focusFolder(k.path),
        },
          hasKids ? el('span', { class: 'cg-caret', role: 'button', 'aria-label': open ? 'Collapse' : 'Expand',
            onclick: (ev) => { ev.stopPropagation(); open ? S.open.delete(k.path) : S.open.add(k.path); renderTree(); } }, open ? '▾' : '▸') : el('span'),
          el('span', { class: `cg-tname${allTest ? ' is-test' : ''}` }, k.name),
          el('span', { class: 'cg-bar' },
            el('span', { style: `width:${(k.code / max) * 100}%` }),
            el('span', { class: 'is-test', style: `width:${(k.test / max) * 100}%` })),
          el('span', { class: 'cg-tn' }, fmt(total))));
        if (hasKids && open) walk(k, depth + 1);
      }
    };
    walk(S.tree, 0);
    fill(box, rows);
  }

  function focusFolder(path) {
    if (S.focus?.kind === 'folder' && S.focus.path === path) return clearFocus();
    S.focus = { kind: 'folder', path }; S.sel = null;
    renderTree(); renderQuestions(); renderPanel(); renderFocus();
    fitTo(S.nodes.filter((n) => visible(n) && inFocus(n)));
  }

  /* ---------- questions: saved answers from the MCP tools ---------- */
  function renderQuestions() {
    const box = $('#cg-questions');
    const qs = S.qs?.questions || [];
    if (!qs.length) return fill(box, el('li', { class: 'cg-side-hint px-2 py-1' }, 'No saved questions for this repository yet.'));
    fill(box, qs.map((q, i) => el('li', {}, el('button', {
      class: 'cg-q', type: 'button', onclick: () => ask(i),
      'aria-pressed': String([S.focus, S.seqFrom?.focus].some((f) => f?.kind === 'answer' && f.i === i)),
    }, el('span', {}, q.q), el('span', { class: 'cg-q-tool', title: `Answered by the MCP tool ${q.tool}` }, TOOL_NAMES[q.tool] || q.tool)))));
  }

  // What each MCP tool's answer is, in plain words (the tool's own name is in the tooltip)
  const TOOL_NAMES = { explain: 'Everything connected to it', get_neighbors: 'Its direct connections', affected: 'What breaks if it changes',
    semantic_search: 'Found by meaning', god_nodes: 'The core pieces', graph_stats: 'Counts', query_graph: 'Found by keywords',
    shortest_path: 'How two things connect', get_community: 'A group of related code', call_sequence: 'Calls in order' };

  // Graphify's default relations for impact analysis (the `affected` tool)
  const AFFECTED_RELS = new Set(['calls', 'indirect_call', 'references', 'imports', 'imports_from', 'dynamic_import', 're_exports',
    'inherits', 'extends', 'implements', 'uses', 'mixes_in', 'embeds', 'requires']);
  /* The nodes and links an answer is about. Saved answers carry the MCP tool's JSON answer (q.graph), which is used
     as is. Without it (older saved answers), they are taken from the graph itself (not read back out of the answer text):
     explain / get_neighbors: the symbol and every connection it has; affected: what depends on it, walked back
     `depth` steps; god_nodes: the most-connected nodes. Anything else (semantic search): the nodes its matches name,
     and the links among them. */
  function answerSet(q) {
    const a = q.args || {}, ids = new Set(), edges = new Set();
    const add = (e) => { edges.add(e); ids.add(e.a.id); ids.add(e.b.id); };
    if (q.graph) {  // the MCP tool's own answer as data (format="json"): draw exactly those nodes and links
      for (const id of q.graph.nodes) if (S.byId.has(id)) ids.add(id);
      for (const [from, to, rel] of q.graph.edges) {
        const e = (S.out.get(from) || []).find((x) => x.b.id === to && x.rel === rel);
        if (e) add(e);
      }
      return { ids, edges };
    }
    const x = S.byId.get(a.label ?? a.query);
    if ((q.tool === 'explain' || q.tool === 'get_neighbors') && x) {
      ids.add(x.id);
      const only = (a.relation_filter || '').toLowerCase();
      for (const e of [...(S.out.get(x.id) || []), ...(S.inn.get(x.id) || [])]) if (!only || e.rel.toLowerCase() === only) add(e);
    } else if (q.tool === 'affected' && x) {
      ids.add(x.id);
      let frontier = [x];
      for (let d = 0; d < (a.depth || 2) && frontier.length; d++) {
        const next = [];
        for (const n of frontier) for (const e of S.inn.get(n.id) || []) {
          if (!AFFECTED_RELS.has(e.rel) || ids.has(e.a.id)) continue;
          add(e); next.push(e.a);
        }
        frontier = next;
      }
    } else {
      const named = q.tool === 'god_nodes' ? S.god.slice(0, a.top_n || 10).map((n) => n.id) : q.nodes;
      for (const id of named) if (S.byId.has(id)) ids.add(id);
      for (const e of S.edges) if (ids.has(e.a.id) && ids.has(e.b.id) && e.a !== e.b) edges.add(e);
    }
    return { ids, edges };
  }

  function ask(i) {
    const inDiagram = S.mode === 'seq';
    if (!inDiagram && S.focus?.kind === 'answer' && S.focus.i === i) return clearFocus();
    if (inDiagram) closeSequence(true);
    const q = S.qs.questions[i];
    S.focus = { kind: 'answer', i, ...answerSet(q) }; S.sel = null;
    renderQuestions(); renderTree(); renderPanel(); renderFocus();
    const hit = S.nodes.filter((n) => S.focus.ids.has(n.id));
    if (hit.length) fitTo(hit, 3.2); else draw();
    if (inDiagram && q.sequence) openSequence(fromMcp(q.sequence, q.q));  // stay in the diagram view
  }

  function clearFocus() {
    closeSequence(true);
    S.focus = null; S.sel = null;
    renderTree(); renderQuestions(); renderPanel(); renderFocus(); draw();
  }

  /* An answer's nodes, laid out again on their own so they are easy to tell apart (the rest is hidden meanwhile).
     Starts from their places on the full map, so the overall shape stays familiar; linked nodes pull together,
     all nodes push apart, with room for labels. Clearing the answer puts every node back. */
  function compactLayout(list) {
    const n = list.length, at = new Map(list.map((x, i) => [x.id, i]));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of list) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
    const span = Math.max(x1 - x0, y1 - y0) || 1, size = 80 * Math.sqrt(n);
    const P = list.map((p, i) => [((p.x - (x0 + x1) / 2) / span) * size + Math.cos(i * 2.4) * (1 + (i % 7)),
                                  ((p.y - (y0 + y1) / 2) / span) * size + Math.sin(i * 2.4) * (1 + (i % 7))]);
    const links = [], seen = new Set();
    for (const e of S.focus?.edges || S.edges) {
      const a = at.get(e.a.id), b = at.get(e.b.id);
      if (a == null || b == null || a === b) continue;
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      if (!seen.has(key)) { seen.add(key); links.push([a, b]); }
    }
    const K = 90, ROUNDS = 300;
    for (let it = 0; it < ROUNDS; it++) {
      const step = 12 * (1 - it / ROUNDS) + 0.5, D = P.map(() => [0, 0]);
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const dx = P[i][0] - P[j][0], dy = P[i][1] - P[j][1], d = Math.max(1, Math.hypot(dx, dy)), f = (K * K) / (d * d);
        D[i][0] += (dx / d) * f; D[i][1] += (dy / d) * f; D[j][0] -= (dx / d) * f; D[j][1] -= (dy / d) * f;
      }
      for (const [a, b] of links) {
        const dx = P[b][0] - P[a][0], dy = P[b][1] - P[a][1], d = Math.max(1, Math.hypot(dx, dy)), f = (d - K) * 0.08;
        D[a][0] += (dx / d) * f; D[a][1] += (dy / d) * f; D[b][0] -= (dx / d) * f; D[b][1] -= (dy / d) * f;
      }
      for (let i = 0; i < n; i++) {
        D[i][0] -= P[i][0] * 0.01; D[i][1] -= P[i][1] * 0.01;   // keep the group together
        const len = Math.hypot(D[i][0], D[i][1]);
        if (len > 0) { const m = Math.min(len, step) / len; P[i][0] += D[i][0] * m; P[i][1] += D[i][1] * m; }
      }
    }
    for (let pass = 0; pass < 30; pass++) {  // leave room for labels
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const dx = P[i][0] - P[j][0], dy = P[i][1] - P[j][1], d = Math.hypot(dx, dy) || 0.01;
        if (d < 46) { const m = (46 - d) / 2 / d; P[i][0] += dx * m; P[i][1] += dy * m; P[j][0] -= dx * m; P[j][1] -= dy * m; }
      }
    }
    return new Map(list.map((p, i) => [p.id, P[i]]));
  }
  function syncLayout() {
    const f = S.focus;
    const want = S.mode !== 'seq' && f?.kind === 'answer' && f.ids.size >= 2 && f.ids.size <= 400;
    const key = want ? `${S.repo}:${f.i}` : null;
    if (S.compactKey === key) return;
    for (const n of S.nodes) if (n.ox !== undefined) { n.x = n.ox; n.y = n.oy; delete n.ox; delete n.oy; }
    S.compact = false; S.compactKey = null;
    if (!want) return;
    const list = S.nodes.filter((n) => f.ids.has(n.id));
    const pos = compactLayout(list);
    for (const n of list) { n.ox = n.x; n.oy = n.y; [n.x, n.y] = pos.get(n.id); }
    S.compact = true; S.compactKey = key;
  }

  function renderFocus() {
    syncLayout(); renderLegend();
    const f = S.focus;
    if (!f) { focusChip.hidden = true; return; }
    let text;
    if (f.kind === 'folder') text = `Folder ${f.path || '(top level)'} · ${fmt(S.nodes.filter((n) => visible(n) && inFocus(n)).length)} nodes`;
    else if (f.kind === 'comm') text = `Community ${S.comms.get(f.id)?.name ?? f.id}`;
    else if (f.kind === 'seq') text = `Call sequence · ${fmt(f.ids.size)} functions`;
    else text = `Answer · ${fmt(f.ids.size)} node${f.ids.size === 1 ? '' : 's'} · click any node for details`;
    fill(focusChip, el('span', {}, text), el('button', { type: 'button', onclick: clearFocus }, 'Clear'));
    focusChip.hidden = false;
  }

  /* ---------- view ---------- */
  function resize() {
    const r = canvas.getBoundingClientRect();
    S.dpr = window.devicePixelRatio || 1; S.W = r.width; S.H = r.height;
    canvas.width = Math.round(r.width * S.dpr); canvas.height = Math.round(r.height * S.dpr);
    draw();
    if (S.mode === 'seq' && S.seq) drawSequence();
  }

  function fitTo(list, maxK) {
    if (!list.length) return draw();
    // In an answer every node is labelled, to its right: fit the labels too, so none runs off the edge.
    ctx.font = '600 12px Inter, sans-serif';
    const labelPx = S.compact ? list.map((n) => ctx.measureText(n.label.length > 40 ? n.label.slice(0, 39) + '…' : n.label).width + 16) : null;
    let k = Math.min(maxK || 40, S.W / 200, S.H / 200);
    for (let pass = 0; pass < 4; pass++) {  // the label width in map units depends on the zoom: settle it in a few passes
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      list.forEach((n, i) => {
        x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y);
        x1 = Math.max(x1, n.x + (labelPx ? labelPx[i] / k : 0));
      });
      k = Math.min(maxK || 40, S.W / (x1 - x0 + 120), S.H / (y1 - y0 + 120));
      S.view.x = (x0 + x1) / 2; S.view.y = (y0 + y1) / 2;
    }
    S.view.k = k;
    draw();
  }
  const fit = () => fitTo(S.nodes.filter(visible));

  const sx = (x) => (x - S.view.x) * S.view.k + S.W / 2;
  const sy = (y) => (y - S.view.y) * S.view.k + S.H / 2;
  const wx = (px) => (px - S.W / 2) / S.view.k + S.view.x;
  const wy = (py) => (py - S.H / 2) / S.view.k + S.view.y;

  function centreOn(n, k) { S.view.x = n.x; S.view.y = n.y; S.view.k = Math.max(S.view.k, k || 2.2); draw(); }

  /* ---------- drawing ---------- */
  function draw() { if (!S.dirty) { S.dirty = true; requestAnimationFrame(paint); } }

  function neighbourSet(n) {
    const s = new Set([n.id]);
    for (const e of S.out.get(n.id) || []) s.add(e.b.id);
    for (const e of S.inn.get(n.id) || []) s.add(e.a.id);
    return s;
  }

  function paint() {
    S.dirty = false;
    ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
    ctx.clearRect(0, 0, S.W, S.H);
    if (!S.nodes.length) return;
    const k = S.view.k;
    const near = S.sel ? neighbourSet(S.sel) : null;
    const dimmed = (n) => (near ? !near.has(n.id) : !inFocus(n));
    const answer = S.focus?.kind === 'answer' || S.focus?.kind === 'seq';

    // edges: faint everywhere; inside a focus only the focused ones
    ctx.lineWidth = Math.max(0.4, Math.min(1, k * 0.6));
    ctx.strokeStyle = 'rgba(205, 191, 227, 0.10)';
    ctx.beginPath();
    for (const e of S.edges) {
      if (!visible(e.a) || !visible(e.b)) continue;
      if (near && (e.a === S.sel || e.b === S.sel)) continue;
      if (!near && S.focus && !(inFocus(e.a) && inFocus(e.b))) continue;
      if (!near && S.focus?.edges) continue;
      ctx.moveTo(sx(e.a.x), sy(e.a.y)); ctx.lineTo(sx(e.b.x), sy(e.b.y));
    }
    ctx.stroke();
    if (answer && S.focus.edges && (!near || S.compact)) { ctx.save(); if (near) ctx.globalAlpha = 0.35; drawAnswerLinks(k); ctx.restore(); }
    if (near) {
      ctx.lineWidth = 1.4;
      for (const [list, col] of [[S.out.get(S.sel.id) || [], 'rgba(246, 163, 124, 0.85)'], [S.inn.get(S.sel.id) || [], 'rgba(167, 139, 250, 0.9)']]) {
        ctx.strokeStyle = col; ctx.beginPath();
        for (const e of list) {
          if (!visible(e.a) || !visible(e.b)) continue;
          ctx.moveTo(sx(e.a.x), sy(e.a.y)); ctx.lineTo(sx(e.b.x), sy(e.b.y));
        }
        ctx.stroke();
      }
    }

    // nodes, batched by colour
    const pr = (n) => Math.max(1.2, n.r * Math.min(1.6, Math.sqrt(k))) + (answer && !near && inFocus(n) ? 1.5 : 0);
    const groups = new Map();
    for (const n of S.nodes) {
      if (!visible(n)) continue;
      const x = sx(n.x), y = sy(n.y);
      if (x < -20 || y < -20 || x > S.W + 20 || y > S.H + 20) continue;
      const key = dimmed(n) ? 'dim' : n.c;
      (groups.get(key) || groups.set(key, []).get(key)).push([x, y, pr(n)]);
    }
    for (const [key, pts] of groups) {
      ctx.fillStyle = key === 'dim' ? (S.compact ? 'rgba(170, 156, 200, 0.55)' : 'rgba(143, 127, 174, 0.18)') : key;
      ctx.beginPath();
      for (const [x, y, r] of pts) { ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, Math.PI * 2); }
      ctx.fill();
    }
    if (answer && !near) {  // ring the answer's nodes
      ctx.strokeStyle = 'rgba(246, 163, 124, 0.95)'; ctx.lineWidth = 1.5; ctx.beginPath();
      for (const n of S.nodes) if (inFocus(n)) { const r = pr(n) + 2.5; ctx.moveTo(sx(n.x) + r, sy(n.y)); ctx.arc(sx(n.x), sy(n.y), r, 0, Math.PI * 2); }
      ctx.stroke();
    }
    for (const n of [S.hover, S.sel]) {
      if (!n || !visible(n)) continue;
      ctx.beginPath(); ctx.arc(sx(n.x), sy(n.y), pr(n) + 3, 0, Math.PI * 2);
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2; ctx.stroke();
    }

    // labels: hubs always; more as you zoom in; everything in a selection or an answer
    const labelled = [];
    for (const n of S.nodes) {
      if (!visible(n)) continue;
      let show;
      if (near) show = near.has(n.id) || S.compact;
      else if (answer) show = inFocus(n);
      else show = !dimmed(n) && (S.labelIds.has(n.id) || pr(n) * k > 9 || (k > 2.4 && n.degree > 6) || (S.focus && n.degree > 8));
      if (show) labelled.push(n);
    }
    labelled.sort((a, b) => b.degree - a.degree);
    ctx.font = '600 12px Inter, sans-serif'; ctx.textBaseline = 'middle';
    const taken = [];
    for (const n of labelled.slice(0, 180)) {
      const x = sx(n.x) + pr(n) + 4, y = sy(n.y);
      if (x < 0 || y < 0 || x > S.W || y > S.H) continue;
      const text = n.label.length > 40 ? n.label.slice(0, 39) + '…' : n.label;
      const w = ctx.measureText(text).width;
      if (taken.some((t) => x < t[0] + t[2] && x + w > t[0] && Math.abs(y - t[1]) < 13)) continue;
      taken.push([x, y, w]);
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(27, 12, 53, 0.85)'; ctx.strokeText(text, x, y);
      ctx.fillStyle = n === S.sel ? '#ffffff' : near && !near.has(n.id) ? 'rgba(239, 233, 248, 0.6)' : '#efe9f8'; ctx.fillText(text, x, y);
    }
    renderShown();
  }

  const REL_STYLE = {
    calls: ['#f6a37c', 'calls'], indirect_call: ['#f6a37c', 'calls'],
    imports: ['#6fb7e8', 'imports'], imports_from: ['#6fb7e8', 'imports'], dynamic_import: ['#6fb7e8', 'imports'], re_exports: ['#6fb7e8', 'imports'],
    contains: ['#9c8cbb', 'contains', true], method: ['#9c8cbb', 'contains', true],
    references: ['#a78bfa', 'references'], uses: ['#a78bfa', 'references'],
    inherits: ['#7cc4b4', 'inherits / implements'], extends: ['#7cc4b4', 'inherits / implements'], implements: ['#7cc4b4', 'inherits / implements'],
    rationale_for: ['#e7c06a', 'docstring', true],
  };
  const relStyle = (rel) => REL_STYLE[rel] || ['#cdbfe3', 'other'];
  function drawAnswerLinks(k) {
    const r = (n) => Math.max(1.2, n.r * Math.min(1.6, Math.sqrt(k))) + 1.5;
    const pairs = new Map();
    for (const e of S.focus.edges) {
      if (!visible(e.a) || !visible(e.b) || e.a === e.b) continue;
      const key = e.a.id < e.b.id ? `${e.a.id}|${e.b.id}` : `${e.b.id}|${e.a.id}`;
      (pairs.get(key) || pairs.set(key, []).get(key)).push(e);
    }
    ctx.lineWidth = 1.5;
    const base = ctx.globalAlpha;
    for (const list of pairs.values()) list.forEach((e, i) => {
      const [col, , dashed] = relStyle(e.rel);
      const x1 = sx(e.a.x), y1 = sy(e.a.y), x2 = sx(e.b.x), y2 = sy(e.b.y);
      const dx = x2 - x1, dy = y2 - y1, d = Math.hypot(dx, dy) || 1;
      // bend links that share a pair so each one is visible; keep the bend on one side regardless of direction
      const flip = e.a.id < e.b.id ? 1 : -1, bend = (i - (list.length - 1) / 2) * 18 * flip;
      const cx = (x1 + x2) / 2 - (dy / d) * bend, cy = (y1 + y2) / 2 + (dx / d) * bend;
      const tx = x2 - cx, ty = y2 - cy, tl = Math.hypot(tx, ty) || 1, ux = tx / tl, uy = ty / tl;
      const ex = x2 - ux * (r(e.b) + 3), ey = y2 - uy * (r(e.b) + 3);
      ctx.strokeStyle = col; ctx.globalAlpha = base * 0.9;
      ctx.setLineDash(dashed ? [5, 4] : []);
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.quadraticCurveTo(cx, cy, ex, ey); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = col; ctx.beginPath();  // arrowhead at the target
      ctx.moveTo(ex, ey); ctx.lineTo(ex - ux * 8 - uy * 4, ey - uy * 8 + ux * 4); ctx.lineTo(ex - ux * 8 + uy * 4, ey - uy * 8 - ux * 4);
      ctx.closePath(); ctx.fill();
      ctx.globalAlpha = base;
    });
  }
  function renderLegend() {
    const box = $('#cg-legend');
    if (S.focus?.kind !== 'answer' || !S.focus.edges?.size) { box.hidden = true; return; }
    const kinds = new Map();
    for (const e of S.focus.edges) { const [col, name, dashed] = relStyle(e.rel); if (!kinds.has(name)) kinds.set(name, [col, dashed]); }
    fill(box, [...kinds].map(([name, [col, dashed]]) => el('span', { class: 'cg-legend-item' },
      el('span', { class: 'cg-legend-line', style: `border-top:2px ${dashed ? 'dashed' : 'solid'} ${col}` }), name)));
    box.hidden = false;
  }

  /* ---------- hit testing and input ---------- */
  function nodeAt(px, py) {
    const x = wx(px), y = wy(py);
    let best = null, bd = Infinity;
    for (const n of S.nodes) {
      if (!visible(n)) continue;
      const d = Math.hypot(n.x - x, n.y - y);
      const lim = (n.r * Math.min(1.6, Math.sqrt(S.view.k)) + 4) / S.view.k;
      if (d < lim && d < bd) { best = n; bd = d; }
    }
    return best;
  }

  let drag = null;
  canvas.addEventListener('mousedown', (ev) => { drag = { x: ev.clientX, y: ev.clientY, vx: S.view.x, vy: S.view.y, moved: false }; });
  window.addEventListener('mouseup', (ev) => {
    if (!drag) return;
    const wasDrag = drag.moved; drag = null; canvas.classList.remove('is-dragging');
    if (wasDrag || ev.target !== canvas) return;
    const r = canvas.getBoundingClientRect();
    select(nodeAt(ev.clientX - r.left, ev.clientY - r.top));
  });
  window.addEventListener('mousemove', (ev) => {
    const r = canvas.getBoundingClientRect();
    if (drag) {
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) { drag.moved = true; canvas.classList.add('is-dragging'); }
      S.view.x = drag.vx - dx / S.view.k; S.view.y = drag.vy - dy / S.view.k; tip.classList.remove('show'); draw();
      return;
    }
    if (ev.target !== canvas) { if (S.hover) { S.hover = null; tip.classList.remove('show'); draw(); } return; }
    const n = nodeAt(ev.clientX - r.left, ev.clientY - r.top);
    canvas.classList.toggle('is-pointing', !!n);
    if (n !== S.hover) { S.hover = n; draw(); }
    if (n) {
      tip.replaceChildren(el('strong', {}, n.label), el('br'), n.file ? `${n.file}${n.line ? ':' + n.line : ''}` : n.kind);
      tip.style.left = sx(n.x) + 'px'; tip.style.top = (sy(n.y) - 6) + 'px'; tip.classList.add('show');
    } else tip.classList.remove('show');
  });
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const r = canvas.getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top;
    const bx = wx(px), by = wy(py);
    S.view.k = Math.min(40, Math.max(0.02, S.view.k * Math.exp(-ev.deltaY * 0.0015)));
    S.view.x = bx - (px - S.W / 2) / S.view.k; S.view.y = by - (py - S.H / 2) / S.view.k;
    draw();
  }, { passive: false });
  window.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || ev.target === search) return;
    if (S.mode === 'seq') closeSequence(); else if (S.sel) select(null); else if (S.focus) clearFocus();
    else if (S.cross) { S.cross = null; renderPanel(); }
  });

  function select(n, centre) {
    if (n && S.compact && !S.focus.ids.has(n.id)) { S.focus = null; renderTree(); renderQuestions(); renderFocus(); }
    S.sel = n || null;
    if (n && centre) centreOn(n);
    renderPanel(); draw();
  }


  /* ---------- call sequences: from the export (any function) or from the MCP tool call_sequence ---------- */
  // One shape for both: {title, start, participants[{key,label}], nodes{id:{label,file,line,lifeline}}, steps[], truncated, note, hits}
  function fromExport(id) {
    const doc = S.seqs, raw = doc.sequences[id] || [];
    const nodes = {}, participants = [], seen = new Set();
    const add = (nid) => {
      if (nodes[nid]) return;
      const g = S.byId.get(nid), ll = doc.lifelines[nid] || ['external', '(outside the repo)'];
      nodes[nid] = { label: g?.label || nid, file: g?.file || '', line: g?.line ?? null, lifeline: ll[0] };
      if (!seen.has(ll[0])) { seen.add(ll[0]); participants.push({ key: ll[0], label: ll[1] }); }
    };
    add(id);
    const steps = raw.map(([from, to, line, depth, flag, args]) => { add(from); add(to); return { from, to, line, depth, repeat: flag === 1, recursive: flag === 2, args: args ?? null }; });
    return { title: S.byId.get(id)?.label || id, start: id, participants, nodes, steps,
             truncated: (doc.truncated || []).includes(id), note: doc.note, hits: [] };
  }
  function fromMcp(res, title) {
    const q = res.sequence;
    return { title: title || q.nodes[q.start]?.label, start: q.start, participants: q.participants, nodes: q.nodes,
             steps: q.steps, truncated: q.truncated, note: q.note, hits: res.hits || [] };
  }

  /* The sequence for what is on screen. Inside an answer it is always the question's (the MCP response), whichever
     node is selected: a node's own calls are opened from its panel instead. Outside an answer: the selected function's. */
  function availableSequence() {
    if (S.focus?.kind === 'answer') { const q = S.qs.questions[S.focus.i]; return q.sequence ? fromMcp(q.sequence, q.q) : null; }
    if (S.sel) return ownSequence(S.sel);
    return null;
  }
  function ownSequence(n) { return S.seqs?.sequences?.[n.id] ? fromExport(n.id) : null; }
  function renderSwitch() {
    const sw = $('#cg-viewswitch');
    if (!S.meta) { sw.hidden = true; return; }
    sw.hidden = false;
    const can = !!S.seq || !!availableSequence();
    const seqBtn = sw.querySelector('[data-view="seq"]');
    seqBtn.disabled = !can;
    seqBtn.title = can ? 'Show the calls in order, as a sequence diagram'
      : 'Pick a function on the graph, or a question on the left, to see its sequence diagram';
    sw.querySelectorAll('button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === S.mode)));
    $('#cg-help').hidden = false;
    if (!$('#cg-key').hidden) renderKey();
  }

  /* mark: a node to point out. The diagram starts at the first call that reaches it (or, for the starting function,
     its first call); if it is not in the diagram the panel says so. */
  function openSequence(seq, mark) {
    stopPlay();
    if (!S.seq) S.seqFrom = { focus: S.focus, sel: S.sel };
    S.seq = seq; S.seqStep = -1; S.sel = null; S.argsOne = new Map(); S.seqMark = null; S.seqItem = null;
    if (mark) {
      const at = seq.steps.findIndex((st) => st.to === mark.id);
      const i = at >= 0 ? at : seq.steps.findIndex((st) => st.from === mark.id);
      S.seqMark = { id: mark.id, label: mark.label, at: i };
      S.seqStep = i;
    }
    S.focus = { kind: 'seq', ids: new Set(Object.keys(seq.nodes).filter((id) => S.byId.has(id))) };
    renderTree(); renderQuestions(); renderFocus();
    setMode('seq');
  }
  function closeSequence(quiet) {
    stopPlay();
    const from = S.seqFrom;
    S.seq = null; S.seqStep = -1; S.seqFrom = null; S.seqMark = null; S.seqItem = null; renderMine();
    if (quiet) { S.mode = 'graph'; $('#cg-seq').hidden = true; renderSwitch(); return; }
    if (from) { S.focus = from.focus; S.sel = from.sel; renderTree(); renderQuestions(); renderFocus(); }
    if (new URLSearchParams(location.search).has('ask')) history.pushState(null, '', location.pathname + location.hash);
    setMode('graph');
  }
  function setMode(mode) {
    S.mode = S.seq ? mode : 'graph';
    $('#cg-seq').hidden = S.mode !== 'seq';
    syncLayout();
    if (S.mode === 'seq') drawSequence();
    else if (S.sel) centreOn(S.sel);
    else { const ids = S.focus?.ids; if (ids?.size) fitTo(S.nodes.filter((n) => ids.has(n.id)), 3.2); else draw(); }
    renderPanel();
  }
  $('#cg-viewswitch').addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.view === 'seq' && S.mode !== 'seq') {
      const q = S.seq || availableSequence();
      // a node selected inside an answer is pointed out in the question's diagram
      if (q) S.seq ? setMode('seq') : openSequence(q, S.focus?.kind === 'answer' ? S.sel : null);
    }
    else if (b.dataset.view === 'graph' && S.mode === 'seq') closeSequence();
  });

  const NS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, ...kids) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) e.setAttribute(k, v);
    for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
    return e;
  }
  const short = (t, n) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
  const DEPTH_COL = ['#f6a37c', '#a78bfa', '#7cc4b4', '#e7c06a'];

  const argsShown = (i) => (S.argsOne.has(i) ? S.argsOne.get(i) : S.argsAll);
  const hasArgs = (st) => st.args != null && st.args !== '';
  const callText = (st, label, withArgs) => {
    const base = label.endsWith('()') ? label.slice(0, -2) : label;
    if (!withArgs || st.args == null) return label;
    return `${base}(${st.args})`;
  };
  function wrap(text, width) {  // split argument text into lines of about `width` characters, at most 4
    const out = [];
    let rest = text;
    while (rest.length > width && out.length < 3) {
      let cut = rest.lastIndexOf(', ', width);
      cut = cut > width * 0.4 ? cut + 1 : width;
      out.push(rest.slice(0, cut).trimEnd()); rest = rest.slice(cut).trimStart();
    }
    out.push(rest.length > width ? rest.slice(0, width - 1) + '…' : rest);
    return out;
  }

  function drawSequence() {
    const q = S.seq, box = $('#cg-seq-scroll'), z = S.seqZoom;
    const LEFT = 40 + 64, HEAD = 56, TOP = 26, ROW = 34, ARGLINE = 14;
    const COL = Math.max(128, Math.min(176, (box.clientWidth / z - LEFT) / Math.max(1, q.participants.length)));
    const xOf = new Map(q.participants.map((p, i) => [p.key, LEFT - 40 + COL / 2 + i * COL]));
    const W = Math.max(box.clientWidth / z, LEFT - 40 + q.participants.length * COL + 16);
    const chars = Math.max(12, Math.floor(COL / 7.4));
    // each row is taller when it shows its arguments
    const rows = q.steps.map((st, i) => {
      const a = q.nodes[st.from], b = q.nodes[st.to];
      const xa = xOf.get(a.lifeline), xb = xOf.get(b.lifeline);
      const span = xa === xb ? COL * 1.6 : Math.max(COL * 0.9, Math.abs(xb - xa) - 16);
      const argLines = argsShown(i) && hasArgs(st) ? wrap(`(${st.args})`, Math.max(16, Math.floor(span / 6.6))) : [];
      return { st, a, b, xa, xb, h: ROW + argLines.length * ARGLINE, argLines };
    });
    let yAcc = TOP;
    for (const r of rows) { r.y0 = yAcc; yAcc += r.h; }
    const H = yAcc + 30;
    const scaled = (el, w, h) => { el.setAttribute('width', w * z); el.setAttribute('height', h * z); el.setAttribute('viewBox', `0 0 ${w} ${h}`); return el; };

    // header: one box per participant (a file, a class, or code outside the repo); stays in view while scrolling
    const head = scaled(svg('svg', { class: 'cg-seq-head' }), W, HEAD);
    for (const p of q.participants) {
      const x = xOf.get(p.key);
      head.append(svg('rect', { x: x - COL / 2 + 6, y: 10, width: COL - 12, height: 32, rx: 8, fill: p.key === 'external' ? 'rgba(255,255,255,0.04)' : 'rgba(255,255,255,0.09)', stroke: p.key.startsWith('class:') ? 'rgba(167,139,250,0.6)' : 'rgba(205,191,227,0.3)' }));
      head.append(svg('text', { x, y: 30, 'text-anchor': 'middle', fill: '#ffffff', 'font-size': 12, 'font-weight': 600, 'font-family': 'Inter, sans-serif' },
        svg('title', {}, p.key.replace(/^(file|class):/, (m) => (m === 'class:' ? 'class ' : ''))), short(p.label, chars)));
    }
    const root = scaled(svg('svg', { role: 'img', 'aria-label': `Call sequence from ${q.title}: ${q.steps.length} calls` }), W, H);
    root.append(svg('defs', {}, DEPTH_COL.map((c, i) => svg('marker', { id: `cg-ah${i}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' },
      svg('path', { d: 'M0,0 L10,5 L0,10 z', fill: c })))));
    for (const p of q.participants) {
      const x = xOf.get(p.key);
      root.append(svg('line', { x1: x, y1: 0, x2: x, y2: H - 6, stroke: 'rgba(205,191,227,0.22)', 'stroke-dasharray': '3 4' }));
    }
    const s0 = q.nodes[q.start], x0 = xOf.get(s0.lifeline);
    root.append(svg('text', { x: x0, y: 16, 'text-anchor': 'middle', fill: '#f6a37c', 'font-size': 11, 'font-weight': 700, 'font-family': 'Inter, sans-serif' }, `▼ ${short(s0.label, chars + 4)}`));

    rows.forEach((r, i) => {
      const { st, a, b, xa, xb } = r;
      const y = r.y0 + ROW / 2;
      const playing = S.seqStep >= 0, done = playing && i < S.seqStep, cur = i === S.seqStep;
      // finished calls stay clear; only calls not reached yet are dimmed
      const opacity = !playing || cur ? 1 : done ? 0.9 : 0.32;
      const ci = Math.min(st.depth - 1, DEPTH_COL.length - 1), col = DEPTH_COL[ci];
      const dash = st.repeat || st.recursive ? '5 4' : null;
      const g = svg('g', { class: 'cg-seq-row', opacity });
      g.addEventListener('click', () => { stopPlay(); S.seqStep = i; drawSequence(); renderPanel(); });
      g.append(svg('rect', { class: 'cg-seq-hit', x: 0, y: r.y0, width: W, height: r.h, fill: cur ? 'rgba(246,163,124,0.12)' : 'transparent' }));
      if (cur) g.append(svg('path', { d: `M4,${y - 9} h16 l10,9 l-10,9 h-16 z`, fill: '#f6a37c' }));   // block arrow: the current call
      g.append(svg('text', { x: cur ? 8 : 14, y: y + 4, fill: cur ? '#1b0c35' : '#a898c6', 'font-size': 11, 'font-weight': cur ? 700 : 400, 'font-family': 'ui-monospace, Menlo, monospace' }, String(i + 1).padStart(2, ' ')));
      if (hasArgs(st)) {  // per-call switch for its arguments
        const on = argsShown(i);
        const pill = svg('g', { class: 'cg-argpill', transform: `translate(40,${y - 8})` },
          svg('rect', { width: 22, height: 16, rx: 5, fill: on ? 'rgba(246,163,124,0.3)' : 'rgba(255,255,255,0.08)', stroke: on ? '#f6a37c' : 'rgba(205,191,227,0.35)' }),
          svg('text', { x: 11, y: 12, 'text-anchor': 'middle', fill: on ? '#ffffff' : '#cdbfe3', 'font-size': 10, 'font-family': 'ui-monospace, Menlo, monospace' }, '( )'),
          svg('title', {}, on ? 'Hide the arguments of this call' : 'Show the arguments of this call'));
        pill.addEventListener('click', (ev) => { ev.stopPropagation(); S.argsOne.set(i, !argsShown(i)); drawSequence(); renderPanel(); });
        g.append(pill);
      }
      const label = `${short(b.label, Math.max(chars, Math.floor(Math.abs(xb - xa) / 7)))}${st.recursive ? ' ↺' : st.repeat ? ' (again)' : ''}`;
      const weight = cur ? 700 : 500, fillT = cur ? '#ffffff' : '#efe9f8';
      let ax, anchor;
      if (xa === xb) {  // a call within the same participant: a small loop
        g.append(svg('path', { d: `M${xa},${y - 7} h30 v14 h-26`, fill: 'none', stroke: col, 'stroke-width': cur ? 2.6 : 1.6, 'stroke-dasharray': dash, 'marker-end': `url(#cg-ah${ci})` }));
        g.append(svg('text', { x: xa + 38, y: y + 4, fill: fillT, 'font-size': 11.5, 'font-weight': weight, 'font-family': 'Inter, sans-serif' }, label));
        ax = xa + 38; anchor = 'start';
      } else {
        g.append(svg('line', { x1: xa, y1: y, x2: xb + (xb > xa ? -3 : 3), y2: y, stroke: col, 'stroke-width': cur ? 2.6 : 1.6, 'stroke-dasharray': dash, 'marker-end': `url(#cg-ah${ci})` }));
        g.append(svg('text', { x: (xa + xb) / 2, y: y - 6, 'text-anchor': 'middle', fill: fillT, 'font-size': 11.5, 'font-weight': weight, 'font-family': 'Inter, sans-serif' }, label));
        ax = (xa + xb) / 2; anchor = 'middle';
      }
      r.argLines.forEach((t, k) => g.append(svg('text', { x: ax, y: y + 15 + k * ARGLINE, 'text-anchor': anchor, fill: '#f9d3bd', 'font-size': 10.5, 'font-family': 'ui-monospace, Menlo, monospace' }, t)));
      g.append(svg('title', {}, `${a.label} → ${callText(st, b.label, true)}${st.line ? `  (${a.file}:${st.line})` : ''}`));
      root.append(g);
    });
    if (!q.steps.length) root.append(svg('text', { x: LEFT, y: TOP + 20, fill: '#cdbfe3', 'font-size': 13 }, 'No calls recorded from here.'));
    box.replaceChildren(head, root);
    const title = $('#cg-seq-title');
    fill(title, el('div', { title: q.title }, `Sequence diagram · ${q.title}`),
      el('div', { class: 'cg-seq-sub' }, `from ${q.nodes[q.start].label} · ${q.steps.length} calls`));
    title.style.paddingRight = `${$('#cg-topright').offsetWidth + 28}px`;  // never run under the switch or the ?
    if (S.seqStep >= 0) {  // keep the current step in view
      const yTop = (HEAD + rows[S.seqStep].y0) * z;
      if (yTop < box.scrollTop + 40 * z || yTop > box.scrollTop + box.clientHeight - 60) box.scrollTop = Math.max(0, yTop - box.clientHeight / 2);
    }
    S.seqSize = { W, H: H + HEAD };
    renderSeqBar(); renderZoom();
  }

  function zoomTo(z, px, py) {  // px, py: the point in the view that stays put (default: the centre)
    const box = $('#cg-seq-scroll');
    px ??= box.clientWidth / 2; py ??= box.clientHeight / 2;
    const cx = (box.scrollLeft + px) / S.seqZoom, cy = (box.scrollTop + py) / S.seqZoom;
    const next = Math.min(2.5, Math.max(0.25, z));
    if (Math.abs(next - S.seqZoom) < 0.001) return;
    S.seqZoom = next;
    drawSequence();
    box.scrollLeft = cx * S.seqZoom - px; box.scrollTop = cy * S.seqZoom - py;
  }
  function zoomFit() {
    const box = $('#cg-seq-scroll');
    S.seqZoom = 1; drawSequence();
    const { W, H } = S.seqSize;
    zoomTo(Math.min(1, box.clientWidth / W, box.clientHeight / H));
  }
  const seqBox = $('#cg-seq-scroll');
  seqBox.addEventListener('wheel', (ev) => {  // scroll scrolls; ctrl/cmd + scroll (or a trackpad pinch) zooms at the pointer
    if (!(ev.ctrlKey || ev.metaKey)) return;
    ev.preventDefault();
    const r = seqBox.getBoundingClientRect();
    zoomTo(S.seqZoom * Math.exp(-ev.deltaY * 0.0015), ev.clientX - r.left, ev.clientY - r.top);
  }, { passive: false });
  let seqDrag = null;
  seqBox.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('.cg-argpill')) return;
    seqDrag = { x: ev.clientX, y: ev.clientY, l: seqBox.scrollLeft, t: seqBox.scrollTop, moved: false };
  });
  window.addEventListener('mousemove', (ev) => {
    if (!seqDrag) return;
    const dx = ev.clientX - seqDrag.x, dy = ev.clientY - seqDrag.y;
    if (!seqDrag.moved && Math.abs(dx) + Math.abs(dy) > 4) { seqDrag.moved = true; seqBox.classList.add('is-dragging'); }
    if (seqDrag.moved) { seqBox.scrollLeft = seqDrag.l - dx; seqBox.scrollTop = seqDrag.t - dy; }
  });
  window.addEventListener('mouseup', () => {
    if (!seqDrag) return;
    if (seqDrag.moved) {  // a drag is not a click on a call
      seqBox.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); }, { capture: true, once: true });
    }
    seqDrag = null; seqBox.classList.remove('is-dragging');
  });
  function renderZoom() {
    fill($('#cg-seq-zoom'),
      el('button', { type: 'button', 'aria-label': 'Zoom out', title: 'Zoom out', onclick: () => zoomTo(S.seqZoom / 1.25) }, '−'),
      el('button', { type: 'button', class: 'cg-zoom-pct', title: 'Fit the whole diagram', onclick: zoomFit }, `${Math.round(S.seqZoom * 100)}%`),
      el('button', { type: 'button', 'aria-label': 'Zoom in', title: 'Zoom in', onclick: () => zoomTo(S.seqZoom * 1.25) }, '+'));
  }

  function renderSeqBar() {
    const q = S.seq, n = q.steps.length;
    const withArgs = q.steps.some(hasArgs);
    fill($('#cg-seq-bar'),
      el('button', { type: 'button', 'aria-label': 'Previous call', onclick: () => step(-1) }, '◀'),
      el('button', { type: 'button', onclick: () => (S.seqTimer ? stopPlay() : play()) }, S.seqTimer ? '❚❚ Pause' : '▶ Play'),
      el('button', { type: 'button', 'aria-label': 'Next call', onclick: () => step(1) }, '▶▏'),
      el('span', { class: 'cg-seq-pos' }, S.seqStep < 0 ? `${n} call${n === 1 ? '' : 's'}` : `call ${S.seqStep + 1} of ${n}`),
      S.seqStep >= 0 ? el('button', { type: 'button', onclick: () => { stopPlay(); S.seqStep = -1; drawSequence(); renderPanel(); } }, 'Show all') : null,
      el('span', { class: 'cg-seq-sep' }),
      withArgs ? el('button', { type: 'button', class: 'cg-argsall', 'aria-pressed': String(S.argsAll),
        title: 'Show or hide the arguments of every call', onclick: () => { S.argsAll = !S.argsAll; S.argsOne = new Map(); drawSequence(); renderPanel(); } },
        S.argsAll ? '( ) Arguments on' : '( ) Arguments off')
        : el('span', { class: 'cg-seq-dim' }, 'no arguments recorded'),
      q.truncated ? el('span', {}, 'first calls only') : null,
      el('span', { class: 'cg-seq-note' }, `Ctrl or ⌘ + scroll to zoom · drag to pan. ${q.note}`));
  }
  function step(d) {
    stopPlay();
    const n = S.seq.steps.length;
    if (!n) return;
    S.seqStep = S.seqStep < 0 ? (d > 0 ? 0 : n - 1) : Math.max(0, Math.min(n - 1, S.seqStep + d));
    drawSequence(); renderPanel();
  }
  function play() {
    const n = S.seq.steps.length;
    if (!n) return;
    if (S.seqStep >= n - 1 || S.seqStep < 0) S.seqStep = -1;
    const tick = () => {
      if (S.seqStep >= n - 1) { stopPlay(); renderSeqBar(); return; }
      S.seqStep++; drawSequence(); renderPanel();
    };
    S.seqTimer = setInterval(tick, 900); tick();
  }
  function stopPlay() { if (S.seqTimer) { clearInterval(S.seqTimer); S.seqTimer = null; } }

  /* Where the node picked in the answer fits in the question's flow, in plain words: who calls it, at which call,
     with what, from where, what runs either side of it, and what it calls in turn. */
  function markStory(q, mark, at) {
    const name = (id) => q.nodes[id]?.label || id;
    const list = (ids) => ids.map(name).join(', ');
    const n = q.steps.length;
    const own = q.steps.map((st, i) => [st, i]).filter(([st]) => st.from === mark.id);
    const then = own.length ? el('p', {}, `It then makes ${own.length} call${own.length === 1 ? '' : 's'} here: ${list(own.slice(0, 5).map(([st]) => st.to))}${own.length > 5 ? ', …' : ''}.`) : null;
    const box = (...kids) => el('div', { class: 'cg-mark mt-3' }, el('h4', {}, `Where ${mark.label} fits`), ...kids);
    if (mark.id === q.start) return box(el('p', {}, `This flow starts at ${mark.label}.`), then);
    if (mark.at < 0) return box(el('p', {}, `${mark.label} is in the answer, but it is not called along this flow: the diagram only follows calls made from ${name(q.start)}, ${Math.max(...q.steps.map((x) => x.depth), 1)} levels deep.`),
      ownSequence({ id: mark.id }) ? el('button', { class: 'cg-seq-link', type: 'button', onclick: () => openSequence(ownSequence(S.byId.get(mark.id) || { id: mark.id })) }, `See the calls ${mark.label} makes →`) : null);
    const st = q.steps[mark.at], times = q.steps.map((x, i) => [x, i]).filter(([x]) => x.to === mark.id);
    // its neighbours among the calls the same caller makes (calls nested inside either one are skipped)
    let pi = mark.at - 1; while (pi >= 0 && q.steps[pi].depth > st.depth) pi--;
    let ni = mark.at + 1; while (ni < n && q.steps[ni].depth > st.depth) ni++;
    const prev = pi >= 0 && q.steps[pi].depth === st.depth && q.steps[pi].from === st.from ? q.steps[pi] : null;
    const next = ni < n && q.steps[ni].depth === st.depth && q.steps[ni].from === st.from ? q.steps[ni] : null;
    const caller = name(st.from);
    const around = prev && next ? `${caller} calls it after ${name(prev.to)} and before ${name(next.to)}.`
      : prev ? `It is the last thing ${caller} calls, after ${name(prev.to)}.`
      : next ? `It is the first thing ${caller} calls, before ${name(next.to)}.`
      : `It is the only thing ${caller} calls here.`;
    return box(
      el('p', {}, `In this flow, ${mark.label} is called by ${name(st.from)} at call ${mark.at + 1} of ${n}${st.depth > 1 ? ` (${st.depth} levels down from ${name(q.start)})` : ''}.`),
      el('p', {}, st.args == null ? 'Its arguments were not captured.' : st.args === '' ? 'It is called with no arguments.' : 'It is called with:'),
      hasArgs(st) ? el('pre', { class: 'cg-answer' }, `${mark.label.replace(/\(\)$/, '')}(${st.args})`) : null,
      at(st) ? el('p', {}, 'The call is at ', el('a', { href: at(st), target: '_blank', rel: 'noopener noreferrer' }, `${q.nodes[st.from].file}:${st.line}`), '.') : null,
      el('p', {}, around),
      times.length > 1 ? el('p', {}, `It is called ${times.length} times in this flow: at calls ${times.map(([, i]) => i + 1).join(', ')}.`) : null,
      then);
  }

  function panelSequence() {
    const q = S.seq;
    const cur = S.seqStep >= 0 ? q.steps[S.seqStep] : null;
    const at = (st) => { const a = q.nodes[st.from]; return a.file && st.line ? githubUrl({ file: a.file, line: st.line }) : null; };
    fill(panel,
      el('button', { class: 'cg-back', type: 'button', onclick: () => closeSequence() },
        S.seqFrom?.focus?.kind === 'answer' ? '← back to the answer' : S.seqFrom?.sel ? `← back to ${S.seqFrom.sel.label}` : `← ${S.repo}`),
      el('h3', { class: 'mt-2' }, q.title),
      el('p', { class: 'cg-sub mt-1' }, `Calls made from ${q.nodes[q.start].label}, ${Math.max(...q.steps.map((s) => s.depth), 1)} levels deep. ${q.note}`),
      S.seqMark ? markStory(q, S.seqMark, at) : null,
      q.hits?.length ? [el('h4', {}, 'Matched by search'), el('ul', {}, q.hits.map((h) => el('li', { class: 'cg-sub text-xs' },
        `${h.score.toFixed(3)}  ${h.file}:${h.start}-${h.end}`)))] : null,
      cur ? [el('h4', {}, `Call ${S.seqStep + 1}`),
        el('p', {}, `${q.nodes[cur.from].label} → ${q.nodes[cur.to].label}`),
        cur.args != null ? el('pre', { class: 'cg-answer' }, cur.args === '' ? '(no arguments)' : `(${cur.args})`) : null,
        at(cur) ? el('a', { href: at(cur), target: '_blank', rel: 'noopener noreferrer' }, `${q.nodes[cur.from].file}:${cur.line}`) : null] : null,
      el('h4', {}, `Calls (${q.steps.length})`),
      el('ol', { class: 'cg-steps' }, q.steps.map((st, i) => el('li', {}, el('button', {
        class: 'cg-item', type: 'button', 'aria-current': String(i === S.seqStep), style: `padding-left:${0.4 + (st.depth - 1) * 0.8}rem`,
        onclick: () => { stopPlay(); S.seqStep = i; if (S.mode !== 'seq') setMode('seq'); else { drawSequence(); renderPanel(); } },
      }, el('span', { class: 'cg-step-n' }, i + 1),
        el('span', { class: 'cg-step-t' }, `${short(callText(st, q.nodes[st.to].label, argsShown(i)), 70)}${st.recursive ? ' ↺' : st.repeat ? ' (again)' : ''}`))))),
    );
  }

  /* ---------- your own question: sent to the MCP tool call_sequence through the site's service ---------- */
  $('#cg-ask').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const question = $('#cg-ask-q').value.trim();
    if (!question) return;
    if (S.scope === 'all') askAll(question);
    else if (S.repo) askOwn(question, { push: true, fresh: true });
  });

  /* The live service sleeps when nobody is asking and takes about a minute to wake: say so if an answer is slow. */
  function wakingNote(status) {
    return setTimeout(() => {
      if (!status.classList.contains('is-error')) status.textContent = 'Waking up Context: the first question after a quiet spell takes a minute or two…';
    }, 4000);
  }

  /* A refused question. The live service asks for a taffeeai.com login (the website's own sign-in): link to it, and come
     back to this repo afterwards. */
  function askRefused(status, r, body, fallback) {
    if (r.status === 401 && body.login) {
      const back = `/context-graph#${encodeURIComponent(S.repo || '')}`;
      const site = location.hostname === 'taffeeai.com' ? '' : 'https://taffeeai.com';
      status.className = 'cg-ask-status is-error';
      fill(status, 'Typed questions need a free Taffee login. ',
        el('a', { href: `${site}/auth/login?returnTo=${encodeURIComponent(back)}` }, 'Log in'),
        ' — the saved questions above work without one.');
      return true;
    }
    if (!r.ok) throw new Error(body.error || (r.status === 404 ? fallback : `HTTP ${r.status}`));
    return false;
  }

  /* ---------- this repo | all repos ---------- */
  S.scope = 'repo';
  function setScope(scope) {
    S.scope = scope;
    for (const b of document.querySelectorAll('#cg-scope button')) b.setAttribute('aria-checked', String(b.dataset.scope === scope));
    $('#cg-ask-q').placeholder = scope === 'all' ? 'Search every repo by meaning…' : 'Ask your own question…';
  }
  $('#cg-scope').addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (b) setScope(b.dataset.scope); });

  /* All repos: semantic_search with no repo, through the site's service. Only matches at the commit each repo is shown
     at are kept; the best PER_REPO per repo, repos ordered by their best match, so a big repo cannot crowd out a small one. */
  const PER_REPO = 3;
  async function askAll(question) {
    const btn = $('#cg-ask button'), status = $('#cg-ask-status');
    btn.disabled = true; status.className = 'cg-ask-status'; status.textContent = 'Searching every repo…'; const waking = wakingNote(status);
    try {
      const r = await fetch('api/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'all', question }) });
      const body = await r.json().catch(() => ({}));
      if (askRefused(status, r, body, 'Searching needs the live service, which this page has not got.')) return;
      const shown = new Map(S.index.map((m) => [m.repo, m])), groups = new Map();
      let older = 0;
      for (const m of body.search.matches) {
        const at = shown.get(m.repo);
        if (!at || at.commit !== m.commit) { older++; continue; }
        if (!groups.has(m.repo)) groups.set(m.repo, { repo: m.repo, commit: at.commit, commitShort: at.commitShort, best: m.score, hits: [] });
        const g = groups.get(m.repo);
        if (g.hits.length < PER_REPO) g.hits.push(m);
      }
      S.cross = { q: question, groups: [...groups.values()].sort((a, b) => b.best - a.best), older,
                  none: S.index.filter((m) => !groups.has(m.repo)).map((m) => m.repo) };
      status.textContent = `Searched ${fmt(S.index.length)} repos in ${(body.ms / 1000).toFixed(1)} s.`;
      clearFocus();
    } catch (e) {
      status.className = 'cg-ask-status is-error'; status.textContent = e.message;
    } finally { clearTimeout(waking); btn.disabled = false; }
  }
  // A symbol from the results: open its repo if needed, then select it on the graph.
  async function openCross(repo, id) {
    if (repo !== S.repo) await loadRepo(repo);
    const n = S.byId.get(id);
    if (n) pick(n);
  }
  const isSymbol = (x) => !/\s/.test(x.label);  // a symbol, not a docstring (those are sentences)
  function panelCross() {
    const c = S.cross;
    const url = (g, m) => `https://github.com/taffee-ai/${encodeURIComponent(g.repo)}/blob/${g.commit}/${m.file.split('/').map(encodeURIComponent).join('/')}#L${m.start}-L${m.end}`;
    fill(panel,
      el('button', { class: 'cg-back', type: 'button', onclick: () => { S.cross = null; renderPanel(); } }, '← close the results'),
      el('h3', { class: 'mt-2' }, c.q),
      el('p', { class: 'cg-sub mt-1' }, `Code that reads closest to your question, in every repo: the best ${PER_REPO} per repo. `
        + 'It finds similar code in each repo, not calls from one repo to another. Click a symbol to see it on its graph.'),
      c.groups.length ? c.groups.map((g) => [
        el('h4', { class: 'cg-cross-repo' }, g.repo, el('code', {}, g.commitShort), g.repo === S.repo ? el('span', { class: 'cg-here' }, '(open now)') : null),
        g.hits.map((m) => el('div', { class: 'cg-cross-hit' },
          el('div', { class: 'cg-cross-loc' },
            el('a', { href: url(g, m), target: '_blank', rel: 'noopener noreferrer' }, `${m.file}:${m.start}-${m.end}`),
            el('span', { class: 'cg-cross-score', title: 'how close the meaning is (higher is closer)' }, m.score.toFixed(2))),
          el('div', { class: 'cg-cross-syms' }, m.symbols.some(isSymbol)
            ? m.symbols.filter(isSymbol).map((x) => el('button', { type: 'button', title: `Show ${x.label} on the ${g.repo} graph`, onclick: () => openCross(g.repo, x.id) }, x.label))
            : el('span', { class: 'cg-sub' }, 'no named symbol in this part of the file'))))])
        : el('p', { class: 'cg-sub mt-3' }, 'Nothing close was found.'),
      c.none.length && c.groups.length ? el('p', { class: 'cg-sub mt-3 text-xs' }, `Nothing close in: ${c.none.join(', ')}.`) : null,
      c.older ? el('p', { class: 'cg-sub mt-1 text-xs' }, `${c.older} match${c.older === 1 ? '' : 'es'} from older snapshots left out.`) : null,
    );
  }

  /* Ask a question of the live MCP tool, or open the answer kept for it. push: add it to the address (back and forward
     move between questions). fresh: always ask again, even when an answer is kept. */
  async function askOwn(question, { push = true, fresh = false } = {}) {
    const btn = $('#cg-ask button'), status = $('#cg-ask-status');
    $('#cg-ask-q').value = question;
    if (push) history.pushState(null, '', `${location.pathname}?ask=${encodeURIComponent(question)}#${encodeURIComponent(S.repo)}`);
    const kept = !fresh && Mine.find(S.repo, question);
    if (kept && kept.commit === S.meta.commit) { status.className = 'cg-ask-status'; status.textContent = 'Opened your kept answer.'; return openMine(kept); }
    btn.disabled = true; status.className = 'cg-ask-status'; status.textContent = 'Asking Context…'; const waking = wakingNote(status);
    try {
      const r = await fetch('api/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo: S.repo, question }) });
      const body = await r.json().catch(() => ({}));
      if (askRefused(status, r, body, 'Typed questions need the live service, which this page has not got.')) return;
      if (body.result.commit !== S.meta.commit) throw new Error('The service answered for a different commit than this graph.');
      status.textContent = `Answered by call_sequence in ${(body.ms / 1000).toFixed(1)} s.`;
      const item = Mine.add({ repo: S.repo, commit: body.result.commit, q: question, result: body.result });
      openSequence(fromMcp(body.result, question));
      S.seqItem = item.id; renderMine(item.id);
    } catch (e) {
      status.className = 'cg-ask-status is-error'; status.textContent = e.message;
    } finally { clearTimeout(waking); btn.disabled = false; }
  }

  /* ---------- your questions: kept in this browser only, and only with the visitor's consent ----------
     One small store (list, add, star, remove, forget), so keeping them per login later swaps this for API calls and
     nothing else changes. Without consent everything lives in memory and is gone when the page closes. */
  const $$ = (s) => [...document.querySelectorAll(s)];
  const Mine = (() => {
    const KEY = 'taffee-context-graph/v1', MAX_RECENT = 20, MAX_SAVED = 20;
    let d = { consent: null, items: [], tourSeen: false };
    try { const raw = localStorage.getItem(KEY); if (raw) { const x = JSON.parse(raw); if (x && x.consent === true) d = { ...d, ...x }; } } catch { /* no storage */ }
    const persist = () => {
      if (d.consent !== true) return true;
      try { localStorage.setItem(KEY, JSON.stringify(d)); return true; } catch { return false; }
    };
    const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
    // recent ones beyond the newest 20 are dropped; starred ones stay until removed
    const trim = () => {
      let unsaved = 0;
      d.items = d.items.filter((it) => it.saved || ++unsaved <= MAX_RECENT);
    };
    return {
      consent: () => d.consent,
      setConsent(yes) {
        d.consent = yes;
        if (yes) { try { if (sessionStorage.getItem(KEY + ':tour') === '1') d.tourSeen = true; } catch { /* none */ } persist(); }
        else { d.items.forEach((it) => { it.saved = false; }); try { localStorage.removeItem(KEY); } catch { /* none */ } }
      },
      items: () => d.items,
      find: (repo, q) => d.items.find((it) => it.repo === repo && same(it.q, q)),
      add({ repo, commit, q, result }) {
        const old = d.items.find((it) => it.repo === repo && same(it.q, q));
        const item = { id: old?.id || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
                       repo, commit, q, result, at: new Date().toISOString(), saved: !!old?.saved };
        d.items = [item, ...d.items.filter((it) => it !== old)];
        trim();
        persist();
        return item;
      },
      star(id, on) {
        const it = d.items.find((x) => x.id === id);
        if (!it || d.consent !== true) return 'consent';
        if (on && d.items.filter((x) => x.saved && x.repo === it.repo).length >= MAX_SAVED) return 'full';
        it.saved = on; trim();
        if (persist()) return 'ok';
        it.saved = !on; return 'space';
      },
      remove(id) { d.items = d.items.filter((x) => x.id !== id); persist(); },
      forget() { d = { consent: null, items: [], tourSeen: false }; try { localStorage.removeItem(KEY); } catch { /* none */ } },
      tourSeen() {
        if (d.consent === true) return d.tourSeen;
        try { return sessionStorage.getItem(KEY + ':tour') === '1'; } catch { return false; }
      },
      setTourSeen() {
        if (d.consent === true) { d.tourSeen = true; persist(); return; }
        try { sessionStorage.setItem(KEY + ':tour', '1'); } catch { /* none */ }
      },
    };
  })();
  S.mineTab = 'recent';

  const ago = (iso) => {
    const s = (Date.now() - Date.parse(iso)) / 1000;
    return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString();
  };
  function renderMine(flash) {
    const box = $('#cg-mine'), list = $('#cg-mine-list'), all = Mine.items(), consent = Mine.consent();
    const shown = (S.mineTab === 'saved' ? all.filter((it) => it.saved) : all).slice().reverse();   // newest at the bottom
    box.classList.toggle('is-empty', !all.length);
    box.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === S.mineTab)));
    $('#cg-mine-hint').textContent = consent === true ? 'Kept in this browser only' : consent === false ? 'For this visit only' : '';
    // asked once, after the first question; nothing is kept until the visitor says yes
    const ask = $('#cg-mine-consent');
    ask.hidden = !(all.length && consent === null);
    if (!ask.hidden) fill(ask,
      el('span', {}, 'Keep your questions in this browser? They stay on this device.'),
      el('button', { type: 'button', class: 'is-yes', onclick: () => { Mine.setConsent(true); renderMine(); } }, 'Keep them'),
      el('button', { type: 'button', onclick: () => { Mine.setConsent(false); renderMine(); } }, 'Not now'));
    if (!all.length) fill(list, el('li', { class: 'cg-mine-empty' }, 'Questions you ask show up here.'));
    else if (!shown.length) fill(list, el('li', { class: 'cg-mine-empty' },
      consent === true ? 'Star a question (☆) to keep it here.' : 'Saving needs your OK to keep questions in this browser.'));
    else fill(list, shown.map((it) => {
      const old = it.repo === S.repo && S.meta && it.commit !== S.meta.commit;
      return el('li', { class: `cg-mine-item${flash === it.id ? ' is-new' : ''}${S.seq && S.seqItem === it.id ? ' is-current' : ''}` },
        el('button', { class: 'cg-mine-open', type: 'button', onclick: () => openMine(it), title: `${it.q} (open this answer)` },
          el('span', { class: 'cg-mine-q' }, it.q),
          el('span', { class: 'cg-mine-sub' }, `${it.repo} · ${ago(it.at)}${old ? ' · older snapshot' : ''}`)),
        el('button', { class: `cg-mine-star${it.saved ? ' is-on' : ''}`, type: 'button', 'aria-pressed': String(it.saved),
          title: it.saved ? 'Saved: click to unsave' : 'Save this question', onclick: () => starMine(it) }, it.saved ? '★' : '☆'),
        el('button', { class: 'cg-mine-x', type: 'button', title: 'Remove', 'aria-label': `Remove “${it.q}”`,
          onclick: () => { Mine.remove(it.id); renderMine(); } }, '×'));
    }));
    list.scrollTop = list.scrollHeight;
    fill($('#cg-mine-foot'), consent === true && all.length
      ? el('button', { type: 'button', onclick: () => {
          if (confirm('Forget all your questions and stop keeping them in this browser?')) { Mine.forget(); renderMine(); }
        } }, 'Forget all')
      : null);
  }
  function starMine(it) {
    const r = Mine.star(it.id, !it.saved);
    renderMine();
    if (r === 'consent') {  // saving needs consent: show the question again, and draw the eye to it
      const ask = $('#cg-mine-consent');
      if (Mine.consent() === false) { Mine.setConsent(null); renderMine(); }
      ask.classList.remove('is-nudge'); void ask.offsetWidth; ask.classList.add('is-nudge');
    } else if (r === 'full') $('#cg-mine-hint').textContent = 'At most 20 saved per repository';
    else if (r === 'space') $('#cg-mine-hint').textContent = 'This browser has no room left for saved questions';
  }
  $$('#cg-mine [data-tab]').forEach((b) => b.addEventListener('click', () => { S.mineTab = b.dataset.tab; renderMine(); }));

  // A kept answer opens as it was answered. One from an older snapshot is asked again, since the graph has moved on.
  async function openMine(it) {
    if (it.repo !== S.repo) await loadRepo(it.repo);
    if (it.commit !== S.meta.commit) {
      const status = $('#cg-ask-status');
      status.className = 'cg-ask-status'; status.textContent = 'That answer is from an older snapshot: asking again.';
      return askOwn(it.q, { push: true, fresh: true });
    }
    if (new URLSearchParams(location.search).get('ask') !== it.q)
      history.pushState(null, '', `${location.pathname}?ask=${encodeURIComponent(it.q)}#${encodeURIComponent(it.repo)}`);
    $('#cg-ask-q').value = it.q;
    openSequence(fromMcp(it.result, it.q));
    S.seqItem = it.id; renderMine();
  }
  // back and forward move between your questions
  window.addEventListener('popstate', async () => {
    const want = decodeURIComponent(location.hash.slice(1));
    if (want && want !== S.repo && S.index.some((m) => m.repo === want)) await loadRepo(want);
    const q = new URLSearchParams(location.search).get('ask');
    if (q) return askOwn(q, { push: false });
    if (S.mode === 'seq') {
      stopPlay();
      const from = S.seqFrom;
      S.seq = null; S.seqStep = -1; S.seqFrom = null; S.seqMark = null;
      if (from) { S.focus = from.focus; S.sel = from.sel; renderTree(); renderQuestions(); renderFocus(); }
      setMode('graph'); renderMine();
    }
  });

  /* ---------- how to read this: a key for the view on screen, and the tour ---------- */
  function renderKey() {
    const key = $('#cg-key'), seq = S.mode === 'seq';
    const row = (sw, text) => el('li', {}, el('span', { class: 'cg-key-sw' }, sw), el('span', {}, text));
    const dot = (size, col) => el('span', { class: 'cg-key-dot', style: `width:${size}px;height:${size}px;background:${col}` });
    const line = (col, dash) => el('span', { class: 'cg-key-line', style: `border-top:2px ${dash ? 'dashed' : 'solid'} ${col}` });
    const tag = (t) => el('span', { class: 'cg-key-box' }, t);
    fill(key,
      el('div', { class: 'cg-key-head' }, el('strong', {}, seq ? 'Reading a sequence diagram' : 'Reading the graph'),
        el('button', { type: 'button', class: 'cg-key-x', 'aria-label': 'Close', onclick: () => toggleKey(false) }, '×')),
      seq ? el('ul', {},
        row(tag('file'), 'Each column is a file, or a class for its methods.'),
        row(line('#a78bfa'), 'Each row is one call, top to bottom in the order it sits in the source.'),
        row([line('#f6a37c'), line('#7cc4b4')], 'Colour shows depth: the first function’s calls, then the calls those make.'),
        row(line('#cdbfe3', true), 'Dashed: a call already shown above (not expanded again), or recursion.'),
        row(tag('( )'), 'The arguments as written: per call, or all at once in the bar below.'),
        row(el('span', { class: 'cg-key-arrow' }, '▶'), 'Where you are. Click a row, or step with ◀ ▶ and Play.'))
      : el('ul', {},
        row([dot(7, '#a78bfa'), dot(13, '#a78bfa')], 'A dot is a function, class or file. Bigger: more connections.'),
        row([dot(9, '#f6a37c'), dot(9, '#7cc4b4'), dot(9, '#a78bfa')], 'Colour is a community: code that works together.'),
        row(line('#a78bfa'), 'A line is a link: calls, imports, contains. In an answer, arrows point from caller to callee, and the key at the bottom names each kind.'),
        row(dot(9, 'rgba(170,156,200,0.55)'), 'Faded: not part of what you picked.'),
        row(tag('click'), 'Click any dot for its details, callers and calls.')),
      el('p', { class: 'cg-key-how' }, seq ? 'Scroll to move · Ctrl/⌘ + scroll to zoom · drag to pan' : 'Scroll to zoom · drag to pan · Esc to step back'),
      el('p', { class: 'cg-key-limit' }, 'Built from the source at one commit, not from a recorded run: calls decided at run time, and calls made from nested functions, can be missing.'),
      el('button', { type: 'button', class: 'cg-key-tour', onclick: () => { toggleKey(false); startTour(); } }, 'Take the tour'));
  }
  function toggleKey(open) {
    $('#cg-key').hidden = !open; $('#cg-help').setAttribute('aria-expanded', String(open));
    if (open) renderKey();
  }
  $('#cg-help').addEventListener('click', () => toggleKey($('#cg-key').hidden));

  // The tour uses one real question whose answer, node and diagram read well, and a typed question that was checked.
  const TOUR_REPO = 'taffee-orchestrator', TOUR_Q = 'destination that isn', TOUR_NODE = '.is_allowed()';
  const TOUR_ASK = 'How is a work request planned onto workers?';
  const tourQ = () => (S.qs?.questions || []).findIndex((q) => q.q.includes(TOUR_Q));
  const tourNode = () => S.nodes.find((n) => n.label === TOUR_NODE && S.focus?.ids?.has(n.id));
  async function tourStart() { await loadRepo(TOUR_REPO); if (S.mode === 'seq') closeSequence(true); if (S.focus) clearFocus(); }
  async function tourAnswer() {
    await loadRepo(TOUR_REPO);
    if (S.mode === 'seq') closeSequence(true);
    const i = tourQ();
    if (i >= 0 && !(S.focus?.kind === 'answer' && S.focus.i === i)) ask(i);
    if (S.sel) select(null);
  }
  const TOUR = [
    { title: 'A one-minute tour', run: tourStart,
      text: 'This page shows Taffee’s code as a graph, built by Context. The tour follows one real question: what stops an agent calling a place it is not allowed to.' },
    { at: '#cg-repo-btn', title: 'Pick a repository', run: tourStart,
      text: 'Click here to search and switch repositories. Each one is graphed at one exact commit. Every dot is a function, class or file; every line is how two of them connect.' },
    { at: () => $$('#cg-questions .cg-q')[tourQ()], title: 'Ask it a question', run: tourStart,
      text: 'These questions were asked of the same tools an AI agent uses. The grey line under each says what kind of answer it is.' },
    { at: '#cg-stage', title: 'The answer, as a graph', run: tourAnswer,
      text: 'The graph narrows to the answer: EgressGate and everything connected to it. Arrows point from caller to callee; the key at the bottom names each kind of line.' },
    { at: () => $$('#cg-panel .cg-item').find((b) => b.textContent.startsWith(TOUR_NODE)) || $('#cg-panel'), title: 'Every dot can be clicked', place: 'left',
      run: async () => { await tourAnswer(); const n = tourNode(); if (n) select(n); },
      text: 'Here is .is_allowed(): where it is, who calls it and what it calls. Click any dot on the graph, or a name in a list like this one.' },
    { at: '#cg-viewswitch', title: 'The same answer, as calls in order',
      run: async () => {
        await tourAnswer();
        const n = tourNode(), q = S.qs.questions[tourQ()];
        if (n) select(n);
        if (q?.sequence) openSequence(fromMcp(q.sequence, q.q), n);
      },
      text: 'The sequence diagram shows the calls one after another. The arrow marks where .is_allowed() fits, and the panel says who calls it, when, and with what.' },
    { at: '#cg-ask', title: 'Ask your own',
      run: async () => { await tourStart(); $('#cg-ask-q').value = TOUR_ASK; },
      text: `Type a question in your own words, like the one filled in for you, and press Ask. The live tools answer with a sequence diagram.` },
    { at: '#cg-mine', title: 'Your questions', run: async () => {},
      text: 'What you ask shows up here. ☆ saves one, × removes it. They are kept in this browser only, and only if you say yes.' },
    { at: '#cg-help', title: 'Any time', place: 'left', run: async () => {},
      text: 'The ? opens a short key for the view you are on, and this tour.' },
  ];
  let tourAt = -1, tourOffer = false;
  const tourBox = el('div', { class: 'cg-tour', hidden: '' },
    el('div', { class: 'cg-tour-ring' }), el('div', { class: 'cg-tour-card', role: 'dialog', 'aria-label': 'Tour' }));
  document.body.append(tourBox);
  function offerTour() {   // once per browser (per visit without consent): a card, not a forced walk-through
    if (Mine.tourSeen()) return;
    Mine.setTourSeen();
    tourAt = 0; tourOffer = true; showTourStep();
  }
  function startTour() { Mine.setTourSeen(); tourAt = 0; tourOffer = false; showTourStep(); }
  function endTour() { tourAt = -1; tourBox.hidden = true; }
  async function showTourStep() {
    const step = TOUR[tourAt], last = tourAt === TOUR.length - 1, at = tourAt;
    tourBox.hidden = false;
    if (!tourOffer) await step.run();   // the offer changes nothing on the page until the visitor says yes
    if (at !== tourAt) return;   // moved on while this step was loading
    const card = tourBox.querySelector('.cg-tour-card');
    const next = () => { if (last) endTour(); else { tourOffer = false; tourAt++; showTourStep(); } };
    fill(card,
      tourAt ? el('p', { class: 'cg-tour-n' }, `${tourAt} of ${TOUR.length - 1}`) : null,
      el('h3', {}, step.title), el('p', {}, step.text),
      el('div', { class: 'cg-tour-btns' },
        last ? null : el('button', { type: 'button', class: 'cg-tour-skip', onclick: endTour }, tourOffer ? 'Not now' : 'Skip'),
        tourAt > 1 ? el('button', { type: 'button', onclick: () => { tourAt--; showTourStep(); } }, 'Back') : null,
        el('button', { type: 'button', class: 'is-next', onclick: next }, tourOffer ? 'Take the tour' : last ? 'Done' : 'Next')));
    requestAnimationFrame(placeTour);
    card.querySelector('.is-next').focus({ preventScroll: true });
  }
  function placeTour() {
    if (tourAt < 0) return;
    const step = TOUR[tourAt], card = tourBox.querySelector('.cg-tour-card'), ring = tourBox.querySelector('.cg-tour-ring');
    const target = typeof step.at === 'function' ? step.at() : step.at ? $(step.at) : null;
    tourBox.classList.toggle('is-centre', !target);
    if (!target) {
      ring.hidden = true;
      card.style.left = `${(innerWidth - card.offsetWidth) / 2}px`;
      card.style.top = `${Math.max(16, (innerHeight - card.offsetHeight) / 2)}px`;
      return;
    }
    const r0 = target.getBoundingClientRect();
    if (r0.top < 8 || r0.bottom > innerHeight - 8) target.scrollIntoView({ block: r0.height > innerHeight * 0.7 ? 'start' : 'center' });
    const r = target.getBoundingClientRect(), pad = 6;
    ring.hidden = false;
    Object.assign(ring.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + 2 * pad}px`, height: `${r.height + 2 * pad}px` });
    const cw = card.offsetWidth, ch = card.offsetHeight, gap = 14;
    let x, y;
    if (r.height > innerHeight * 0.5 && r.width > innerWidth * 0.3) { x = r.left + 16; y = r.bottom - ch - 16; }   // the graph: inside it
    else if (step.place === 'left' && r.left - cw - gap > 8) { x = r.left - cw - gap; y = r.top; }
    else if (r.right + cw + gap < innerWidth - 8) { x = r.right + gap; y = r.top; }
    else if (r.bottom + ch + gap < innerHeight - 8) { x = r.left; y = r.bottom + gap; }
    else { x = r.left; y = r.top - ch - gap; }
    card.style.left = `${Math.max(8, Math.min(innerWidth - cw - 8, x))}px`;
    card.style.top = `${Math.max(8, Math.min(innerHeight - ch - 8, y))}px`;
  }
  window.addEventListener('resize', placeTour);
  window.addEventListener('scroll', placeTour, { passive: true });
  window.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && tourAt >= 0) { ev.stopImmediatePropagation(); endTour(); } }, true);

  /* ---------- details panel ---------- */
  function item(n, extra) {
    return el('li', {}, el('button', { class: 'cg-item', type: 'button', onclick: () => pick(n) },
      el('span', { class: 'cg-dot', style: `background:${n.c}` }), n.label, el('span', { class: 'cg-n' }, extra ?? n.degree)));
  }
  function listOf(title, nodes, limit) {
    if (!nodes.length) return null;
    return [el('h4', {}, `${title} (${fmt(nodes.length)})`), el('ul', {}, nodes.slice(0, limit).map((n) => item(n))),
            nodes.length > limit ? el('p', { class: 'cg-sub mt-1 text-xs' }, `and ${fmt(nodes.length - limit)} more`) : null];
  }
  function githubUrl(n) {
    if (!n.file) return null;
    return `https://github.com/taffee-ai/${encodeURIComponent(S.repo)}/blob/${S.meta.commit}/${n.file.split('/').map(encodeURIComponent).join('/')}${n.line ? '#L' + n.line : ''}`;
  }

  function renderPanel() {
    if (!S.meta) return;
    renderSwitch();
    if (S.sel) return panelNode(S.sel);
    if (S.focus?.kind === 'seq' && S.seq) return panelSequence();
    if (S.focus?.kind === 'answer') return panelAnswer(S.qs.questions[S.focus.i]);
    if (S.cross && !S.focus) return panelCross();
    const vis = (list) => list.filter(visible);
    const inF = S.focus ? S.nodes.filter((n) => visible(n) && inFocus(n)).sort((a, b) => b.degree - a.degree) : null;
    const comms = [...S.comms.values()].sort((a, b) => b.size - a.size).slice(0, 10);
    fill(panel,
      el('h3', {}, S.focus?.kind === 'folder' ? (S.focus.path || '(top level)') : S.repo),
      S.focus ? el('button', { class: 'cg-back mt-1', type: 'button', onclick: clearFocus }, `← all of ${S.repo}`)
        : el('p', { class: 'cg-sub mt-1' }, S.qs?.about || 'Click a node, search for a symbol, or pick a folder or a question on the left.'),
      inF ? listOf('Most connected here', inF, 15) : listOf('Most connected', vis(S.god), 10),
      S.focus ? null : [el('h4', {}, `Largest communities (${fmt(S.comms.size)})`),
        el('ul', {}, comms.map((c) => el('li', {}, el('button', {
          class: 'cg-item', type: 'button', 'aria-pressed': String(S.focus?.kind === 'comm' && S.focus.id === c.id),
          onclick: () => { S.focus = { kind: 'comm', id: c.id }; S.sel = null; renderTree(); renderQuestions(); renderPanel(); renderFocus();
                           fitTo(S.nodes.filter((n) => visible(n) && inFocus(n))); },
        }, el('span', { class: 'cg-dot', style: `background:${colour(c.id)}` }), c.name, el('span', { class: 'cg-n' }, fmt(c.size))))))],
    );
  }

  function panelAnswer(q) {
    const hit = S.nodes.filter((n) => S.focus.ids.has(n.id)).sort((a, b) => b.degree - a.degree);
    const args = Object.entries(q.args).map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v) : v}`).join(', ');
    fill(panel,
      el('button', { class: 'cg-back', type: 'button', onclick: clearFocus }, `← ${S.repo}`),
      el('h3', { class: 'mt-2' }, q.q),
      el('p', { class: 'cg-sub mt-1' }, q.shows),
      el('span', { class: 'cg-tool' }, `${q.tool}(${args})`),
      !q.sequence && q.noSequence ? el('p', { class: 'cg-sub mt-3 text-xs' }, `No sequence diagram: ${q.noSequence}`) : null,
      el('h4', {}, 'Answer, as the tool returned it'),
      el('pre', { class: 'cg-answer' }, q.answer),
      listOf('Nodes in this answer', hit, 25),
    );
  }

  function panelNode(n) {
    const out = S.out.get(n.id) || [], inn = S.inn.get(n.id) || [];
    const byRel = (list, rel, side) => list.filter((e) => e.rel === rel).map((e) => e[side]).filter(shown);
    const calls = byRel(out, 'calls', 'b'), callers = byRel(inn, 'calls', 'a');
    const others = [...out.filter((e) => e.rel !== 'calls').map((e) => e.b), ...inn.filter((e) => e.rel !== 'calls').map((e) => e.a)].filter(shown);
    const comm = S.comms.get(n.community);
    const url = githubUrl(n);
    fill(panel,
      el('button', { class: 'cg-back', type: 'button', onclick: () => select(null) }, S.focus?.kind === 'answer' ? '← back to the answer' : S.cross ? '← back to the results' : `← ${S.repo}`),
      el('h3', { class: 'mt-2' }, n.label),
      el('dl', { class: 'cg-kv' },
        el('dt', {}, 'Kind'), el('dd', {}, n.kind || '—'),
        el('dt', {}, 'Where'), el('dd', {}, url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, `${n.file}${n.line ? ':' + n.line : ''}`) : '—'),
        el('dt', {}, 'Community'), el('dd', {}, comm ? `${comm.name} (${fmt(comm.size)})` : '—'),
        el('dt', {}, 'Connections'), el('dd', {}, fmt(n.degree)),
      ),
      ownSequence(n) ? el('button', { class: 'cg-seq-link', type: 'button', onclick: () => openSequence(ownSequence(n)) },
        'See the calls this makes →') : null,
      listOf('Called by', callers, 15),
      listOf('Calls', calls, 15),
      listOf('Other connections', others, 15),
      (!S.hideTests && !S.hideNotes) ? null : el('p', { class: 'cg-sub mt-4 text-xs' }, 'Hidden tests and docstrings are left out of these lists.'),
    );
  }

  function renderMeta() {
    const m = S.meta;
    const tests = S.nodes.filter((n) => n.test).length, notes = S.nodes.filter((n) => n.note).length;
    fill($('#cg-tests .cg-switch-label'), 'Tests', el('span', { class: 'cg-cnt' }, fmt(tests)));
    fill($('#cg-notes .cg-switch-label'), 'Docstrings', el('span', { class: 'cg-cnt' }, fmt(notes)));
  }

  function renderShown() {
    const n = S.nodes.filter(visible).length;
    $('#cg-shown').textContent = S.nodes.length ? `${fmt(n)} of ${fmt(S.nodes.length)} nodes shown` : '';
  }

  /* ---------- controls ---------- */
  function sw(btn, key) {  // switch on = shown
    btn.addEventListener('click', () => {
      S[key] = !S[key]; btn.setAttribute('aria-checked', String(!S[key]));
      if (S.sel && !visible(S.sel)) S.sel = null;
      renderPanel(); renderFocus(); draw();
    });
  }
  sw($('#cg-tests'), 'hideTests');
  sw($('#cg-notes'), 'hideNotes');
  $('#cg-reset').addEventListener('click', () => { S.sel = null; S.focus = null; renderTree(); renderQuestions(); renderPanel(); renderFocus(); fit(); });

  const search = $('#cg-search'), results = $('#cg-results');
  let hits = [], active = 0;
  function showResults() {
    const q = search.value.trim().toLowerCase();
    if (q.length < 2) { results.hidden = true; return; }
    hits = S.nodes.filter((n) => n.kind !== 'rationale' && n.label.toLowerCase().includes(q))
      .sort((a, b) => (b.label.toLowerCase().startsWith(q) - a.label.toLowerCase().startsWith(q)) || b.degree - a.degree)
      .slice(0, 10);
    active = 0;
    fill(results, hits.length ? hits.map((n, i) => el('li', {}, el('button', {
      type: 'button', class: i === active ? 'is-active' : '', onmousedown: (ev) => { ev.preventDefault(); pick(n); },
    }, el('span', { class: 'cg-dot', style: `background:${n.c}` }), n.label, el('span', { class: 'cg-file' }, n.file || n.kind))))
      : el('li', { class: 'px-3 py-2 text-sm text-tmuted' }, 'No matching symbol'));
    results.hidden = false;
  }
  function pick(n) {
    results.hidden = true; search.value = n.label;
    if (!shown(n)) {  // reveal what was hidden so the pick can be shown
      if (n.test) { S.hideTests = false; $('#cg-tests').setAttribute('aria-checked', 'true'); }
      if (n.note) { S.hideNotes = false; $('#cg-notes').setAttribute('aria-checked', 'true'); }
    }
    select(n, true);
  }
  search.addEventListener('input', showResults);
  search.addEventListener('focus', showResults);
  search.addEventListener('blur', () => { results.hidden = true; });
  search.addEventListener('keydown', (ev) => {
    if (results.hidden || !hits.length) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault(); active = (active + (ev.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length;
      [...results.querySelectorAll('button')].forEach((b, i) => b.classList.toggle('is-active', i === active));
    } else if (ev.key === 'Enter') { ev.preventDefault(); pick(hits[active]); }
    else if (ev.key === 'Escape') results.hidden = true;
  });

  window.addEventListener('resize', resize);
  resize();
  init();
})();
