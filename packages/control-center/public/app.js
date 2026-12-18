/**
 * Zettel-Gres Control Center (utilitarian rebuild, ADR-0005).
 * Talks only to the REST API: /api/v1/* (SME surface), /v1/memories/* (ingest and
 * recall) and /healthz. All API text is untrusted and is escaped before it is rendered.
 */

const ROUTES = {
  overview: "overview",
  ask: "ask",
  memory: "radar",
  review: "escalations",
  wiki: "wiki",
  cleanup: "compaction",
  kpis: "metrics",
  morning: "morning",
  audit: "audit",
  channels: "simulator",
  setup: "setup",
  interview: "interview",
  account: "account",
  settings: "settings",
};
const RING_NAME = { core: "Core", active: "Connective", perimeter: "Exterior" };

const state = {
  baseUrl: sessionStorage.getItem("zg_api_base") || "",
  token: sessionStorage.getItem("zg_api_token") || "",
  tenantId: sessionStorage.getItem("zg_tenant_id") || "",
  authConfig: null,
  me: null,
  health: null,
  graph: null,
  selected: null,
  escalations: [],
  compaction: undefined,
  metrics: null,
  timeframe: "7d",
  wiki: [],
  simFeed: [],
  reviewer: sessionStorage.getItem("zg_reviewer") || "",
  wizStep: 1,
  wizPopTab: "documents",
  wizAdded: [],
  interviewGaps: null,
  interviewSessions: [],
  interviewSession: null,
  interviewMessages: [],
  interviewProposals: [],
  profile: null,
  secrets: [],
  secretsEncConfigured: false,
  teacher: null,
  escalation: null,
  shadowReport: null,
  projections: [],
  projectionHeld: [],
  projectionsAvailable: true,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

function esc(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtDate(iso) {
  if (!iso) return "–";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function ago(iso) {
  if (!iso) return "never";
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (m < 60) return `${m} min ago`;
  if (m < 2880) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}

const pct = (x) => `${Math.round((x || 0) * 1000) / 10}%`;

function table(el, head, rows, empty = "Nothing here yet.") {
  const th = head
    .map((h) =>
      typeof h === "string" ? `<th>${esc(h)}</th>` : `<th class="${h.cls}">${esc(h.t)}</th>`,
    )
    .join("");
  const body = rows.length
    ? rows.join("")
    : `<tr class="empty"><td colspan="${head.length}">${esc(empty)}</td></tr>`;
  el.innerHTML = `<thead><tr>${th}</tr></thead><tbody>${body}</tbody>`;
  // Column names on each cell, for tables that turn into cards on phones (UX-23).
  if (el.classList.contains("cards")) {
    const names = head.map((h) => (typeof h === "string" ? h : h.t));
    for (const tr of el.tBodies[0].rows)
      if (!tr.classList.contains("empty"))
        [...tr.cells].forEach((td, i) => {
          td.dataset.label = names[i] || "";
        });
  }
}

const ringPill = (tier) => `<span class="pill ${esc(tier)}">${esc(RING_NAME[tier] || tier)}</span>`;
/**
 * Tag pills with readable names (UX-13). Tables show topic tags only; the inspector
 * (`all`) also shows source tags such as platform:slack, muted. Raw tag in the tooltip.
 */
const tagPills = (tags, all = false) =>
  (tags || [])
    .filter((t) => all || !window.ZgTags.isSystem(t))
    .map((t) => {
      const label = window.ZgTags.label(t);
      // Cut from the middle: long tags share a prefix and differ at the end.
      const short = label.length > 28 ? `${label.slice(0, 9)}…${label.slice(-18)}` : label;
      return `<span class="pill tag${window.ZgTags.isSystem(t) ? " sys" : ""}" title="${esc(t)}">${esc(short)}</span>`;
    })
    .join("");
const citeBtn = (id, label) =>
  `<button type="button" class="cite" data-node="${esc(id)}">${esc(label || id.slice(0, 8))}</button>`;

let toastTimer = null;
function toast(msg, kind = "ok") {
  const el = $("toast");
  el.textContent = msg;
  el.className = `toast ${kind === "err" ? "err" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 4000);
}

function isSafeUrl(url) {
  const t = url.trim().toLowerCase();
  return t.startsWith("https://") || t.startsWith("http://") || t.startsWith("#");
}

function inline(escaped) {
  let out = escaped.replace(/\[node:`([0-9a-f-]{36})`\]/gi, (_m, id) =>
    citeBtn(id, `node:${id.slice(0, 8)}`),
  );
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label, url) =>
    isSafeUrl(url)
      ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label,
  );
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
}

/** Small Markdown subset: headings, lists, code fences, quotes, rules, paragraphs. */
function markdown(md) {
  const html = [];
  let code = null;
  let list = null;
  const close = () => {
    if (list) html.push(`</${list}>`);
    list = null;
  };
  for (const raw of String(md || "")
    .replace(/\r\n/g, "\n")
    .split("\n")) {
    if (raw.trimStart().startsWith("```")) {
      close();
      if (code === null) code = [];
      else {
        html.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
        code = null;
      }
      continue;
    }
    if (code !== null) {
      code.push(raw);
      continue;
    }
    const line = raw.trim();
    const head = /^(#{1,4})\s+(.+)$/.exec(line);
    const item = /^(?:([-*])|\d+\.)\s+(.+)$/.exec(line);
    if (!line) close();
    else if (/^---+$/.test(line)) {
      close();
      html.push("<hr />");
    } else if (head) {
      const m = head;
      close();
      html.push(`<h${m[1].length}>${inline(esc(m[2]))}</h${m[1].length}>`);
    } else if (line.startsWith("> ")) {
      close();
      html.push(`<blockquote>${inline(esc(line.slice(2)))}</blockquote>`);
    } else if (item) {
      const m = item;
      const kind = m[1] ? "ul" : "ol";
      if (list !== kind) {
        close();
        html.push(`<${kind}>`);
        list = kind;
      }
      html.push(`<li>${inline(esc(m[2]))}</li>`);
    } else {
      close();
      html.push(`<p>${inline(esc(line))}</p>`);
    }
  }
  if (code !== null) html.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
  close();
  return html.join("\n");
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

function apiUrl(path) {
  return `${state.baseUrl.replace(/\/+$/, "")}${path}`;
}

function apiHeaders(json) {
  const h = { accept: "application/json" };
  if (json) h["content-type"] = "application/json";
  if (state.token) h.authorization = `Bearer ${state.token}`;
  if (state.tenantId) h["x-tenant-id"] = state.tenantId;
  return h;
}

async function api(method, path, body) {
  const res = await fetch(apiUrl(path), {
    method,
    headers: apiHeaders(body !== undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  $("auth-banner").classList.toggle("hidden", res.status !== 401);
  if (!res.ok) {
    const err = new Error(data?.message || data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function checkHealth() {
  const el = $("conn");
  try {
    state.health = await api("GET", "/healthz");
    const stub = isStub(state.health);
    el.className = `conn up`;
    el.textContent = state.health.read_only
      ? "Public demo · read-only"
      : stub
        ? "API online · placeholder models"
        : "API online";
    el.title = `embedder ${state.health.embedder}, chat ${state.health.chat}`;
  } catch {
    state.health = null;
    el.className = "conn down";
    el.textContent = "API unreachable";
  }
  $("demo-banner").classList.toggle("hidden", !isReadOnly());
  applyReadOnly();
  return state.health;
}

const isReadOnly = () => !!state.health?.read_only;

const RO_HINT = "Read-only demo. Build your own to try this.";
/** Attributes for a write control: disabled with a hint on the read-only demo. */
const ro = () => (isReadOnly() ? ` disabled title="${RO_HINT}"` : "");
/** Hint shown next to disabled write controls on the read-only demo. */
const roHint = () => (isReadOnly() ? `<span class="muted small">${RO_HINT}</span>` : "");

/** Static write controls (marked data-write in app.html) follow the read-only flag. */
function applyReadOnly() {
  const on = isReadOnly();
  for (const el of document.querySelectorAll("[data-write]")) {
    el.disabled = on;
    if (on) el.title = RO_HINT;
    else el.removeAttribute("title");
  }
  for (const el of document.querySelectorAll(".ro-hint")) el.classList.toggle("hidden", !on);
  for (const el of document.querySelectorAll(".demo-hint")) el.classList.toggle("hidden", !on);
}

/** False (and says why) when the connected server is the read-only demo. */
function writable() {
  if (!isReadOnly()) return true;
  toast("The public demo is read-only. Connect your own server under Setup to do this.", "err");
  return false;
}

const isStub = (h) => !!h && (/^stub/.test(h.embedder) || /^stub/.test(h.chat));

/** "#review?item=x" -> ["review", URLSearchParams{item: x}]. */
function hashParts() {
  const h = location.hash.replace(/^#/, "");
  const i = h.indexOf("?");
  return i < 0 ? [h, new URLSearchParams()] : [h.slice(0, i), new URLSearchParams(h.slice(i + 1))];
}

// ---------------------------------------------------------------------------
// Demo sandbox (UX-14): on the read-only demo, approving a queued question is
// simulated in this browser tab. The answer becomes a locked note in Memory and
// Ask answers from it, as a real server would. Nothing is sent to the server.
// ---------------------------------------------------------------------------

const SANDBOX_KEY = "zg_demo_sandbox";
const stored = (key, fallback) => {
  try {
    return JSON.parse(sessionStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
};
const sandbox = {
  /** Approve/reject decisions on queued questions. */
  list: stored(SANDBOX_KEY, []),
  /** UX-25: questions sent from Channels that went to the queue, shaped like escalations. */
  queued: stored(`${SANDBOX_KEY}_queued`, []),
  /** UX-25: the last simulated clean-up run, shaped like /api/v1/compaction/latest. */
  cleanup: stored(`${SANDBOX_KEY}_cleanup`, null),
  save() {
    sessionStorage.setItem(SANDBOX_KEY, JSON.stringify(this.list));
    sessionStorage.setItem(`${SANDBOX_KEY}_queued`, JSON.stringify(this.queued));
    sessionStorage.setItem(`${SANDBOX_KEY}_cleanup`, JSON.stringify(this.cleanup));
  },
  get: (id) => sandbox.list.find((x) => x.escalation_id === id),
  approved: () => sandbox.list.filter((x) => x.action === "approve"),
  reset() {
    this.list = [];
    this.queued = [];
    this.cleanup = null;
    this.save();
  },
};

/** Sample answers for the demo's pending questions, so a visitor need not invent one. */
const SAMPLE_ANSWERS = {
  "do we offer a discount for schools and universities":
    "Yes. Accredited schools and universities get 20 percent off annual plans. Support applies it after checking the school's email domain.",
  "can a customer move their workspace from the eu region to the us region":
    "Yes, on request from the workspace owner. Engineering moves it during a weekend maintenance window; support must confirm the request in writing first.",
  "what happens to shared links when a workspace owner leaves their company":
    "Shared links keep working until an admin transfers ownership. If no admin acts within 30 days, the links expire.",
};

/** The sandbox's locked notes, shaped like /api/v1/memory/graph nodes. */
function sandboxNodes() {
  return sandbox.approved().map((x) => ({
    id: x.note_id,
    title: x.answer,
    content: x.answer,
    ring_tier: "core",
    mutability: "immutable",
    effective_tier: 1,
    tags: x.tags || [],
    touch_count: 0,
    mention_count: 0,
    created_at: x.at,
    last_touched_at: x.at,
    created_by_role: "founder",
    sandbox: true,
  }));
}

/** Adds the sandbox's notes (and a link to the note each one nearly matched) to a graph. */
function withSandbox(g, tiers) {
  if (!isReadOnly() || !g || (tiers?.length && !tiers.includes("core"))) return g;
  const have = new Set(g.nodes.map((n) => n.id));
  const extra = sandboxNodes().filter((n) => !have.has(n.id));
  if (!extra.length) return g;
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const edges = [];
  for (const x of sandbox.approved()) {
    const near = x.candidate && byId.get(x.candidate);
    if (!near) continue;
    edges.push({
      id: `${x.note_id}-e`,
      source_node_id: x.note_id,
      target_node_id: near.id,
      relation_type: "topical_association",
      hebbian_weight: 0.5,
    });
  }
  return {
    ...g,
    nodes: [...extra, ...g.nodes],
    edges: [...g.edges, ...edges],
    rings: { ...g.rings, core: g.rings.core + extra.length },
  };
}

const STOP = new Set(
  "the a an and or of to for in on at is are do does we our can i you it be with from what who how when where which".split(
    " ",
  ),
);
const words = (q) =>
  norm(q)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2 && !STOP.has(w));

/** The approved sandbox answer this question asks about, if any. */
function sandboxMatch(question) {
  const want = new Set(words(question));
  let best = null;
  let bestScore = 0;
  for (const x of sandbox.approved()) {
    const have = words(x.question);
    if (!have.length) continue;
    const score = have.filter((w) => want.has(w)).length / have.length;
    if (score > bestScore) [best, bestScore] = [x, score];
  }
  return bestScore >= 0.6 ? best : null;
}

async function loadGraph(limit) {
  const tiers = [...document.querySelectorAll(".ring-f:checked")].map((el) => el.value);
  const params = new URLSearchParams({ limit: String(limit || $("mem-limit").value) });
  if (tiers.length > 0 && tiers.length < 3) params.set("tier", tiers.join(","));
  state.graph = withSandbox(await api("GET", `/api/v1/memory/graph?${params}`), tiers);
  return state.graph;
}

async function loadEscalations(status = "pending") {
  const params = new URLSearchParams({ limit: "50" });
  if (status) params.set("status", status);
  const data = await api("GET", `/api/v1/escalations?${params}`);
  let list = data.escalations || [];
  if (isReadOnly() && (sandbox.list.length || sandbox.queued.length)) {
    // Questions sent from Channels in this tab join the queue (UX-25)...
    if (!status || status === "pending")
      list = [...sandbox.queued.filter((e) => !sandbox.get(e.id)), ...list];
    // ...and sandbox decisions move items out of Pending and into their new status.
    list = list.filter((e) => !sandbox.get(e.id));
    const done = sandbox.list
      .map((x) => ({
        ...x.escalation,
        status: x.action === "approve" ? "approved" : "rejected",
        founder_response: x.action === "approve" ? x.answer : null,
        locked_note_id: x.action === "approve" ? x.note_id : null,
        sandbox: true,
      }))
      .filter((e) => !status || e.status === status);
    list = [...done, ...list];
  }
  if (status === "pending") setPendingBadge(list.length);
  return list;
}

function setPendingBadge(n) {
  const b = $("nav-pending");
  b.textContent = String(n);
  b.classList.toggle("hidden", !n);
  const m = $("menu-pending");
  m.textContent = String(n);
  m.classList.toggle("hidden", !n);
}

async function loadCompaction() {
  if (isReadOnly() && sandbox.cleanup) {
    state.compaction = sandbox.cleanup;
    return state.compaction;
  }
  try {
    state.compaction = await api("GET", "/api/v1/compaction/latest");
  } catch (err) {
    if (err.status === 404) state.compaction = null;
    else throw err;
  }
  return state.compaction;
}

// ---------------------------------------------------------------------------
// Orbs
// ---------------------------------------------------------------------------

const orbs = {};
function orb(id) {
  if (!orbs[id]) {
    orbs[id] = new window.MemoryOrb($(id), {
      tip: $("tip"),
      onSelect: (nodeId) => {
        if (id === "orb-overview") location.hash = "#memory";
        selectNode(nodeId);
      },
      // Focus changed from the canvas (rim click, close button, Escape).
      onFocus: () => {
        if (id !== "orb-memory") return;
        renderSectors(orbs[id]);
        renderMemoryTable();
      },
    });
  }
  return orbs[id];
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

// CC-6 follow-up (c): one-line "last night" summary linking to #morning.
// Hidden when the server has no Morning diff API (before CC-6) or no runs.
function renderLastNight(el, d) {
  if (!el) return;
  const t = d?.totals;
  if (!t || !t.runs) {
    el.classList.add("hidden");
    return;
  }
  const moved =
    (t.exterior_to_connective || 0) + (t.connective_to_core || 0) + (t.core_to_connective || 0);
  const parts = [
    `${t.runs} sleep run${t.runs === 1 ? "" : "s"}`,
    `${moved} ring move${moved === 1 ? "" : "s"}`,
    t.runs_failed ? `${t.runs_failed} failed` : "",
    d.review_opened ? `${d.review_opened} new for review` : "",
  ].filter(Boolean);
  el.innerHTML = `Last 24 hours: ${esc(parts.join(", "))}. <a href="#morning">See the Morning diff</a>`;
  el.classList.remove("hidden");
}

async function showOverview() {
  const [health, graph, pending, metrics, , morning] = await Promise.all([
    checkHealth(),
    loadGraph(500).catch(() => null),
    loadEscalations("pending").catch(() => []),
    api("GET", "/api/v1/metrics/deflection?timeframe=7d").catch(() => null),
    loadCompaction().catch(() => null),
    api("GET", "/api/v1/dashboards/morning-diff?since_hours=24").catch(() => null),
  ]);
  renderLastNight($("overview-lastnight"), morning);
  const wiki = await api("GET", "/api/v1/wiki").catch(() => ({ documents: [] }));
  const rings = graph?.rings || { core: 0, active: 0, perimeter: 0 };
  const total = rings.core + rings.active + rings.perimeter;
  const comp = state.compaction;
  $("overview-sub").textContent = comp
    ? `Last clean-up ${ago(comp.completed_at || comp.started_at)}${comp.sandbox ? " (simulated in this tab)" : ""}`
    : "No clean-up has run yet";

  // `small` sits on its own line; `srPrefix` is read before it by screen readers
  // so "1" and "0.9%" never run together as "10.9%".
  const stat = (label, value, small = "", srPrefix = "") =>
    `<div><dt>${esc(label)}</dt><dd>${esc(value)}${small ? `<small>${srPrefix ? `<span class="sr">${esc(srPrefix)} </span>` : ""}${esc(small)}</small>` : ""}</dd></div>`;
  const share = (n) => (total ? `${pct(n / total)}` : "");
  const ringStats = [
    ["Core", rings.core],
    ["Connective", rings.active],
    ["Exterior", rings.perimeter],
  ]
    .filter(([, n]) => n > 0)
    .map(([label, n]) => stat(label, n, share(n), "of all notes,"));
  const asked = metrics?.total_queries || 0;
  const answeredStat = !metrics
    ? stat("Answered from memory", "–")
    : !metrics.automated_resolutions
      ? `<div><dt>Answered from memory</dt><dd class="dd-text">${asked ? `None yet<small>${asked} asked in 7 days, all sent to a person</small>` : "No questions yet"}</dd></div>`
      : stat("Answered from memory", pct(metrics.deflection_rate), "last 7 days");
  $("overview-stats").innerHTML = [
    stat("Active notes", total),
    ...ringStats,
    stat("Waiting for review", pending.length),
    answeredStat,
    stat("Wiki pages", (wiki.documents || []).length),
  ].join("");
  $("overview-rings-note").classList.toggle("hidden", total === 0);

  if (graph) orb("orb-overview").setData(graph.nodes, graph.edges);

  const attention = pending
    .slice(0, 6)
    .map(
      (e) =>
        `<tr class="click" data-goto="#review"><td>${esc(e.question || e.employee_question)}</td><td>Unanswered question</td><td class="muted">${esc(e.routed_platform)}</td></tr>`,
    );
  for (const c of comp?.diff_summary?.contradiction_edges || []) {
    attention.push(
      `<tr><td>${citeBtn(c.source_note_id, titleOf(c.source_note_id))} vs ${citeBtn(c.target_note_id, titleOf(c.target_note_id))}</td><td>Two notes disagree</td><td class="muted">${comp.sandbox ? "clean-up (this demo)" : "clean-up"}</td></tr>`,
    );
  }
  if (isStub(health)) {
    attention.push(
      `<tr class="click" data-goto="#setup"><td>Placeholder models</td><td>Answers are not real until models are connected</td><td class="muted">setup</td></tr>`,
    );
  }
  table($("overview-attention"), ["Item", "Why", "From"], attention, "Nothing needs attention.");

  table($("overview-models"), ["Role", "Model", "State"], modelRows(health));

  const d = comp?.diff_summary;
  table(
    $("overview-cleanup"),
    ["Change", { t: "Count", cls: "num" }, "Example"],
    d
      ? [
          ["Duplicates merged", d.merged_note_ids],
          ["Promoted", d.promoted_note_ids],
          ["Faded (decayed)", d.decayed_note_ids],
          ["Contradictions flagged", d.contradiction_edges.map((c) => c.source_note_id)],
          ["Wiki pages updated", d.wiki_slugs_updated],
        ].map(
          ([label, ids]) =>
            `<tr><td>${esc(label)}</td><td class="num">${ids.length}</td><td>${ids[0] ? (label.startsWith("Wiki") ? esc(ids[0]) : citeBtn(ids[0])) : ""}</td></tr>`,
        )
      : [],
    "No clean-up runs yet. Start one under Clean-up.",
  );
}

function modelRows(h) {
  const row = (role, model, st) =>
    `<tr><td>${esc(role)}</td><td>${esc(model)}</td><td>${st}</td></tr>`;
  if (!h) return [row("API", "–", '<span class="bad">Unreachable</span>')];
  const ready = (m) =>
    /^stub/.test(m) ? '<span class="warn">Placeholder</span>' : '<span class="ok">Ready</span>';
  return [
    row("Embeddings", h.embedder, ready(h.embedder)),
    row("Answers", h.chat, ready(h.chat)),
    row(
      "Teacher (nightly clean-up)",
      "Claude, set on the worker",
      '<span class="muted">Server setting</span>',
    ),
    row("Escalation model", "Not set", '<span class="muted">Coming soon</span>'),
  ];
}

// ---------------------------------------------------------------------------
// Ask (recall)
// ---------------------------------------------------------------------------

/** Live recall stream: yields [event, data] pairs from POST /v1/memories/recall. */
async function* liveEvents(question, hops) {
  const res = await fetch(apiUrl("/v1/memories/recall"), {
    method: "POST",
    headers: { ...apiHeaders(true), accept: "text/event-stream" },
    body: JSON.stringify({ query: question, max_hops: hops }),
  });
  if (!res.ok) {
    $("auth-banner").classList.toggle("hidden", res.status !== 401);
    throw new Error(`HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done: end } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.*)$/m.exec(block)?.[1];
      const raw = /^data: (.*)$/m.exec(block)?.[1];
      if (ev) yield [ev, raw ? JSON.parse(raw) : null];
    }
    if (end) return;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** UX-12: a recorded real-model stream, replayed at a readable pace. */
async function* replayEvents(rec) {
  for (const { event, data } of rec.events) {
    if (event === "traversal_trace") await sleep(500);
    else if (event === "delta") await sleep(12);
    yield [event, data];
  }
}

/** UX-14: an answer from a note the visitor approved in the demo sandbox. */
async function* sandboxEvents(x) {
  await sleep(300);
  yield [
    "traversal_trace",
    {
      anchors_identified: 1,
      traversed_nodes: 0,
      context_path: [{ id: x.note_id, depth: 0, parent_id: null }],
    },
  ];
  for (const w of `${x.answer} [1]`.split(/(?<= )/)) {
    await sleep(40);
    yield ["delta", { token: w }];
  }
  yield [
    "governance_status",
    { phase: "final", post_check: "passed", tier_0_conflicts: 0, tier_1_flags: 0, violations: [] },
  ];
  yield [
    "complete",
    {
      citation_ids: [x.note_id],
      context_note_ids: [x.note_id],
      finish_reason: "stop",
      model: "your approved answer",
      total_ms: 900,
    },
  ];
}

/** Recorded answers for the suggested questions (demo-replay.json), loaded once. */
let replay = null;
async function loadReplay() {
  if (replay) return replay;
  try {
    const r = await fetch("/demo-replay.json");
    replay = r.ok ? await r.json() : { questions: [] };
  } catch {
    replay = { questions: [] };
  }
  return replay;
}
const norm = (q) =>
  q
    .trim()
    .toLowerCase()
    .replace(/[?!.\s]+$/, "");
const findReplay = (q) => replay?.questions.find((r) => norm(r.question) === norm(q));

async function ask(question, hops) {
  const out = $("ask-answer");
  tourDone("ask");
  $("ask-out").classList.remove("hidden");
  $("ask-next").classList.add("hidden");
  out.textContent = "";
  out.classList.add("pending");
  $("ask-meta").textContent = "Searching memory…";
  $("ask-detail").textContent = "";
  $("ask-source").textContent = "";
  $("ask-check").innerHTML = "";
  table($("ask-context"), ["#", "Note", "Whose"], []);
  $("ask-go").disabled = true;
  // The read-only demo runs placeholder models; its suggested questions replay
  // answers recorded with real models instead (UX-12).
  if (isReadOnly()) await loadReplay();
  // A question the visitor answered in the sandbox wins over the recording.
  const mine = isReadOnly() ? sandboxMatch(question) : null;
  const rec = isReadOnly() && !mine ? findReplay(question) : null;
  const askOrb = await prepareAskOrb();
  try {
    let trace = null;
    let done = null;
    let error = null;
    let check = null;
    const stream = mine
      ? sandboxEvents(mine)
      : rec
        ? replayEvents(rec)
        : liveEvents(question, hops);
    for await (const [ev, data] of stream) {
      if (ev === "delta") out.textContent = (out.textContent + data.token).trimStart();
      else if (ev === "traversal_trace") {
        trace = data;
        $("ask-meta").textContent = `${foundLine(data)}. Writing…`;
        askOrb?.setTrail({ ...walkOf(data, rec), searching: true });
      } else if (ev === "governance_status") {
        if (data.phase === "final") check = data;
        else if (data.discard_streamed) out.textContent = "";
      } else if (ev === "complete") done = data;
      else if (ev === "error") error = data;
    }
    out.classList.remove("pending");
    if (done?.finish_reason === "no_context" && !out.textContent)
      out.textContent = "The stored memory does not cover this question.";
    const bits = [];
    if (trace) bits.push(foundLine(trace));
    if (done) bits.push(`cited ${done.citation_ids.length}`);
    $("ask-meta").textContent = bits.length ? `${bits.join(", ")}.` : "";
    const detail = [];
    if (done) detail.push(`${(done.total_ms / 1000).toFixed(1)} s`, `model ${done.model}`);
    if (error) detail.push(`model error: ${error.error || "failed"}`);
    $("ask-detail").textContent = detail.join(" · ");
    $("ask-check").innerHTML = checkBadge(check);
    if (check) tourDone("check");
    const notes = await renderAskContext(done);
    if (notes.length) tourDone("notes");
    askOrb?.setCited(citedIds(done, rec));
    $("ask-orb-cap").textContent = trace
      ? `Gold: the ${trace.anchors_identified === 1 ? "note" : `${trace.anchors_identified} notes`} it started from and the links it followed. White: cited.`
      : "";
    renderNext(question, done, { mine });
    if (mine) {
      $("ask-source").textContent =
        "From your approved answer: in this demo it is kept in this browser tab. On a real server, approving saves the answer as a locked rule, and recall finds it like any other note.";
    } else if (rec) {
      $("ask-source").textContent =
        `Recorded answer: this question was run through the same pipeline with real models (${replay.embedder}, ${replay.chat} on a CPU) and is replayed here. The public demo itself runs placeholder models.`;
    } else if (isStub(state.health) && done) {
      // Placeholder models only echo titles, so show the best note instead of pretending.
      const best = notes.find((n) => done.citation_ids?.includes(n.id)) || notes[0];
      out.textContent = best ? best.content : "The stored memory does not cover this question.";
      $("ask-source").textContent =
        "Preview: this server runs placeholder models, so instead of a written answer you see the best matching note. Try a suggested question to see a recorded real answer.";
    }
  } catch (err) {
    out.classList.remove("pending");
    $("ask-meta").textContent = "";
    out.textContent = `Could not ask: ${err.message}`;
  } finally {
    $("ask-go").disabled = false;
  }
}

/** The compact orb beside the answer (UX-17), loaded with the whole memory. */
async function prepareAskOrb() {
  if (!state.graph) await loadGraph(500).catch(() => null);
  if (!state.graph) return null;
  const o = orb("orb-ask");
  if (o.graphRef !== state.graph) {
    o.setData(state.graph.nodes, state.graph.edges);
    o.graphRef = state.graph;
  }
  o.setTrail(null);
  return o;
}

/** Recorded answers name notes by title; map them to this tenant's ids. */
function titleIds(titles) {
  const byTitle = new Map((state.graph?.nodes || []).map((n) => [n.title, n.id]));
  return titles.map((t) => byTitle.get(t)).filter(Boolean);
}

const completeOf = (rec) => rec?.events.find((e) => e.event === "complete")?.data;

/**
 * The walk to draw: { anchors, walk: [[from, to]] } in drawing order. Uses the
 * trace's context_path when the server sends it; for older recordings it is
 * rebuilt from the context notes and the links between them.
 */
function walkOf(trace, rec) {
  const path = trace?.context_path;
  if (path?.length) {
    const id = (p) => (p.id ? p.id : titleIds([p.title])[0]);
    const pid = (p) => (p.id ? p.parent_id : p.parent ? titleIds([p.parent])[0] : null);
    const rows = path
      .map((p) => ({ id: id(p), parent: pid(p), depth: p.depth }))
      .filter((r) => r.id);
    return {
      anchors: rows.filter((r) => !r.parent).map((r) => r.id),
      walk: rows
        .filter((r) => r.parent)
        .sort((a, b) => a.depth - b.depth)
        .map((r) => [r.parent, r.id]),
    };
  }
  const done = completeOf(rec);
  const ids = done?.context_notes ? titleIds(done.context_notes.map((r) => r.title)) : [];
  if (!ids.length) return { anchors: [], walk: [] };
  const set = new Set(ids);
  const links = (state.graph?.edges || []).filter(
    (e) => set.has(e.source_node_id) && set.has(e.target_node_id),
  );
  const incoming = new Set(links.map((e) => e.target_node_id));
  const anchors = ids.filter((i) => !incoming.has(i));
  // Breadth first from the anchors, so links draw out in walking order.
  const walk = [];
  const seen = new Set(anchors);
  let front = anchors;
  while (front.length) {
    const next = [];
    for (const from of front)
      for (const e of links)
        if (e.source_node_id === from && !seen.has(e.target_node_id)) {
          seen.add(e.target_node_id);
          walk.push([from, e.target_node_id]);
          next.push(e.target_node_id);
        }
    front = next;
  }
  return { anchors, walk };
}

function citedIds(done, rec) {
  if (!done) return [];
  if (rec && done.cited_notes) return titleIds(done.cited_notes.map((r) => r.title));
  return done.citation_ids || [];
}

/**
 * UX-18 / UX-19: the next step after an answer. Unanswered goes to the Review
 * queue; a sandbox answer ends the demo path at "Build your own".
 */
async function renderNext(question, done, { mine }) {
  const el = $("ask-next");
  const unanswered =
    !!done && (done.finish_reason === "no_context" || !(done.citation_ids || []).length);
  let html = "";
  if (mine) {
    html = `<p><strong>It learned.</strong> That answer came from the rule you approved: a person answers once, and from then on the expert answers from memory, with a citation.</p>
      <p><a class="btn pri sm" href="#setup">Build your own expert</a>
        <button class="btn sm ghost" type="button" id="sandbox-reset">Reset the demo</button></p>`;
  } else if (unanswered && isReadOnly()) {
    tourDone("unknown");
    const pending = await loadEscalations("pending").catch(() => []);
    const item = pending.find(
      (e) => norm(e.question || e.employee_question || "") === norm(question),
    );
    html = `<p><strong>It doesn't know, so it doesn't guess.</strong> When a teammate asks something like this in Slack or email, it goes to a person.${item ? " This question is waiting in the Review queue." : ""}</p>
      <p><a class="btn pri sm" href="#review${item ? `?item=${encodeURIComponent(item.id)}` : ""}">${item ? "Answer it in the Review queue" : "Open the Review queue"}</a></p>`;
  } else if (unanswered && done) {
    html = `<p>Memory does not cover this. Questions from team channels that it cannot answer go to the <a href="#review">Review queue</a>; you can also add the missing fact under <a href="#setup">Setup</a>.</p>`;
  } else if (isReadOnly() && done) {
    const unknown = (replay?.questions || []).find(
      (r) => !(completeOf(r)?.citation_ids || []).length && norm(r.question) !== norm(question),
    );
    if (unknown)
      html = `<p>Next: what if it doesn't know?</p>
        <p><a class="chip" href="#ask?q=${encodeURIComponent(unknown.question)}">${esc(unknown.question)}</a></p>`;
  }
  el.innerHTML = html;
  el.classList.toggle("hidden", !html);
}

// UX-15: a short, dismissible list of steps on Ask for first-time demo visitors.
const tour = {
  done: new Set(JSON.parse(sessionStorage.getItem("zg_tour") || "[]")),
};
function renderTour() {
  const el = $("ask-tour");
  el.classList.toggle("hidden", !isReadOnly() || localStorage.getItem("zg_tour_hidden") === "1");
  for (const li of el.querySelectorAll("[data-tour]"))
    li.classList.toggle("done", tour.done.has(li.dataset.tour));
}
function tourDone(step) {
  if (tour.done.has(step)) return;
  tour.done.add(step);
  sessionStorage.setItem("zg_tour", JSON.stringify([...tour.done]));
  renderTour();
}

/** "Found 3 notes, followed links to 2 more" from a traversal_trace event. */
function foundLine(t) {
  const n = t.anchors_identified;
  return `Found ${n} ${n === 1 ? "note" : "notes"}, followed links to ${t.traversed_nodes} more`;
}

const CHECK_HELP =
  "Before an answer is shown, it is checked against the locked rules. Answers that break a rule are redrafted or blocked.";

/** Rules check badge from the final governance_status event (doc 03 post-check). */
function checkBadge(c) {
  if (!c) return "";
  const n = (c.violations || []).reduce((a, v) => a + (v.count || 1), 0);
  const label = {
    passed: ["ok", "Rules check: passed"],
    flagged: ["warn", `Rules check: flagged ${n}`],
    remediated: ["warn", "Rules check: fixed before showing"],
    redrafted: ["warn", "Rules check: redrafted to follow a rule"],
    blocked: ["bad", "Rules check: blocked"],
  }[c.post_check] || ["muted", `Rules check: ${c.post_check}`];
  const list = (c.violations || [])
    .map((v) => `<li>${esc(v.rule)} <span class="muted">(${esc(v.action)})</span></li>`)
    .join("");
  return `<span class="check ${label[0]}" title="${esc(CHECK_HELP)}">${esc(label[1])}</span>
    <span class="muted small">${esc(CHECK_HELP)}</span>${list ? `<ul class="small">${list}</ul>` : ""}`;
}

/**
 * Context table. Live answers carry note ids; recorded answers carry titles,
 * matched against this tenant's notes. Returns the resolved notes in order.
 */
async function renderAskContext(done) {
  const refs = done?.context_notes
    ? done.context_notes.map((r) => ({ title: r.title, system: r.system }))
    : (done?.context_note_ids || []).map((id) => ({ id }));
  if (!refs.length) {
    table($("ask-context"), ["#", "Note", "Whose"], [], "No notes matched.");
    return [];
  }
  const nodes = () => state.graph?.nodes || [];
  if (!state.graph || refs.some((r) => (r.id ? !nodes().some((n) => n.id === r.id) : !r.system))) {
    await loadGraph(500).catch(() => null);
  }
  const byId = new Map(nodes().map((n) => [n.id, n]));
  const byTitle = new Map(nodes().map((n) => [n.title, n]));
  const resolved = refs.map((r) => (r.id ? byId.get(r.id) : byTitle.get(r.title)) || null);
  const cited = done.cited_notes
    ? new Set(done.cited_notes.map((r) => r.title))
    : new Set(done.citation_ids || []);
  table(
    $("ask-context"),
    ["#", "Note", "Whose", "Cited"],
    refs.map((r, i) => {
      const n = resolved[i];
      const label = n
        ? `${citeBtn(n.id, n.title)}${n.content.trim() !== n.title.trim() ? `<div class="muted small">${esc(n.content.slice(0, 220))}</div>` : ""}`
        : r.title
          ? esc(r.title)
          : `<span class="mono">${esc(r.id.slice(0, 8))}</span>`;
      const whose = n
        ? `Your memory ${ringPill(n.ring_tier)}`
        : r.system || r.id
          ? '<span class="muted">Shared governance rule</span>'
          : '<span class="muted">Not in this memory</span>';
      const isCited = cited.has(r.id ?? r.title);
      return `<tr><td class="num">${i + 1}</td><td>${label}</td><td>${whose}</td><td>${isCited ? "Yes" : ""}</td></tr>`;
    }),
  );
  return resolved.filter(Boolean);
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

async function showMemory() {
  try {
    const g = await loadGraph();
    $("count-core").textContent = `(${g.rings.core})`;
    $("count-active").textContent = `(${g.rings.active})`;
    $("count-perimeter").textContent = `(${g.rings.perimeter})`;
    const o = orb("orb-memory");
    o.setData(g.nodes, g.edges);
    renderSectors(o);
    renderMemoryTable();
    renderInspector();
  } catch (err) {
    toast(`Memory: ${err.message}`, "err");
  }
}

function renderSectors(o) {
  const el = $("orb-sectors");
  el.replaceChildren(
    ...o.sectors.map((s) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = o.focus === s.id ? "on" : "";
      b.setAttribute("aria-pressed", String(o.focus === s.id));
      const dot = document.createElement("i");
      dot.style.background = s.color;
      const count = document.createElement("b");
      count.textContent = String(s.n);
      b.title = s.full || s.label;
      b.append(dot, document.createTextNode(s.label), count);
      b.onclick = () => {
        o.setFocus(o.focus === s.id ? null : s.id);
        renderSectors(o);
        renderMemoryTable();
      };
      return b;
    }),
  );
}

function memoryRows() {
  const q = $("mem-search").value.trim().toLowerCase();
  const o = orbs["orb-memory"];
  const focus = o?.focus;
  const sector = focus ? o.sectors.find((s) => s.id === focus) : null;
  return (state.graph?.nodes || []).filter((n) => {
    if (sector) {
      const si = o.byId.get(n.id)?.si;
      if (o.sectors[si]?.id !== focus) return false;
    }
    if (!q) return true;
    const tags = (n.tags || []).flatMap((t) => [t, window.ZgTags.label(t)]);
    return `${n.title} ${n.content} ${tags.join(" ")}`.toLowerCase().includes(q);
  });
}

/** UX-20: the table pages at MEM_PAGE rows; the orb still shows every note. */
const MEM_PAGE = 25;
const memPager = { page: 0, key: "" };

function renderMemoryTable() {
  const all = memoryRows();
  // A new filter or sector starts at page 1; a selected note pulls its page into view.
  const key = `${$("mem-search").value}|${orbs["orb-memory"]?.focus || ""}|${all.length}`;
  if (key !== memPager.key) memPager.page = 0;
  memPager.key = key;
  const sel = all.findIndex((n) => n.id === state.selected);
  const pages = Math.max(1, Math.ceil(all.length / MEM_PAGE));
  if (sel >= 0 && memPager.selected !== state.selected) memPager.page = Math.floor(sel / MEM_PAGE);
  memPager.selected = state.selected;
  memPager.page = Math.min(memPager.page, pages - 1);
  const start = memPager.page * MEM_PAGE;
  const rows = all.slice(start, start + MEM_PAGE);
  $("mem-pager").innerHTML =
    all.length > MEM_PAGE
      ? `<span class="muted small">${start + 1} to ${start + rows.length} of ${all.length}</span>
        <button class="btn sm" type="button" data-mempage="-1"${memPager.page === 0 ? " disabled" : ""}>Previous</button>
        <button class="btn sm" type="button" data-mempage="1"${memPager.page >= pages - 1 ? " disabled" : ""}>Next</button>`
      : "";
  table(
    $("mem-table"),
    ["Note", "Ring", "Tags", { t: "Touches", cls: "num" }, "Last used", "Added"],
    rows.map(
      (n) => `<tr class="click${n.id === state.selected ? " sel" : ""}" data-node="${esc(n.id)}">
        <td>${esc(n.title)}${n.mutability === "immutable" ? ' <span class="pill">locked</span>' : ""}</td>
        <td>${ringPill(n.ring_tier)}</td><td>${tagPills(n.tags)}</td>
        <td class="num">${n.touch_count}</td><td class="nowrap">${esc(ago(n.last_touched_at))}</td><td class="nowrap">${esc(new Date(n.created_at).toLocaleDateString())}</td></tr>`,
    ),
    "No notes match.",
  );
}

function selectNode(id) {
  state.selected = id;
  if (location.hash !== "#memory") {
    location.hash = "#memory";
    return;
  }
  orbs["orb-memory"]?.select(id);
  renderInspector();
  renderMemoryTable();
}

function renderInspector() {
  const el = $("mem-inspector");
  const g = state.graph;
  const n = g?.nodes.find((x) => x.id === state.selected);
  if (!n) {
    el.className = "inspector muted";
    el.textContent = state.selected
      ? "That note is outside the current filter."
      : "Select a dot or a row to see the note.";
    return;
  }
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const links = g.edges.filter((e) => e.source_node_id === n.id || e.target_node_id === n.id);
  el.className = "inspector";
  el.innerHTML = `<h3>${esc(n.title)}</h3>
    <dl>
      <dt>Ring</dt><dd>${ringPill(n.ring_tier)}</dd>
      <dt>State</dt><dd>${n.mutability === "immutable" ? "Locked rule" : "Can change"} · tier ${esc(n.effective_tier)}</dd>
      <dt>Tags</dt><dd>${tagPills(n.tags, true) || "–"}</dd>
      <dt>Touches</dt><dd>${esc(n.touch_count)} (last ${esc(ago(n.last_touched_at))})</dd>
      <dt>Mentions</dt><dd>${esc(n.mention_count)}</dd>
      <dt>Added</dt><dd>${esc(fmtDate(n.created_at))}${n.created_by_role ? ` by ${esc(n.created_by_role)}` : ""}</dd>
      <dt>Id</dt><dd class="mono">${esc(n.id)}</dd>
    </dl>
    <div class="body">${esc(n.content)}</div>
    <h2>Links (${links.length})</h2>
    ${
      links.length
        ? `<table class="t"><tbody>${links
            .map((e) => {
              const other = e.source_node_id === n.id ? e.target_node_id : e.source_node_id;
              return `<tr><td>${esc(e.relation_type.replace(/_/g, " "))}</td><td>${citeBtn(other, byId.get(other)?.title)}</td><td class="num">${Number(e.hebbian_weight).toFixed(2)}</td></tr>`;
            })
            .join("")}</tbody></table>`
        : '<p class="muted small">No links to other notes in this view.</p>'
    }`;
}

// ---------------------------------------------------------------------------
// Review queue
// ---------------------------------------------------------------------------

async function showReview(target = $("esc-table"), status = $("esc-status").value) {
  const main = target === $("esc-table");
  // "#review?item=<id>" (from Ask, UX-18) opens Pending and points at that question.
  const params = main ? hashParts()[1] : new URLSearchParams();
  const item = main ? params.get("item") : null;
  const tabParam = main ? params.get("tab") : null;
  if (item) {
    $("esc-status").value = "pending";
    status = "pending";
    setReviewTab("escalations");
  } else if (REVIEW_TABS.includes(tabParam)) {
    setReviewTab(tabParam);
  }
  renderReviewer(main ? $("esc-reviewer") : $("wiz-reviewer"));
  try {
    state.escalations = await loadEscalations(status);
    renderEscalations(target);
    if (main) {
      renderSandboxStrip();
      const escBadge = $("tab-esc-count");
      if (escBadge) {
        const pendEsc = state.escalations.filter((e) => e.status === "pending").length;
        escBadge.textContent = String(pendEsc);
        escBadge.classList.toggle("hidden", pendEsc === 0);
      }
      if (!isReadOnly()) {
        await loadReviewProposals($("prop-status")?.value || "pending");
        await loadConflicts();
        await loadProjections();
      } else {
        renderProjections();
      }
    }
    if (item) highlightEscalation(target, item);
  } catch (err) {
    toast(`Review queue: ${err.message}`, "err");
  }
}

const REVIEW_TABS = ["escalations", "proposals", "conflicts", "projections"];

function setReviewTab(tab) {
  if (!REVIEW_TABS.includes(tab)) tab = "escalations";
  state.reviewTab = tab;
  for (const t of REVIEW_TABS) {
    const on = t === tab;
    $(`tab-${t}`)?.classList.toggle("on", on);
    $(`tab-${t}`)?.setAttribute("aria-selected", String(on));
    $(`panel-${t}`)?.classList.toggle("hidden", !on);
  }
}

function renderFloorMeter(el, floor) {
  if (!el || !floor) return;
  el.classList.remove("hidden");
  const ratioPct = Math.min(100, Math.round((floor.overall_ratio || 0) * 1000) / 10);
  const floorPct = Math.round((floor.floor || 0.15) * 1000) / 10;
  const clear =
    !floor.any_paused && (floor.active_notes === 0 || floor.overall_ratio >= floor.floor);
  const statusPill =
    floor.active_notes === 0
      ? `<span class="pill">No active notes yet</span>`
      : clear
        ? `<span class="pill ok">Floor met — sleep cycle active</span>`
        : `<span class="pill warn">Paused — ${esc(floor.needed_overall)} more verified note(s) needed</span>`;
  const clusterRows = (floor.clusters || [])
    .map(
      (c) =>
        `<tr><td>${esc(c.label)} <span class="muted small">(${esc(c.kind)})</span></td><td class="num">${esc(c.verified_notes)} / ${esc(c.active_notes)}</td><td class="num">${pct(c.ratio)}</td><td>${c.paused ? `<span class="warn">paused (+${esc(c.needed_to_clear)} needed)</span>` : '<span class="ok">clear</span>'}</td></tr>`,
    )
    .join("");
  el.innerHTML = `<div class="floor-head">
      <div><strong>Ground-truth floor</strong> <span class="muted small">${esc(floor.verified_notes)} / ${esc(floor.active_notes)} human-verified (${ratioPct}% · target ${floorPct}%)</span></div>
      <div>${statusPill}</div>
    </div>
    <div class="floor-bar" role="progressbar" aria-valuenow="${ratioPct}" aria-valuemin="0" aria-valuemax="100">
      <div class="floor-fill ${clear ? "ok" : "warn"}" style="width:${ratioPct}%"></div>
      <div class="floor-mark" style="left:${Math.min(99, floorPct)}%" title="${floorPct}% floor"></div>
    </div>
    ${clusterRows ? `<details><summary class="muted small">Cluster breakdown (${floor.clusters.length})</summary><table class="t" style="margin-top:6px"><thead><tr><th>Cluster</th><th class="num">Verified</th><th class="num">Ratio</th><th>State</th></tr></thead><tbody>${clusterRows}</tbody></table></details>` : ""}`;
}

async function loadReviewProposals(status = "pending") {
  try {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    const data = await api("GET", `/api/v1/review/proposals${qs}`);
    state.proposals = data.proposals || [];
    state.floor = data.floor || null;
    renderFloorMeter($("review-floor-box"), state.floor);
    const propBadge = $("tab-prop-count");
    if (propBadge) {
      const pend = data.counts?.pending ?? 0;
      propBadge.textContent = String(pend);
      propBadge.classList.toggle("hidden", pend === 0);
    }
    renderProposalsTable();
  } catch {
    // Non-fatal on demo or older servers
  }
}

function renderProposalRows(el, proposals, emptyMsg) {
  if (!el) return;
  const rows = (proposals || []).map((p) => {
    const pending = p.status === "pending";
    const sourcePill = `<span class="pill">${esc(p.source_kind || "document")}</span>`;
    const ruleHint =
      pending && p.suggest_lock_as_rule
        ? `<span class="pill ok" title="Interview agent flagged this as a policy or rule candidate">rule candidate</span>`
        : "";
    const dedupeBadge =
      p.dedupe_status === "update_existing"
        ? `<span class="pill warn">updates existing</span>`
        : p.dedupe_status === "near_duplicate"
          ? `<span class="pill warn">near duplicate (${pct(p.matched_similarity)})</span>`
          : `<span class="pill">new</span>`;
    const tagsStr = (p.proposed_tags || []).join(", ");
    const actions = pending
      ? `<div class="toolbar">
           <button class="btn pri sm" type="button" data-prop-act="approve" data-prop-id="${esc(p.id)}"${ro()}>Approve</button>
           <button class="btn sm" type="button" data-prop-act="approve-lock" data-prop-id="${esc(p.id)}"${ro()}>Approve &amp; lock as rule</button>
           <button class="btn sm" type="button" data-prop-act="edit" data-prop-id="${esc(p.id)}"${ro()}>Save edit &amp; approve</button>
           ${p.matched_note_id ? `<button class="btn sm" type="button" data-prop-act="merge" data-prop-id="${esc(p.id)}" data-merge-target="${esc(p.matched_note_id)}"${ro()}>Merge</button>` : ""}
           <button class="btn sm ghost" type="button" data-prop-act="reject" data-prop-id="${esc(p.id)}"${ro()}>Reject</button>
         </div>
         <label class="inline small muted" style="margin-top:4px"><input type="checkbox" class="prop-lock"${p.suggest_lock_as_rule ? " checked" : ""}${ro()} /> Lock as Tier 1 rule (for edit/merge)</label>`
      : `<span class="pill">${esc(p.status.replace(/_/g, " "))}</span>${p.lock_as_rule ? ' <span class="pill ok">locked rule</span>' : ""}${p.published_note_id ? ` ${citeBtn(p.published_note_id, "view note")}` : ""}`;
    return `<tr data-prop="${esc(p.id)}">
      <td>${pending ? `<input type="checkbox" class="prop-sel" value="${esc(p.id)}" aria-label="Select proposal" />` : ""}</td>
      <td>
        <div><strong>${esc(p.title || p.summary)}</strong> ${sourcePill} ${dedupeBadge} ${ruleHint}</div>
        ${pending ? `<textarea class="prop-edit" rows="3">${esc(p.content)}</textarea><input class="prop-tags" type="text" value="${esc(tagsStr)}" placeholder="comma-separated tags" style="width:100%;margin-top:4px;font-size:12px" />` : `<p class="small">${esc(p.content)}</p><div class="muted small">${esc(tagsStr)}</div>`}
      </td>
      <td>
        <div><strong>${esc(p.source_name)}</strong>${p.source_section ? ` · <span class="muted">${esc(p.source_section)}</span>` : ""}</div>
        <pre class="prop-excerpt">${esc(p.source_excerpt)}</pre>
      </td>
      <td>${actions}</td>
    </tr>`;
  });
  table(el, ["", "Proposed note", "Source & excerpt", "Decision"], rows, emptyMsg);
}

function renderProposalsTable() {
  renderProposalRows(
    $("prop-table"),
    state.proposals,
    "No proposals matching this status. Upload a document in Setup step 4 or start an Interview to create proposals.",
  );
}

async function decideOneProposal(id, action, tr, mergeTarget) {
  if (!writable()) return;
  const contentEl = tr?.querySelector(".prop-edit");
  const tagsEl = tr?.querySelector(".prop-tags");
  const lockEl = tr?.querySelector(".prop-lock");
  const tags = tagsEl
    ? tagsEl.value
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;
  const isApproveLock = action === "approve-lock";
  const apiAction = isApproveLock ? "approve" : action;
  const lockAsRule = isApproveLock
    ? true
    : apiAction === "reject"
      ? false
      : Boolean(lockEl?.checked);
  try {
    const body = {
      action: apiAction,
      ...(apiAction === "edit" || apiAction === "merge"
        ? { content: contentEl?.value?.trim() || undefined, tags }
        : {}),
      ...(apiAction === "merge" && mergeTarget ? { merge_target_note_id: mergeTarget } : {}),
      lock_as_rule: lockAsRule,
    };
    const res = await api(
      "POST",
      `/api/v1/review/proposals/${encodeURIComponent(id)}/decide`,
      body,
    );
    state.floor = res.floor;
    renderFloorMeter($("review-floor-box"), state.floor);
    renderFloorMeter($("int-floor-box"), state.floor);
    renderFloorMeter($("wiz-floor-box"), state.floor);
    state.graph = null;
    toast(
      apiAction === "reject"
        ? "Proposal rejected"
        : lockAsRule
          ? "Published & locked as Tier 1 core rule"
          : `Published human-verified note (${res.decision.status.replace(/_/g, " ")})`,
      "ok",
    );
    await loadReviewProposals($("prop-status")?.value || "pending");
    if (state.interviewSession?.id) {
      await loadInterviewSession(state.interviewSession.id);
    }
  } catch (err) {
    toast(err.message, "err");
  }
}

async function bulkDecideSelected(action) {
  if (!writable()) return;
  const ids = [...document.querySelectorAll(".prop-sel:checked")].map((cb) => cb.value);
  if (!ids.length) {
    toast("Select at least one proposal first.", "err");
    return;
  }
  try {
    const res = await api("POST", "/api/v1/review/proposals/bulk", {
      proposal_ids: ids,
      action,
    });
    state.floor = res.floor;
    renderFloorMeter($("review-floor-box"), state.floor);
    toast(
      `${action === "approve" ? "Approved" : "Rejected"} ${res.succeeded.length} of ${ids.length} proposals`,
      res.failed.length ? "err" : "ok",
    );
    const selAll = $("prop-select-all");
    if (selAll) selAll.checked = false;
    await loadReviewProposals($("prop-status")?.value || "pending");
  } catch (err) {
    toast(err.message, "err");
  }
}

/* ---- Conflict cards (CC-4, ADR-0005): both versions side by side ---- */

async function loadConflicts() {
  const el = $("conf-list");
  if (!el) return;
  try {
    const data = await api("GET", "/api/v1/review/conflicts");
    state.conflicts = data.conflicts || [];
  } catch {
    // Older servers (before migration 0029) have no conflicts route.
    state.conflicts = [];
  }
  const badge = $("tab-conf-count");
  if (badge) {
    badge.textContent = String(state.conflicts.length);
    badge.classList.toggle("hidden", state.conflicts.length === 0);
  }
  renderConflicts();
}

function conflictSide(label, n) {
  const src = [n.source_kind, n.source_name, n.source_section].filter(Boolean).join(" · ");
  const badges = [
    n.locked_rule ? '<span class="pill warn">locked rule</span>' : "",
    n.tier === 0 ? '<span class="pill sys">Tier 0</span>' : "",
    n.human_verified ? '<span class="pill ok">verified</span>' : "",
    `<span class="pill">${esc(n.ring)}</span>`,
  ].join(" ");
  return `<div class="conf-side">
    <div class="conf-label">${esc(label)}</div>
    <div><strong>${esc(n.title)}</strong> ${badges}</div>
    <p class="conf-text">${esc(n.content)}</p>
    <dl class="conf-meta">
      <dt>Source</dt><dd>${esc(src || "unknown")}</dd>
      <dt>Date</dt><dd title="${esc(fmtDate(n.created_at))}">${esc(ago(n.created_at))}</dd>
      <dt>Author</dt><dd>${esc(n.author || "unknown")}</dd>
      ${n.tags?.length ? `<dt>Tags</dt><dd>${esc(n.tags.join(", "))}</dd>` : ""}
    </dl>
    <div class="muted small">${citeBtn(n.id, "view note")}</div>
  </div>`;
}

function renderConflicts() {
  const el = $("conf-list");
  if (!el) return;
  const list = state.conflicts || [];
  if (!list.length) {
    el.innerHTML =
      '<p class="muted">No open conflicts. When two active notes disagree, they show up here.</p>';
    return;
  }
  el.innerHTML = list
    .map(
      (c) => `<article class="conf-card" data-conf="${esc(c.conflict_id)}">
      <div class="conf-head muted small">Flagged ${esc(ago(c.flagged_at))} by ${esc(c.flagged_by)}</div>
      <div class="conf-pair">${conflictSide("A · older", c.a)}${conflictSide("B · newer", c.b)}</div>
      <div class="toolbar conf-actions">
        <button class="btn sm" type="button" data-conf-act="keep_a"${ro()}>Keep A</button>
        <button class="btn sm" type="button" data-conf-act="keep_b"${ro()}>Keep B</button>
        <button class="btn sm" type="button" data-conf-act="open" data-conf-mode="reconcile"${ro()}>Write reconciled version</button>
        <button class="btn sm" type="button" data-conf-act="open" data-conf-mode="scope_both"${ro()}>Both true, in different cases</button>
        <input class="conf-reason" type="text" maxlength="1000" placeholder="Why (kept in the audit trail)" aria-label="Reason" />
      </div>
      <div class="conf-editor hidden"></div>
    </article>`,
    )
    .join("");
}

function openConflictEditor(card, mode) {
  const c = (state.conflicts || []).find((x) => x.conflict_id === card?.dataset.conf);
  const ed = card?.querySelector(".conf-editor");
  if (!c || !ed) return;
  ed.classList.remove("hidden");
  ed.innerHTML =
    mode === "reconcile"
      ? `<label class="small">Reconciled version (replaces both)
           <textarea class="conf-a" rows="3">${esc(c.b.content)}</textarea></label>
         <div class="toolbar"><button class="btn pri sm" type="button" data-conf-act="reconcile"${ro()}>Save reconciled version</button></div>`
      : `<p class="muted small">Say which case each version covers, for example "EMEA: 45 days" and "US: 30 days".</p>
         <div class="conf-pair">
           <label class="small">Version A, scoped<textarea class="conf-a" rows="3">${esc(c.a.content)}</textarea></label>
           <label class="small">Version B, scoped<textarea class="conf-b" rows="3">${esc(c.b.content)}</textarea></label>
         </div>
         <div class="toolbar"><button class="btn pri sm" type="button" data-conf-act="scope_both"${ro()}>Save both scoped versions</button></div>`;
  ed.querySelector("textarea")?.focus();
}

async function resolveConflictCard(card, action) {
  if (!writable() || !card) return;
  const c = (state.conflicts || []).find((x) => x.conflict_id === card.dataset.conf);
  if (!c) return;
  const superseded = action === "keep_a" ? [c.b] : action === "keep_b" ? [c.a] : [c.a, c.b];
  if (superseded.some((n) => n.tier === 0)) {
    toast("A Tier 0 note cannot be superseded here. Amend the axiom instead.", "err");
    return;
  }
  const body = { action };
  const reason = card.querySelector(".conf-reason")?.value.trim();
  if (reason) body.reason = reason;
  if (action === "reconcile" || action === "scope_both") {
    body.content_a = card.querySelector(".conf-a")?.value.trim();
    if (!body.content_a) return toast("Write the text first.", "err");
  }
  if (action === "scope_both") {
    body.content_b = card.querySelector(".conf-b")?.value.trim();
    if (!body.content_b) return toast("Write both scoped versions first.", "err");
    if (body.content_a === body.content_b)
      return toast("The two scoped versions are the same.", "err");
  }
  const locked = superseded.filter((n) => n.locked_rule || n.tier === 1);
  if (locked.length) {
    const ok = confirm(
      `This supersedes a locked rule ("${locked.map((n) => n.title).join('", "')}"). Owners and admins only. Continue?`,
    );
    if (!ok) return;
    body.confirm_rule = true;
  }
  try {
    const res = await api(
      "POST",
      `/api/v1/review/conflicts/${encodeURIComponent(c.conflict_id)}/resolve`,
      body,
    );
    state.floor = res.floor;
    renderFloorMeter($("review-floor-box"), state.floor);
    state.graph = null;
    const r = res.resolution;
    toast(
      action === "scope_both"
        ? "Saved two scoped, verified notes; both originals superseded"
        : action === "reconcile"
          ? "Saved the reconciled, verified note; both versions superseded"
          : `Kept ${action === "keep_a" ? "A" : "B"} as verified; the other is superseded`,
      "ok",
    );
    if (r) await loadConflicts();
  } catch (err) {
    toast(err.message, "err");
  }
}

/* ---- External context-graph projections & federation (LFC-3 / LFC-4) ---- */

async function loadProjections() {
  const el = $("proj-list");
  if (!el) return;
  if (isReadOnly()) {
    state.projections = [];
    state.projectionHeld = [];
    state.projectionsAvailable = false;
    renderProjections();
    return;
  }
  try {
    const data = await api("GET", "/api/v1/projections");
    state.projections = Array.isArray(data?.sources) ? data.sources : [];
    state.projectionsAvailable = true;
  } catch {
    // Older servers (before migration 0030) have no projections route.
    state.projections = [];
    state.projectionsAvailable = false;
  }

  try {
    const audit = await api("GET", "/v1/governance/audit?status=open&limit=50");
    const rows = Array.isArray(audit?.pending_escalations) ? audit.pending_escalations : [];
    state.projectionHeld = rows.filter((r) => r.action === "lfc:projection_sync");
  } catch {
    state.projectionHeld = [];
  }

  const heldFromAudit = state.projectionHeld.reduce((sum, row) => {
    const st = row.new_state && typeof row.new_state === "object" ? row.new_state : null;
    return sum + (Number(st?.held) || 0);
  }, 0);
  const heldFromSources = state.projections.reduce(
    (sum, s) => sum + (Number(s.last_result?.held) || 0),
    0,
  );
  const badgeCount = heldFromAudit || heldFromSources;
  const badge = $("tab-proj-count");
  if (badge) {
    badge.textContent = String(badgeCount);
    badge.classList.toggle("hidden", badgeCount === 0);
  }
  renderProjections();
}

function renderProjectionHeld() {
  const box = $("proj-held-box");
  if (!box) return;
  const rows = state.projectionHeld || [];
  if (!rows.length) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  box.classList.remove("hidden");
  box.innerHTML = `<div class="proj-held-list">
    <h3>Held projection cards needing review (${rows.length})</h3>
    <p class="muted small">These cards are locked or human-verified, so upstream syncs held them instead of overwriting. Review each note and resolve the audit entry in <a href="#audit">Audit history</a>.</p>
    ${rows
      .map((row) => {
        const st = row.new_state && typeof row.new_state === "object" ? row.new_state : {};
        const label =
          st.system && st.graph_id ? `${st.system} / ${st.graph_id}` : row.target_id || "source";
        const changes = Array.isArray(st.changes)
          ? st.changes.filter((c) => c && c.action === "held")
          : [];
        const items = changes.length
          ? `<ul class="small" style="margin:6px 0 0;padding-left:18px">${changes
              .map(
                (c) =>
                  `<li><code>${esc(c.node_id || "")}</code>${c.note_id ? ` ${citeBtn(c.note_id, "view note")}` : ""}</li>`,
              )
              .join("")}</ul>`
          : "";
        return `<div style="margin-top:8px">
          <div><strong>${esc(label)}</strong> <span class="pill warn">${Number(st.held) || changes.length || 1} held</span> <span class="muted small" title="${esc(fmtDate(row.created_at))}">${esc(ago(row.created_at))}</span></div>
          ${row.reason ? `<div class="muted small">${esc(row.reason)}</div>` : ""}
          ${items}
        </div>`;
      })
      .join("")}
  </div>`;
}

function renderProjections() {
  renderProjectionHeld();
  const el = $("proj-list");
  if (!el) return;
  if (isReadOnly()) {
    el.innerHTML =
      '<p class="muted">External graph projections and federation settings are not enabled on the read-only demo.</p>';
    return;
  }
  if (!state.projectionsAvailable) {
    el.innerHTML =
      '<p class="muted">This server does not expose <code>/api/v1/projections</code> (requires migration 0030+).</p>';
    return;
  }
  const list = state.projections || [];
  if (!list.length) {
    el.innerHTML =
      '<p class="muted">No projected context-graph sources yet. Expand "Project a graph export (JSON)" above to sync a <code>zgres.process_graph.v1</code> export.</p>';
    return;
  }
  el.innerHTML = list
    .map((s) => {
      const statusCls = s.last_status === "ok" ? "ok" : s.last_status === "error" ? "bad" : "";
      const fedOn = Boolean(s.federation_enabled);
      const fedPill = fedOn
        ? '<span class="pill ok">Federation on</span>'
        : '<span class="pill">Pointer only</span>';
      const lr = s.last_result && typeof s.last_result === "object" ? s.last_result : null;
      const heldCount = Number(lr?.held) || 0;
      const countsHtml = lr
        ? `<div class="proj-counts">
            <span>Cards: <strong>${Number(lr.cards ?? s.node_count) || 0}</strong></span>
            <span>+${Number(lr.inserted) || 0} inserted</span>
            <span>~${Number(lr.updated) || 0} updated</span>
            <span>=${Number(lr.unchanged) || 0} unchanged</span>
            <span>-${Number(lr.retired) || 0} retired</span>
            ${heldCount > 0 ? `<span class="pill warn">${heldCount} held</span>` : "<span>0 held</span>"}
            <span>Edges: <strong>${Number(lr.active_edges) || 0}</strong> (+${Number(lr.edges_added) || 0} / -${Number(lr.edges_removed) || 0})</span>
          </div>`
        : `<div class="proj-counts muted"><span>${Number(s.node_count) || 0} cards</span></div>`;
      const errHtml = s.last_error
        ? `<p class="small" style="color:var(--bad);margin:4px 0">Last error: ${esc(s.last_error)}</p>`
        : "";
      const fetchHtml = s.fetch_url
        ? `<div class="muted small">Scheduled fetch: <code>${esc(s.fetch_url)}</code> (every ${Number(s.sync_interval_min) || 60} min)</div>`
        : "";
      const fedUrl = s.federation_url || "";
      const fedTool = s.federation_tool || "get_node";
      const fedSecret = s.federation_secret_name || "";
      const fedTimeout = Number(s.federation_timeout_ms) || 10000;
      const fedConsent = Boolean(s.federation_egress_consent);
      return `<article class="proj-card" data-proj-id="${esc(s.id)}">
        <div class="proj-head">
          <strong>${esc(s.system)} / ${esc(s.graph_id)}</strong>
          ${s.title ? `<span class="muted">${esc(s.title)}</span>` : ""}
          <span class="pill ${statusCls}">${esc(s.last_status)}</span>
          ${fedPill}
          <span class="muted small" title="${esc(fmtDate(s.last_synced_at))}">Synced ${esc(ago(s.last_synced_at))}</span>
        </div>
        ${countsHtml}
        ${errHtml}
        ${fetchHtml}
        <details class="proj-fed">
          <summary class="small">Federation settings (LFC-4 governed MCP proxy)</summary>
          <form class="proj-fed-form form-grid" data-proj-id="${esc(s.id)}" style="margin-top:8px">
            <label class="full">Upstream MCP URL (https, or http for localhost)
              <input name="url" type="url" maxlength="2048" value="${esc(fedUrl)}" placeholder="https://upstream.example/mcp"${ro()} />
            </label>
            <label>Tool name
              <input name="tool" type="text" maxlength="64" pattern="[A-Za-z0-9_.-]{1,64}" value="${esc(fedTool)}"${ro()} />
            </label>
            <label>Bearer secret name (optional, from Settings &amp; keys)
              <input name="secret_name" type="text" maxlength="128" value="${esc(fedSecret)}" placeholder="e.g. upstream_mcp_token"${ro()} />
            </label>
            <label>Timeout (ms, 500–60000)
              <input name="timeout_ms" type="number" min="500" max="60000" value="${fedTimeout}"${ro()} />
            </label>
            <label class="inline" style="align-self:end">
              <input name="enabled" type="checkbox"${fedOn ? " checked" : ""}${ro()} /> Enable federation proxy
            </label>
            <label class="full inline">
              <input name="external_egress_consent" type="checkbox"${fedConsent ? " checked" : ""}${ro()} />
              I consent to sending targeted node IDs to this hosted upstream endpoint (ADR-0006 D4; required for non-local URLs)
            </label>
            <div class="full toolbar">
              <button class="btn pri sm" type="submit"${ro()}>Save federation settings</button>
              <span class="proj-fed-msg small"></span>
            </div>
          </form>
        </details>
      </article>`;
    })
    .join("");
}

async function submitProjectionSync(ev) {
  ev.preventDefault();
  if (!writable()) return;
  const out = $("proj-sync-out");
  const raw = ($("proj-sync-json")?.value || "").trim();
  if (!raw) {
    toast("Paste or upload a process graph JSON export first", "err");
    return;
  }
  let graph;
  try {
    graph = JSON.parse(raw);
  } catch (err) {
    if (out) out.textContent = `Invalid JSON: ${err.message}`;
    toast("Invalid JSON in graph export", "err");
    return;
  }
  const body = {
    graph,
    force: Boolean($("proj-sync-force")?.checked),
  };
  const fetchUrl = ($("proj-sync-url")?.value || "").trim();
  if (fetchUrl) body.fetch_url = fetchUrl;
  const intervalRaw = ($("proj-sync-interval")?.value || "").trim();
  if (intervalRaw) body.sync_interval_min = Number(intervalRaw);

  if (out) out.textContent = "Projecting…";
  try {
    const res = await api("POST", "/api/v1/projections/sync", body);
    const summary = res.skipped
      ? `Unchanged (${res.cards} cards; whole-graph hash matched)`
      : `Projected ${res.system}/${res.graph_id}: ${res.cards} cards (+${res.inserted} ~${res.updated} -${res.retired}, ${res.held} held), ${res.active_edges} edges`;
    if (out) out.textContent = summary;
    toast(summary, res.held > 0 ? "warn" : "ok");
    state.graph = null;
    await loadProjections();
  } catch (err) {
    if (out) out.textContent = err.message;
    toast(`Projection failed: ${err.message}`, "err");
  }
}

async function saveProjectionFederation(form) {
  if (!writable()) return;
  const id = form.dataset.projId;
  const msg = form.querySelector(".proj-fed-msg");
  const urlVal = form.elements.url.value.trim();
  const toolVal = form.elements.tool.value.trim();
  const secretVal = form.elements.secret_name.value.trim();
  const timeoutVal = Number(form.elements.timeout_ms.value);
  const body = {
    url: urlVal || null,
    tool: toolVal || "get_node",
    secret_name: secretVal || null,
    timeout_ms: Number.isFinite(timeoutVal) ? timeoutVal : 10000,
    enabled: Boolean(form.elements.enabled.checked),
    external_egress_consent: Boolean(form.elements.external_egress_consent.checked),
  };
  if (msg) msg.textContent = "Saving…";
  try {
    await api("PUT", `/api/v1/projections/${encodeURIComponent(id)}/federation`, body);
    if (msg) msg.textContent = "Saved.";
    toast("Federation settings saved", "ok");
    await loadProjections();
  } catch (err) {
    if (msg) msg.textContent = err.message;
    toast(`Federation update failed: ${err.message}`, "err");
  }
}

function highlightEscalation(target, id) {
  const tr = target.querySelector(`tr[data-esc="${CSS.escape(id)}"]`);
  if (!tr) return;
  tr.classList.add("hl");
  tr.scrollIntoView({ block: "center", behavior: "smooth" });
  tr.querySelector("textarea")?.focus({ preventScroll: true });
}

/** What the visitor has changed in the demo, with the next step and a reset. */
function renderSandboxStrip() {
  const el = $("esc-sandbox");
  const on = isReadOnly();
  el.classList.toggle("hidden", !on);
  if (!on) return;
  const last = sandbox.approved().at(-1);
  el.innerHTML = last
    ? `<p><strong>Locked.</strong> Your answer is now a core rule in this demo's memory (kept in this browser tab only; a real server saves it for everyone).</p>
       <p><a href="#ask?q=${encodeURIComponent(last.question)}" class="btn pri sm">Ask it again</a>
         <button class="btn sm" type="button" data-goto="#memory">See it in Memory</button>
         <button class="btn sm ghost" type="button" id="sandbox-reset">Reset the demo</button></p>`
    : `<p>Try it: answer a question below and approve it. This demo keeps your answer in this browser tab only; nothing is sent to the server.</p>`;
}

function renderEscalations(target) {
  table(
    target,
    ["Question", "Gap", "From", "Asked", "Answer"],
    state.escalations.map((e) => {
      const q = e.question || e.employee_question || "";
      const sample = isReadOnly() && SAMPLE_ANSWERS[norm(q)];
      const answer =
        e.status === "pending"
          ? `<td class="answer-cell"><textarea rows="2" data-answer="${esc(e.id)}" placeholder="${isReadOnly() ? "Your answer. In this demo it stays in this browser tab." : "Your answer, saved as a locked rule"}"></textarea>
             <button class="btn pri sm" type="button" data-resolve="${esc(e.id)}" data-action="approve">Approve and lock</button>
             <button class="btn sm" type="button" data-resolve="${esc(e.id)}" data-action="reject">Reject</button>
             ${sample ? `<button class="btn sm ghost" type="button" data-sample="${esc(e.id)}">Use a sample answer</button>` : ""}</td>`
          : `<td>${esc(e.founder_response || e.status.replace(/_/g, " "))}${e.locked_note_id ? ` ${citeBtn(e.locked_note_id, "locked note")}` : ""}${e.sandbox ? ' <span class="pill">this demo</span>' : ""}</td>`;
      return `<tr data-esc="${esc(e.id)}"><td>${esc(q)}</td><td>${gapCell(e)}</td>
        <td>${esc(e.routed_platform)}</td><td>${esc(ago(e.created_at))}</td>${answer}</tr>`;
    }),
    "The queue is empty.",
  );
}

/**
 * UX-24: the gap as the closest note plus a score bar against the threshold.
 * Parses the router's detected_gap sentence (packages/sme/src/router.ts); the
 * full sentence stays in the tooltip, and unknown wording falls back to it.
 */
function gapCell(e) {
  const gap = e.detected_gap || "";
  const top = e.candidate_note_ids?.[0];
  const near = top ? ` ${citeBtn(top, quoted(gap) || "closest note")}` : "";
  const score = /scored ([\d.]+), below the ([\d.]+)/.exec(gap);
  let body;
  if (score) {
    const [v, t] = [Number(score[1]), Number(score[2])];
    const w = (x) => `${Math.max(0, Math.min(1, x)) * 100}%`;
    body = `<div class="small">Closest:${near}</div>
      <div class="gapbar" role="img" aria-label="Match ${v.toFixed(2)} of the ${t.toFixed(2)} needed">
        <i class="gap-fill" style="width:${w(v)}"></i><b class="gap-mark" style="left:${w(t)}"></b></div>
      <div class="muted small">match ${v.toFixed(2)}, needs ${t.toFixed(2)}</div>`;
  } else if (/^No existing memory/.test(gap)) body = '<span class="small">No matching notes</span>';
  else if (/^Conflicting policy/.test(gap))
    body = `<span class="small">Notes disagree:${near}</span>`;
  else if (/^Only unverified/.test(gap))
    body = `<span class="small">Only unverified notes matched:${near}</span>`;
  else return `<span class="muted">${esc(gap)}</span>`;
  return `<div class="gap" title="${esc(gap)}">${body}</div>`;
}

/** First "quoted" title in a router gap sentence. */
const quoted = (s) => /"([^"]+)"/.exec(s)?.[1] || "";

/** Picker label. The public demo shows role and platform only, never a person's name. */
function reviewerLabel(i) {
  const role = i.role.charAt(0).toUpperCase() + i.role.slice(1);
  return isReadOnly()
    ? `${role} (${i.platform})`
    : `${i.internal_user_id} (${i.role}, ${i.platform})`;
}

/** "Answer as" picker: resolving needs a founder or admin identity (SME-2). */
async function renderReviewer(el) {
  let ids = [];
  try {
    ids = ((await api("GET", "/api/v1/identities")).identities || []).filter(
      (i) => i.role === "founder" || i.role === "admin",
    );
  } catch {
    el.innerHTML = '<span class="muted">Could not load reviewers.</span>';
    return;
  }
  if (!ids.some((i) => i.id === state.reviewer)) state.reviewer = ids[0]?.id || "";
  if (!ids.length) {
    el.innerHTML = `<span class="warn">Add a reviewer to answer questions:</span>
      <input id="rev-name" placeholder="Name" size="14"${ro()} />
      <select id="rev-role"${ro()}><option value="founder">Founder</option><option value="admin">Admin</option></select>
      <button class="btn sm" type="button" id="rev-add"${ro()}>Add</button> ${roHint()}`;
    return;
  }
  el.innerHTML = `<label class="inline">Answer as <select id="rev-pick">${ids
    .map(
      (i) =>
        `<option value="${esc(i.id)}"${i.id === state.reviewer ? " selected" : ""}>${esc(reviewerLabel(i))}</option>`,
    )
    .join("")}</select></label>`;
}

async function addReviewer(el) {
  if (!writable()) return;
  const name = $("rev-name").value.trim();
  if (!name) {
    toast("Enter a name.", "err");
    return;
  }
  try {
    const r = await api("POST", "/api/v1/identities", {
      internal_user_id: name,
      role: $("rev-role").value,
      platform: "simulator",
      platform_user_id: `cc-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    });
    state.reviewer = r.identity.id;
    sessionStorage.setItem("zg_reviewer", state.reviewer);
    renderReviewer(el);
  } catch (err) {
    toast(`Could not add reviewer: ${err.message}`, "err");
  }
}

/** UX-14: the demo's approve/reject, kept in this tab (see `sandbox`). */
function resolveInSandbox(id, action, content, target) {
  const e = state.escalations.find((x) => x.id === id);
  if (!e) return;
  const near = e.candidate_note_ids?.[0];
  const nearNode = state.graph?.nodes.find((n) => n.id === near);
  sandbox.list.push({
    escalation_id: id,
    escalation: e,
    question: e.question || e.employee_question || "",
    action,
    answer: content,
    note_id: `sandbox-${id}`,
    candidate: near || null,
    tags: nearNode?.tags?.filter((t) => !window.ZgTags.isSystem(t)) || [],
    at: new Date().toISOString(),
  });
  sandbox.save();
  if (action === "approve") tourDone("teach");
  toast(action === "approve" ? "Locked into this demo's memory" : "Rejected (in this demo)");
  state.graph = null;
  showReview(target, target === $("esc-table") ? $("esc-status").value : "pending");
}

async function resolveEscalation(id, action, target) {
  const box = target.querySelector(`[data-answer="${CSS.escape(id)}"]`);
  const content = box?.value.trim() || "";
  if (action !== "reject" && !content) {
    toast("Write the answer first.", "err");
    box?.focus();
    return;
  }
  if (isReadOnly()) {
    resolveInSandbox(id, action, content, target);
    return;
  }
  try {
    const body = action === "reject" ? { action } : { action, content };
    if (state.reviewer) body.resolver_identity_id = state.reviewer;
    const res = await api("POST", `/api/v1/escalations/${encodeURIComponent(id)}/resolve`, body);
    toast(res.locked_node_id ? `Locked as note ${res.locked_node_id.slice(0, 8)}` : "Resolved");
    await showReview(target, target === $("esc-table") ? $("esc-status").value : "pending");
  } catch (err) {
    toast(`Could not resolve: ${err.message}`, "err");
  }
}

// ---------------------------------------------------------------------------
// Wiki, clean-up, answer rate, channels
// ---------------------------------------------------------------------------

async function showWiki() {
  try {
    const data = await api("GET", "/api/v1/wiki");
    state.wiki = data.documents || [];
    table(
      $("wiki-list"),
      ["Page", { t: "Version", cls: "num" }, "Updated"],
      state.wiki.map(
        (d) =>
          `<tr class="click" data-wiki="${esc(d.slug)}"><td>${esc(d.title)}</td><td class="num">${esc(d.version)}</td><td>${esc(ago(d.updated_at))}</td></tr>`,
      ),
      "No pages yet. The nightly clean-up writes them.",
    );
  } catch (err) {
    toast(`Wiki: ${err.message}`, "err");
  }
}

async function openWiki(slug) {
  const el = $("wiki-doc");
  try {
    const d = await api("GET", `/api/v1/wiki/${encodeURIComponent(slug)}`);
    el.className = "doc";
    el.innerHTML = `${markdown(d.markdown_body)}
      <h2>Sources</h2><table class="t"><tbody>${(d.sources || [])
        .map(
          (s) =>
            `<tr><td>${citeBtn(s.node_id, s.title)}</td><td>${ringPill(s.ring_tier)}</td><td class="muted">${esc(s.status)}</td></tr>`,
        )
        .join("")}</tbody></table>
      <p class="muted small">Version ${esc(d.version)}, updated ${esc(fmtDate(d.updated_at))}</p>`;
  } catch (err) {
    toast(`Wiki: ${err.message}`, "err");
  }
}

async function showCleanup() {
  const el = $("compaction-body");
  try {
    const run = await loadCompaction();
    if (!run) {
      el.innerHTML = '<p class="muted">No clean-up runs yet.</p>';
      return;
    }
    const d = run.diff_summary;
    const ids = (list) => list.map((id) => citeBtn(id, titleOf(id))).join(" ") || "–";
    const sim = run.sandbox
      ? `<div class="sandbox"><p><strong>Simulated in this browser tab.</strong> This demo's notes include two near-duplicates and one contradiction on purpose. A clean-up run with real models (Qwen3-Embedding-0.6B) folded the same two duplicates and flagged the same conflict. The demo server runs placeholder models, which cannot compare meanings, so its own last run changed nothing.</p>
         <p><button class="btn sm ghost" type="button" id="sandbox-reset">Reset the demo</button></p></div>`
      : "";
    el.innerHTML = `${sim}
      <p class="muted">Run <span class="mono">${esc(run.run_id.slice(0, 8))}</span>, started ${esc(fmtDate(run.started_at))}, ${run.completed_at ? `finished ${esc(fmtDate(run.completed_at))}` : "still running"}.</p>
      <table class="t"><thead><tr><th>Change</th><th class="num">Count</th><th>Notes</th></tr></thead><tbody>
        <tr><td>Clusters checked</td><td class="num">${d.clusters_processed}</td><td></td></tr>
        <tr><td>Duplicates merged</td><td class="num">${run.nodes_merged}</td><td>${ids(d.merged_note_ids)}</td></tr>
        <tr><td>Promoted</td><td class="num">${run.nodes_promoted}</td><td>${ids(d.promoted_note_ids)}</td></tr>
        <tr><td>Faded (decayed)</td><td class="num">${run.nodes_decayed}</td><td>${ids(d.decayed_note_ids)}</td></tr>
        <tr><td>Contradictions flagged</td><td class="num">${run.conflicts_flagged}</td><td>${d.contradiction_edges.map((c) => `${citeBtn(c.source_note_id, titleOf(c.source_note_id))} vs ${citeBtn(c.target_note_id, titleOf(c.target_note_id))}`).join("<br>") || "–"}</td></tr>
        <tr><td>Tags normalised</td><td class="num">${d.tags_normalized}</td><td></td></tr>
        <tr><td>Wiki pages updated</td><td class="num">${d.wiki_slugs_updated.length}</td><td>${esc(d.wiki_slugs_updated.join(", ")) || "–"}</td></tr>
      </tbody></table>
      <h2>Candidates for a locked rule</h2>
      <table class="t" id="comp-cands"></table>
      <h2>Out-of-date documents</h2>
      <table class="t" id="comp-stale"></table>
      <h2>Workflow friction</h2>
      <table class="t" id="comp-friction"></table>`;
    table(
      $("comp-cands"),
      ["Note", { t: "How common", cls: "num" }],
      d.tier1_promotion_candidates.map(
        (c) =>
          `<tr><td>${citeBtn(c.note_id, c.title)}</td><td class="num">${esc(c.prevalence)}</td></tr>`,
      ),
      "None.",
    );
    table(
      $("comp-stale"),
      ["Document", "Contradicted by", "Comment posted"],
      d.stale_doc_sections.map(
        (s) =>
          `<tr><td>${citeBtn(s.doc_note_id, s.doc_title)}</td><td>${citeBtn(s.ticket_note_id, s.ticket_title)}</td><td>${s.inline_comment_posted ? "Yes" : "No"}</td></tr>`,
      ),
      "None.",
    );
    table(
      $("comp-friction"),
      ["Platform", "Item", "Kind", { t: "Times", cls: "num" }],
      d.workflow_friction_bottlenecks.map(
        (f) =>
          `<tr><td>${esc(f.platform)}</td><td class="mono">${esc(f.external_ref_id)}</td><td>${esc(f.friction_type)}</td><td class="num">${esc(f.occurrences)}</td></tr>`,
      ),
      "None.",
    );
  } catch (err) {
    toast(`Clean-up: ${err.message}`, "err");
  }
}

async function showMetrics() {
  const el = $("metrics-body");
  try {
    const m = await api(
      "GET",
      `/api/v1/metrics/deflection?timeframe=${encodeURIComponent(state.timeframe)}`,
    );
    const bar = (rate, label) => {
      const w = Math.round((rate || 0) * 100);
      return `<div class="rate-bar" role="img" aria-label="${esc(label || `${w}% answered from memory`)}"><div style="width:${w}%"></div></div>`;
    };
    el.innerHTML = `<dl class="stats">
        <div><dt>Answered from memory</dt><dd>${esc(pct(m.deflection_rate))}</dd></div>
        <div><dt>Questions</dt><dd>${esc(m.total_queries)}</dd></div>
        <div><dt>Answered automatically</dt><dd>${esc(m.automated_resolutions)}</dd></div>
        <div><dt>Sent to a person</dt><dd>${esc(m.escalations)}</dd></div>
      </dl>
      ${bar(m.deflection_rate)}
      <h2>By channel</h2>
      <table class="t cards" id="kpi-platform"></table>
      <h2>By day <span class="muted small">(UTC)</span></h2>
      <table class="t cards" id="kpi-daily"></table>
      <h2>Context efficiency</h2>
      <div id="kpi-context"><p class="muted">Loading…</p></div>`;
    void showContextEfficiency($("kpi-context"));
    const row = (first, r) =>
      `<tr><td>${first}</td><td class="num">${esc(r.total_queries)}</td><td class="num">${esc(r.automated_resolutions)}</td><td class="num">${esc(r.escalations)}</td><td class="num">${esc(pct(r.deflection_rate))}</td><td class="bar-cell">${bar(r.deflection_rate)}</td></tr>`;
    const head = (first) => [
      first,
      { t: "Questions", cls: "num" },
      { t: "Answered", cls: "num" },
      { t: "Sent to a person", cls: "num" },
      { t: "Rate", cls: "num" },
      "",
    ];
    // Older servers (before CC-6) return the headline numbers only.
    const older = "This server does not report a breakdown yet.";
    table(
      $("kpi-platform"),
      head("Channel"),
      (m.by_platform || []).map((r) => row(esc(r.platform), r)),
      m.by_platform ? "No questions in this window." : older,
    );
    table(
      $("kpi-daily"),
      head("Day"),
      (m.daily || [])
        .slice()
        .reverse()
        .map((r) => row(`<span class="mono">${esc(r.day)}</span>`, r)),
      m.daily ? "No questions in this window." : older,
    );
  } catch (err) {
    toast(`Answer rate: ${err.message}`, "err");
  }
}

// LFC-5 follow-up (e): token telemetry tile (GET /v1/metrics/context-efficiency).
async function showContextEfficiency(el) {
  if (!el) return;
  const days = Math.min(90, Math.max(1, Number.parseInt(state.timeframe, 10) || 7));
  let c;
  try {
    c = await api("GET", `/v1/metrics/context-efficiency?days=${days}`);
  } catch {
    // Older servers (before LFC-5) or the read-only demo do not serve this route.
    el.innerHTML = `<p class="muted">This server does not report context efficiency yet.</p>`;
    return;
  }
  const num = (x) => (x === null || x === undefined ? "—" : esc(x));
  const rate = (x) => (x === null || x === undefined ? "—" : esc(pct(x)));
  const ratio = c.rings?.core_compression_ratio;
  el.innerHTML = `<dl class="stats">
      <div><dt>Token reduction vs full</dt><dd>${rate(c.token_reduction_vs_full)}</dd></div>
      <div><dt>Tokens saved</dt><dd>${num(c.tokens_saved_vs_full)}</dd></div>
      <div><dt>Sufficient at index</dt><dd>${num(c.hydration?.sufficient_at_index)} / ${num(c.hydration?.index_recalls)}</dd></div>
      <div><dt>Hydrate hint rate</dt><dd>${rate(c.hydration?.hint_rate)}</dd></div>
      <div><dt>Core compression</dt><dd>${ratio === null || ratio === undefined ? "—" : `${esc(Math.round(ratio * 10) / 10)}×`}</dd></div>
      <div><dt>Upstream calls</dt><dd>${num(c.hydrate_external?.upstream_calls)}</dd></div>
    </dl>
    <p class="muted small">Last ${esc(days)} days. Against the local full context only.</p>`;
}

// ---------------------------------------------------------------------------
// CC-6 Morning diff (GET /api/v1/dashboards/morning-diff)
// ---------------------------------------------------------------------------

/** Plain-language counters for one run's stats, non-zero only. */
function runChanges(stats) {
  const s = stats || {};
  const r = s.rings || {};
  const t = s.tag_hygiene || {};
  const v = s.verdicts || {};
  const parts = [
    [r.exterior_to_connective, "to connective"],
    [r.connective_to_core, "to core"],
    [r.core_to_connective, "out of core"],
    [r.promotion_floor_held, "held by floor"],
    [t.tags_aliased, "tags merged"],
    [t.hubs_flagged, "hub tags"],
    [s.noise_quarantined, "quarantined"],
    [s.pruned, "pruned"],
    [s.edges_decayed, "links faded"],
    [s.edges_pruned, "links cut"],
    [v.accepted, "verdicts applied"],
  ];
  return (
    parts
      .filter(([n]) => Number(n) > 0)
      .map(([n, label]) => `${esc(n)} ${esc(label)}`)
      .join(", ") || '<span class="muted">no changes</span>'
  );
}

const ALERT_TEXT = {
  core_over_capacity: "Core ring is over its cap",
  exterior_stagnant: "Exterior notes are not moving inward",
};

function verdictText(v) {
  const d = v.verdict || {};
  const what = d.relation || d.resolution || d.action || d.verdict || v.job;
  const conf = typeof d.confidence === "number" ? ` (${Math.round(d.confidence * 100)}%)` : "";
  const why = typeof d.reasoning === "string" ? d.reasoning : "";
  return `${esc(what)}${esc(conf)}${why ? `<div class="muted small">${esc(why.length > 160 ? `${why.slice(0, 157)}…` : why)}</div>` : ""}`;
}

async function showMorning() {
  const el = $("morning-body");
  const hours = state.morningHours || 24;
  for (const b of document.querySelectorAll("#md-buttons .btn"))
    b.classList.toggle("on", Number(b.dataset.md) === hours);
  let d;
  try {
    d = await api("GET", `/api/v1/dashboards/morning-diff?since_hours=${hours}`);
    if (!d?.totals) throw Object.assign(new Error("no morning diff API"), { status: 404 });
  } catch (err) {
    el.innerHTML = `<p class="muted">${err.status === 404 ? "This server does not offer the Morning diff yet (it needs the CC-6 API)." : esc(err.message)}</p>`;
    return;
  }
  const t = d.totals;
  const stat = (label, value, small = "") =>
    `<div><dt>${esc(label)}</dt><dd>${esc(value)}${small ? `<small>${esc(small)}</small>` : ""}</dd></div>`;
  const moved = t.exterior_to_connective + t.connective_to_core + t.core_to_connective;
  const extra = [
    t.runs_dry ? `${t.runs_dry} dry` : "",
    t.runs_failed ? `${t.runs_failed} failed` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const rn = d.rings_now;
  el.innerHTML = `
    <p class="muted">From ${esc(fmtDate(d.since))} to ${esc(fmtDate(d.until))}.</p>
    <dl class="stats">
      ${stat("Sleep runs", t.runs, extra)}
      ${stat("Ring moves", moved, `${t.connective_to_core} to core, ${t.exterior_to_connective} to connective, ${t.core_to_connective} out of core`)}
      ${stat("Held by the floor", t.promotion_floor_held, "promotions paused")}
      ${stat("Tags merged", t.tags_aliased, `${t.hubs_flagged} hub tags flagged`)}
      ${stat("Quarantined / pruned", `${t.noise_quarantined} / ${t.pruned}`)}
      ${stat("Links faded / cut", `${t.edges_decayed} / ${t.edges_pruned}`)}
      ${stat("New for review", d.review_opened)}
    </dl>
    <p class="muted small">Now: ${esc(rn.core)} core, ${esc(rn.connective)} connective, ${esc(rn.exterior)} exterior notes.</p>
    <div id="md-floor" class="floor-box hidden"></div>
    <h2>Alerts</h2><table class="t cards" id="md-alerts"></table>
    <h2>Sleep runs</h2><table class="t cards" id="md-runs"></table>
    <h2>Ring moves <span class="muted small">(${esc(d.ring_changes_total)})</span></h2><table class="t cards" id="md-rings"></table>
    <h2>Tag hygiene</h2><table class="t cards" id="md-tags"></table>
    <h2>Teacher verdicts</h2>
    <p class="muted small">${
      Object.entries(d.verdicts_by_status)
        .map(([k, n]) => `${esc(n)} ${esc(k.replace("_", " "))}`)
        .join(" · ") || "None in this window."
    }</p>
    <table class="t cards" id="md-verdicts"></table>`;
  renderFloorMeter($("md-floor"), d.floor);
  table(
    $("md-alerts"),
    ["When", "Alert", "Level"],
    d.alerts.map((a) => {
      const names = (a.payload?.alerts || []).map((x) => ALERT_TEXT[x.alert] || x.alert);
      return `<tr><td>${esc(ago(a.created_at))}</td><td>${esc(names.join("; ") || a.event_type)}</td><td><span class="${a.severity === "warn" ? "warn" : "bad"}">${esc(a.severity)}</span></td></tr>`;
    }),
    "No alerts.",
  );
  table(
    $("md-runs"),
    ["Started", "Trigger", "Jobs", "Result", "Changes"],
    d.runs.map(
      (r) =>
        `<tr><td title="${esc(fmtDate(r.created_at))}">${esc(ago(r.created_at))}</td><td>${esc(r.trigger)}</td><td class="small">${esc(r.jobs.join(", "))}</td>
         <td>${r.status === "failed" ? `<span class="bad">failed</span>${r.error ? `<div class="muted small">${esc(r.error.slice(0, 160))}</div>` : ""}` : r.status === "completed" ? '<span class="ok">done</span>' : esc(r.status)}${r.dry_run ? ' <span class="pill">dry run</span>' : ""}${r.teacher_mode && r.teacher_mode !== "none" ? `<div class="muted small">teacher ${esc(r.teacher_mode)}${r.stage ? `, ${esc(r.stage)}` : ""}</div>` : ""}</td>
         <td class="small">${r.status !== "completed" ? "" : r.dry_run ? `<span class="muted">Would have: ${runChanges(r.stats)}</span>` : runChanges(r.stats)}</td></tr>`,
    ),
    "The sleep cycle has not run in this window.",
  );
  table(
    $("md-rings"),
    ["Note", "Now in", "Moved"],
    d.ring_changes.map(
      (n) =>
        `<tr><td>${citeBtn(n.id, n.title)}</td><td>${esc(RING_NAME[n.ring === "connective" ? "active" : n.ring === "exterior" ? "perimeter" : n.ring] || n.ring)}</td><td>${esc(ago(n.ring_changed_at))}</td></tr>`,
    ),
    "No note changed ring.",
  );
  table(
    $("md-tags"),
    ["Tag", "Change", "When"],
    [
      ...d.tags_aliased.map(
        (x) =>
          `<tr><td>${esc(x.name)}</td><td>Merged into <strong>${esc(x.canonical_name || "?")}</strong></td><td>${esc(ago(x.aliased_at))}</td></tr>`,
      ),
      ...d.hubs_flagged.map(
        (x) =>
          `<tr><td>${esc(x.name)}</td><td><span class="warn">Hub tag</span> <span class="muted small">on too many notes to be useful</span></td><td>${esc(ago(x.hub_flagged_at))}</td></tr>`,
      ),
    ],
    "No tag changes.",
  );
  table(
    $("md-verdicts"),
    ["Job", "Verdict", "Teacher", "Status", "When"],
    d.verdicts.map(
      (v) =>
        `<tr><td>${esc(v.job)}</td><td>${verdictText(v)}</td><td class="small">${esc(v.teacher_mode || "")} ${esc(v.teacher_model || "")}</td><td>${v.status === "review" ? '<a href="#audit">waiting for review</a>' : esc(v.status.replace("_", " "))}</td><td>${esc(ago(v.decided_at || v.created_at))}</td></tr>`,
    ),
    "No verdicts.",
  );
}

// ---------------------------------------------------------------------------
// CC-6 Audit history (GET /v1/governance/audit)
// ---------------------------------------------------------------------------

const AUDIT_PAGE = 100;

async function showAudit(more = false) {
  const status = $("audit-status").value;
  const q = new URLSearchParams({ status, limit: String(AUDIT_PAGE) });
  if (more && state.auditNext) q.set("before", state.auditNext);
  try {
    const r = await api("GET", `/v1/governance/audit?${q}`);
    // A static host answers unknown paths with the SPA page, not a 404.
    if (!Array.isArray(r?.pending_escalations))
      throw Object.assign(new Error("no audit API"), { status: 404 });
    state.audit = more ? [...(state.audit || []), ...r.pending_escalations] : r.pending_escalations;
    state.auditNext = r.next_before;
    state.auditError = null;
  } catch (err) {
    state.audit = [];
    state.auditNext = null;
    state.auditError =
      err.status === 404
        ? "Audit history is not available on this server."
        : `Audit history: ${err.message}`;
  }
  renderAudit();
}

function renderAudit() {
  const f = $("audit-search").value.trim().toLowerCase();
  const rows = (state.audit || []).filter(
    (a) =>
      !f || `${a.action} ${a.actor} ${a.reason || ""} ${a.target_table}`.toLowerCase().includes(f),
  );
  table(
    $("audit-table"),
    [{ t: "#", cls: "num" }, "When", "Action", "Target", "By", "Reason", "Review"],
    rows.map((a) => {
      const target =
        a.target_table === "atomic_notes" && a.target_id
          ? citeBtn(a.target_id, titleOf(a.target_id))
          : `${esc(a.target_table)}${a.target_id ? ` <span class="mono small">${esc(String(a.target_id).slice(0, 8))}</span>` : ""}`;
      const review = a.resolution
        ? `<span class="ok">${esc(a.resolution.action.replace("_", " "))}</span><div class="muted small">${esc(a.resolution.actor)}, ${esc(ago(a.resolution.created_at))}</div>`
        : a.requires_review
          ? '<span class="warn">waiting</span>'
          : "";
      return `<tr><td class="num mono">${esc(a.audit_id)}</td><td title="${esc(fmtDate(a.created_at))}">${esc(ago(a.created_at))}</td><td class="mono small">${esc(a.action)}</td><td>${target}</td><td class="small">${esc(a.actor)}</td><td class="small">${esc(a.reason || "")}</td><td>${review}</td></tr>`;
    }),
    state.auditError || (f ? "No rows match the filter." : "No audit rows."),
  );
  $("audit-more").classList.toggle("hidden", !state.auditNext);
}

function renderSimFeed() {
  table(
    $("sim-feed"),
    ["Sent", "Platform", "Message", "Result", "Reply"],
    state.simFeed.map(
      ({
        req,
        res,
      }) => `<tr><td>${esc(new Date(req.timestamp).toLocaleTimeString())}</td><td>${esc(req.platform)}</td><td>${esc(req.text)}</td>
        <td>${esc(res.status)}${res.sandbox ? ' <span class="pill">this demo</span>' : ""}${res.reason ? `<div class="muted small">${esc(res.reason)}</div>` : ""}${res.note_id ? ` ${citeBtn(res.note_id, "note")}` : ""}${(res.cited || []).map((n) => ` ${citeBtn(n.id, n.title)}`).join("")}</td>
        <td>${res.response_action ? `<div class="doc" style="min-height:0;padding:2px 10px">${markdown(res.response_action.body_markdown)}</div>` : ""}${res.escalation_id ? `<a href="#review?item=${encodeURIComponent(res.escalation_id)}">Sent to the review queue</a>` : ""}</td></tr>`,
    ),
    "Nothing sent yet.",
  );
}

// ---------------------------------------------------------------------------
// UX-25: Channels "Send" and Clean-up "Run now" on the read-only demo, simulated
// in this tab like the UX-14 approvals. Nothing is sent to the server.
// ---------------------------------------------------------------------------

/** The holding reply a real server sends (HOLDING_REPLY_TEXT in packages/sme/src/escalation.ts). */
const HOLDING_REPLY =
  "Checking with the leadership team, I'll update you right here once confirmed.";

/** A note's title from the loaded graph, for labelling citations by id. */
const titleOf = (id) => state.graph?.nodes.find((n) => n.id === id)?.title;
/** The loaded graph's note with this title (recordings refer to notes by title). */
const nodeByTitle = (t) => state.graph?.nodes.find((n) => n.title === t);

/** What /api/v1/events/ingest would answer, from the sandbox and the recordings. */
async function simulateIngest(req) {
  const base = { event_id: req.event_id, sandbox: true };
  if (req.event_type === "passive_message")
    return {
      ...base,
      status: "processed",
      reason:
        "A real server saves a statement as a new note for the nightly clean-up to sort. This demo does not store it.",
    };
  if (req.event_type === "approval_action")
    return {
      ...base,
      status: "dropped",
      reason: "In this demo, approve answers in the Review queue.",
    };
  await loadReplay();
  if (!state.graph) await loadGraph(500).catch(() => null);
  const reply = (body) => ({
    action_type: "thread_reply",
    target_platform: req.platform,
    channel_id: req.channel_id,
    thread_id: req.thread_id,
    recipient_user_id: req.platform_user_id,
    body_markdown: body,
  });
  const mine = sandboxMatch(req.text);
  if (mine)
    return {
      ...base,
      status: "processed",
      reason: "Answered from the rule you approved in this demo.",
      response_action: reply(mine.answer),
      cited: [{ id: mine.note_id, title: "your locked note" }],
    };
  const rec = findReplay(req.text);
  const done = rec?.events.find((e) => e.event === "complete")?.data;
  if (done?.citation_ids?.length) {
    const text = rec.events
      .filter((e) => e.event === "delta")
      .map((e) => e.data.token)
      .join("")
      .trim();
    return {
      ...base,
      status: "processed",
      reason: `Recorded answer from real models (${replay.embedder}, ${replay.chat}).`,
      response_action: reply(text),
      cited: (done.cited_notes || [])
        .map((n) => nodeByTitle(n.title))
        .filter(Boolean)
        .map((n) => ({ id: n.id, title: n.title })),
    };
  }
  // Not answerable here: the question goes to the queue, as on a real server.
  // A question already waiting there is pointed at, not queued twice.
  const pending = await loadEscalations("pending");
  let e = pending.find((x) => norm(x.question || x.employee_question || "") === norm(req.text));
  if (!e) {
    e = {
      id: `demo-${Date.now().toString(36)}`,
      question: req.text,
      employee_question: req.text,
      status: "pending",
      routed_platform: req.platform,
      created_at: new Date().toISOString(),
      detected_gap: rec
        ? "No existing memory covers this question."
        : "Sent to a person: in this demo only the suggested questions have recorded answers.",
      candidate_note_ids: [],
    };
    sandbox.queued.unshift(e);
    sandbox.save();
    setPendingBadge(pending.length + 1);
  }
  return {
    ...base,
    status: "escalated",
    reason: rec ? "Memory does not cover this question." : "No recorded answer for this question.",
    escalation_id: e.id,
    response_action: reply(HOLDING_REPLY),
  };
}

/**
 * The clean-up the demo corpus is built for (scripts/demo/corpus.ts): merge two
 * near-duplicates into the notes they repeat, flag the old free-trial page that
 * contradicts the current one. Notes are found by title in the loaded graph.
 */
const DEMO_MERGES = [
  ["Chat hours", "Support hours"],
  ["Resetting passwords", "Password resets"],
];
const DEMO_CONFLICTS = [["Free trial length (old wiki page)", "Free trial"]];

async function simulateCleanup() {
  if (!state.graph) await loadGraph(500).catch(() => null);
  const pairs = (list) =>
    list.map(([a, b]) => [nodeByTitle(a), nodeByTitle(b)]).filter(([a, b]) => a && b);
  const merges = pairs(DEMO_MERGES);
  const conflicts = pairs(DEMO_CONFLICTS);
  if (!merges.length && !conflicts.length) {
    toast("This demo's notes have nothing for a clean-up to change.", "err");
    return;
  }
  const now = new Date().toISOString();
  sandbox.cleanup = {
    run_id: `demo${Date.now().toString(16)}`,
    started_at: now,
    completed_at: now,
    nodes_merged: merges.length,
    nodes_promoted: 0,
    nodes_decayed: 0,
    conflicts_flagged: conflicts.length,
    sandbox: true,
    diff_summary: {
      clusters_processed: merges.length + conflicts.length,
      merged_note_ids: merges.map(([dup]) => dup.id),
      promoted_note_ids: [],
      decayed_note_ids: [],
      contradiction_edges: conflicts.map(([a, b]) => ({
        source_note_id: a.id,
        target_note_id: b.id,
      })),
      tags_normalized: 0,
      wiki_slugs_updated: [],
      tier1_promotion_candidates: [],
      stale_doc_sections: [],
      workflow_friction_bottlenecks: [],
    },
  };
  sandbox.save();
  toast("Clean-up finished (simulated in this tab)");
  showCleanup();
}

// ---------------------------------------------------------------------------
// CC-2 Setup wizard & Settings (profile, encrypted secrets, teacher, escalation)
// ---------------------------------------------------------------------------

const WIZ = ["Profile", "Models & keys", "Invite team", "Add knowledge", "Go live"];

const ESC_PRESETS = {
  none: {
    label: "None (fast model only)",
    mode: "none",
    endpoint_kind: "openai_compatible",
    endpoint_url: "",
    model_id: "",
    model_family: "",
  },
  local_qwen30b: {
    label: "Local Qwen3-30B-A3B (llama.cpp / vLLM)",
    mode: "shadow",
    endpoint_kind: "openai_compatible",
    endpoint_url: "http://127.0.0.1:8083",
    model_id: "Qwen3-30B-A3B",
    model_family: "qwen",
  },
  local_ollama: {
    label: "Local llama.cpp / Ollama (7B–14B)",
    mode: "shadow",
    endpoint_kind: "openai_compatible",
    endpoint_url: "http://127.0.0.1:11434/v1",
    model_id: "mistral-small:latest",
    model_family: "mistral",
  },
  hosted_openai: {
    label: "Hosted OpenAI-compatible (OpenAI / Mistral / OpenRouter)",
    mode: "shadow",
    endpoint_kind: "openai_compatible",
    endpoint_url: "https://api.openai.com/v1",
    model_id: "gpt-4o-mini",
    model_family: "gpt",
  },
  hosted_anthropic: {
    label: "Hosted Anthropic (requires non-Claude teacher)",
    mode: "shadow",
    endpoint_kind: "anthropic",
    endpoint_url: "https://api.anthropic.com",
    model_id: "claude-sonnet-4-5",
    model_family: "claude",
  },
  stub: {
    label: "Deterministic stub (testing & verification)",
    mode: "shadow",
    endpoint_kind: "stub",
    endpoint_url: "",
    model_id: "stub-escalation-v1",
    model_family: "stub",
  },
};

async function loadSettingsState() {
  const [prof, sec, teach, esc] = await Promise.all([
    api("GET", "/api/v1/settings/profile").catch(() => null),
    api("GET", "/api/v1/secrets").catch(() => null),
    api("GET", "/api/v1/settings/teacher").catch(() => null),
    api("GET", "/api/v1/settings/escalation").catch(() => null),
  ]);
  if (prof) {
    state.profile = prof.profile;
    state.secretsEncConfigured = Boolean(prof.secrets_encryption_configured);
  }
  if (sec) {
    state.secrets = sec.secrets || [];
    state.secretsEncConfigured = Boolean(sec.encryption_configured);
  }
  if (teach) state.teacher = teach;
  if (esc) state.escalation = esc;
}

function fmtTestResult(tr) {
  if (!tr) return '<span class="muted">Not tested yet</span>';
  if (tr.ok) {
    return `<span class="ok">Pass</span> · TTFT ${esc(tr.ttft_ms ?? "–")} ms · ${esc(tr.tokens_per_sec ?? "–")} tok/s · ${esc(tr.total_ms)} ms${tr.output_preview ? `<br><span class="muted small">${esc(tr.output_preview)}</span>` : ""}`;
  }
  return `<span class="bad">Failed</span> · ${esc(tr.error || "unknown error")}`;
}

function escalationFormHtml(prefix, escData) {
  const p = escData?.policy || {
    mode: "none",
    endpoint_kind: "openai_compatible",
    endpoint_url: "",
    model_id: "",
    model_family: "",
    secret_name: "escalation_api_key",
    credential_ref: "",
    triggers: {
      on_contradictions: true,
      on_max_hops: true,
      on_ambiguity: true,
      ambiguity_margin: 0.15,
    },
    timeout_ms: 15000,
    max_output_tokens: 512,
    max_escalations_per_hour: 60,
    monthly_token_cap: 2000000,
    external_egress_consent: false,
    last_test_at: null,
    last_test_result: null,
  };
  const keyStatus = escData?.key_status || "not_required";
  const presets = Object.entries(ESC_PRESETS)
    .map(([k, v]) => `<option value="${esc(k)}">${esc(v.label)}</option>`)
    .join("");
  return `
    <div class="form-grid" data-esc-form="${esc(prefix)}">
      <label class="full">Preset
        <select id="${prefix}-preset">
          <option value="">Choose a preset…</option>
          ${presets}
        </select>
      </label>
      <label>Mode
        <select id="${prefix}-mode"${ro()}>
          <option value="none"${p.mode === "none" ? " selected" : ""}>none (disabled)</option>
          <option value="shadow"${p.mode === "shadow" ? " selected" : ""}>shadow (log only, fast served)</option>
          <option value="live"${p.mode === "live" ? " selected" : ""}>live (escalate on triggers)</option>
        </select>
      </label>
      <label>Adapter
        <select id="${prefix}-kind"${ro()}>
          <option value="openai_compatible"${p.endpoint_kind === "openai_compatible" ? " selected" : ""}>openai_compatible</option>
          <option value="anthropic"${p.endpoint_kind === "anthropic" ? " selected" : ""}>anthropic</option>
          <option value="stub"${p.endpoint_kind === "stub" ? " selected" : ""}>stub</option>
        </select>
      </label>
      <label class="full">Endpoint URL
        <input id="${prefix}-url" value="${esc(p.endpoint_url || "")}" placeholder="http://127.0.0.1:8083 or https://api.openai.com/v1"${ro()} />
      </label>
      <label>Model ID
        <input id="${prefix}-model" value="${esc(p.model_id || "")}" placeholder="Qwen3-30B-A3B or gpt-4o-mini"${ro()} />
      </label>
      <label>Model family
        <input id="${prefix}-family" value="${esc(p.model_family || "")}" placeholder="qwen, mistral, gpt, gemini..."${ro()} />
      </label>
      <label>API key (stored encrypted, write-only)
        <input id="${prefix}-apikey" type="password" autocomplete="off" placeholder="${keyStatus === "found" ? "key stored — paste to rotate" : "paste API key (optional for local)"}"${ro()} />
      </label>
      <label>Secret name / env ref fallback
        <input id="${prefix}-credref" value="${esc(p.credential_ref || "")}" placeholder="optional ENV_VAR_NAME"${ro()} />
      </label>
      <label>Timeout (ms)
        <input id="${prefix}-timeout" type="number" min="500" max="120000" value="${esc(p.timeout_ms)}"${ro()} />
      </label>
      <label>Max escalations / hour
        <input id="${prefix}-maxhour" type="number" min="0" max="100000" value="${esc(p.max_escalations_per_hour)}"${ro()} />
      </label>
      <label>Monthly token cap
        <input id="${prefix}-cap" type="number" min="0" max="1000000000" value="${esc(p.monthly_token_cap)}"${ro()} />
      </label>
      <fieldset class="full checks">
        <legend class="muted small">Escalation triggers (all on by default)</legend>
        <label><input type="checkbox" id="${prefix}-tr-contra"${p.triggers?.on_contradictions !== false ? " checked" : ""}${ro()} /> Contradictions</label>
        <label><input type="checkbox" id="${prefix}-tr-hops"${p.triggers?.on_max_hops !== false ? " checked" : ""}${ro()} /> 3-hop traversal</label>
        <label><input type="checkbox" id="${prefix}-tr-ambig"${p.triggers?.on_ambiguity !== false ? " checked" : ""}${ro()} /> Route ambiguity</label>
      </fieldset>
      <label class="full inline">
        <input type="checkbox" id="${prefix}-consent"${p.external_egress_consent ? " checked" : ""}${ro()} />
        I consent to sending retrieved memory notes to this external hosted endpoint (required for hosted shadow/live).
      </label>
      <div class="full toolbar">
        <button class="btn pri" type="button" data-esc-save="${esc(prefix)}"${ro()}>Save escalation policy</button>
        <button class="btn" type="button" data-esc-test="${esc(prefix)}"${ro()}>Test connection</button>
        <span class="pill">Key: ${esc(keyStatus)}</span>
      </div>
      <div class="full note" id="${prefix}-test-out">${fmtTestResult(p.last_test_result)}</div>
    </div>`;
}

async function saveEscalationFromForm(prefix) {
  if (!writable()) return false;
  const apiKey = $(`${prefix}-apikey`)?.value?.trim();
  const kind = $(`${prefix}-kind`).value;
  const url = $(`${prefix}-url`).value.trim() || null;
  const modelId = $(`${prefix}-model`).value.trim() || null;
  const modelFamily = $(`${prefix}-family`).value.trim().toLowerCase() || null;
  const credRef = $(`${prefix}-credref`).value.trim() || null;
  const mode = $(`${prefix}-mode`).value;
  const consent = Boolean($(`${prefix}-consent`).checked);

  let secretName = state.escalation?.policy?.secret_name || null;
  if (apiKey) {
    const provider =
      kind === "anthropic"
        ? "anthropic"
        : url?.includes("openai.com")
          ? "openai"
          : url?.includes("mistral.ai")
            ? "mistral"
            : url?.includes("openrouter")
              ? "openrouter"
              : "custom";
    await api("PUT", "/api/v1/secrets/escalation_api_key", { provider, value: apiKey });
    secretName = "escalation_api_key";
    $(`${prefix}-apikey`).value = "";
  }

  await api("PUT", "/api/v1/settings/escalation", {
    mode,
    endpoint_kind: kind,
    endpoint_url: url,
    model_id: modelId,
    model_family: modelFamily,
    secret_name: secretName,
    credential_ref: credRef,
    timeout_ms: Number($(`${prefix}-timeout`).value) || 15000,
    max_escalations_per_hour: Number($(`${prefix}-maxhour`).value) || 60,
    monthly_token_cap: Number($(`${prefix}-cap`).value) || 2000000,
    external_egress_consent: consent,
    triggers: {
      on_contradictions: Boolean($(`${prefix}-tr-contra`).checked),
      on_max_hops: Boolean($(`${prefix}-tr-hops`).checked),
      on_ambiguity: Boolean($(`${prefix}-tr-ambig`).checked),
    },
  });
  await loadSettingsState();
  toast("Escalation policy saved", "ok");
  return true;
}

async function testEscalationFromForm(prefix) {
  if (!writable()) return;
  const out = $(`${prefix}-test-out`);
  if (out) out.innerHTML = '<span class="muted">Running canary streaming check…</span>';
  const apiKey = $(`${prefix}-apikey`)?.value?.trim();
  let secretName = state.escalation?.policy?.secret_name || null;
  if (apiKey) {
    await api("PUT", "/api/v1/secrets/escalation_api_key", { provider: "custom", value: apiKey });
    secretName = "escalation_api_key";
    $(`${prefix}-apikey`).value = "";
  }
  const kind = $(`${prefix}-kind`).value;
  const res = await api("POST", "/api/v1/settings/escalation/test", {
    endpoint_kind: kind,
    endpoint_url: $(`${prefix}-url`).value.trim() || null,
    model_id: $(`${prefix}-model`).value.trim() || null,
    model_family: $(`${prefix}-family`).value.trim().toLowerCase() || null,
    secret_name: secretName,
    credential_ref: $(`${prefix}-credref`).value.trim() || null,
    timeout_ms: Number($(`${prefix}-timeout`).value) || 15000,
  });
  if (out) out.innerHTML = fmtTestResult(res.test);
  await loadSettingsState();
  toast(
    res.test.ok ? "Escalation canary passed" : "Escalation canary failed",
    res.test.ok ? "ok" : "err",
  );
}

function applyEscalationPreset(prefix, key) {
  const preset = ESC_PRESETS[key];
  if (!preset) return;
  $(`${prefix}-mode`).value = preset.mode;
  $(`${prefix}-kind`).value = preset.endpoint_kind;
  $(`${prefix}-url`).value = preset.endpoint_url;
  $(`${prefix}-model`).value = preset.model_id;
  $(`${prefix}-family`).value = preset.model_family;
}

async function renderWizard() {
  const s = state.wizStep;
  $("wiz-step-label").textContent =
    `Step ${s} of ${WIZ.length}. Everything here can be changed later in Settings.`;
  $("wiz-steps").innerHTML = WIZ.map(
    (n, i) =>
      `<li><button type="button" data-step="${i + 1}" class="${i + 1 < s ? "done" : ""}"${i + 1 === s ? ' aria-current="step"' : ""}>${i + 1}. ${esc(n)}</button></li>`,
  ).join("");
  $("wiz-back").disabled = s === 1;
  $("wiz-next").textContent = s === WIZ.length ? "Complete setup" : "Next";
  const body = $("wiz-body");
  const roNote =
    s > 1 && isReadOnly()
      ? `<p class="banner info">Connected to the read-only public demo: you can look, but saving changes is off. <a href="#setup" data-step="1">Go back to step 1</a> to connect your own server.</p>`
      : "";
  if (s === 1 && isReadOnly()) {
    body.innerHTML = `<h2>Build your own expert</h2>
      <p>This demo is read-only. Your own expert runs on a server you control, with your notes and real models. On a machine with Docker:</p>
      <ol class="build-steps">
        <li><strong>Get the code</strong><pre><code>git clone https://github.com/justin-harvey/zgres
cd zgres</code></pre></li>
        <li><strong>Start it</strong><pre><code>ZG_SME_ENABLED=true ZG_CORS_ORIGINS=${esc(location.origin)} deploy/quickstart.sh</code></pre>
          <span class="muted small">The first run downloads about 2.6 GB of models. Your notes stay on your machine.</span></li>
        <li><strong>Connect this page</strong> to it below: <code>http://localhost:8787</code> as the API base URL, and the <code>ZG_TOKEN</code> value from <code>deploy/.quickstart.env</code> as the token.</li>
      </ol>
      <h2>Already running? Connect it</h2>
      <div class="form-grid narrow">
        <label class="full">Expert name <input id="wiz-name" value="${esc(localStorage.getItem("zg_expert_name") || "")}" placeholder="Support handbook" /></label>
        <label class="full">API base URL <input id="wiz-base" value="" placeholder="http://localhost:8787" /></label>
        <label class="full">API token <input id="wiz-token" type="password" autocomplete="off" value="" placeholder="ZG_TOKEN from deploy/.quickstart.env" /></label>
        <div class="full"><button class="btn" type="button" id="wiz-test">Save and test connection</button> <span id="wiz-test-out" class="muted"></span></div>
      </div>
      <p class="note">The URL and token are kept in this browser tab only (session storage). This page only talks to the server you enter.</p>`;
  } else if (s === 1) {
    await loadSettingsState();
    const prof = state.profile;
    const ownerName = state.me?.user?.display_name || "";
    body.innerHTML = `<h2>Workspace &amp; owner profile</h2>
      <div class="form-grid narrow">
        <label class="full">SME name <input id="wiz-name" value="${esc(prof?.name || localStorage.getItem("zg_expert_name") || "")}" placeholder="Acme Support SME"${ro()} /></label>
        <label>Domain <input id="wiz-domain" value="${esc(prof?.domain || "")}" placeholder="SaaS support, Ops, Legal..."${ro()} /></label>
        <label>Owner display name <input id="wiz-owner-name" value="${esc(ownerName)}" placeholder="Your name"${ro()} /></label>
        <label class="full">Description <textarea id="wiz-desc" rows="2" placeholder="What this SME knows and who it serves"${ro()}>${esc(prof?.description || "")}</textarea></label>
        <div class="full"><button class="btn pri" type="button" id="wiz-save-profile"${ro()}>Save profile</button></div>
      </div>
      <details class="own"${!state.me || isReadOnly() ? " open" : ""} style="margin-top:16px">
        <summary>Server connection (self-hosted or API key)</summary>
        <div class="form-grid narrow" style="margin-top:8px">
          <label class="full">API base URL <input id="wiz-base" value="${esc(state.baseUrl)}" placeholder="blank = this site" /></label>
          <label class="full">API token <input id="wiz-token" type="password" autocomplete="off" value="${esc(state.token)}" placeholder="blank = signed-in session or demo" /></label>
          <div class="full"><button class="btn" type="button" id="wiz-test">Save and test connection</button> <span id="wiz-test-out" class="muted"></span></div>
        </div>
        <p class="note">To run your own server with Docker: <code>ZG_SME_ENABLED=true ZG_CORS_ORIGINS=${esc(location.origin)} deploy/quickstart.sh</code></p>
      </details>`;
  } else if (s === 2) {
    await loadSettingsState();
    const tp = state.teacher?.policy;
    const tkStatus = state.teacher?.key_status || "missing";
    body.innerHTML = `<h2>1. Default online models</h2>
      <table class="t" id="wiz-models"></table>
      <h2>2. Nightly clean-up teacher (Claude)</h2>
      <div class="form-grid narrow">
        <label>Claude API key (encrypted, write-only)
          <input id="wiz-claude-key" type="password" autocomplete="off" placeholder="${tkStatus === "found" ? "key stored — paste to rotate" : "sk-ant-..."}"${ro()} />
        </label>
        <label>Teacher mode
          <select id="wiz-teacher-mode"${ro()}>
            <option value="api"${(tp?.teacher_mode || "api") === "api" ? " selected" : ""}>api (Claude)</option>
            <option value="local"${tp?.teacher_mode === "local" ? " selected" : ""}>local</option>
            <option value="none"${tp?.teacher_mode === "none" ? " selected" : ""}>none (deterministic only)</option>
          </select>
        </label>
        <label class="full inline">
          <input type="checkbox" id="wiz-teacher-consent"${tp?.external_teacher_consent ? " checked" : ""}${ro()} />
          I consent to sending masked note pairs to the external teacher for nightly clean-up.
        </label>
        <div class="full toolbar">
          <button class="btn" type="button" id="wiz-save-teacher"${ro()}>Save teacher settings</button>
          <span class="pill">Key: ${esc(tkStatus)}</span>
        </div>
      </div>
      <h2>3. Escalation model (two-tier cascade)</h2>
      <p class="muted small">Answers normally use the fast local model. On contradictions, 3-hop paths, or ambiguous hubs, recall can escalate to a stronger cross-family model.</p>
      ${escalationFormHtml("wiz-esc", state.escalation)}`;
    checkHealth().then((h) => table($("wiz-models"), ["Role", "Model", "State"], modelRows(h)));
  } else if (s === 3) {
    const activeTenant = state.tenantId || state.me?.tenants?.[0]?.tenant_id || "";
    body.innerHTML = `<h2>Invite teammates</h2>
      <p class="muted small">Owners and admins can manage settings and approve knowledge. Members can ask questions and browse memory. You can skip this step and invite teammates later in Account &amp; team.</p>
      <div class="form-grid narrow">
        <label>User ID (Auth sub) <input id="wiz-mem-uid" placeholder="user-uuid"${ro()} /></label>
        <label>Email <input id="wiz-mem-email" type="email" placeholder="teammate@company.com"${ro()} /></label>
        <label>Display name <input id="wiz-mem-name" placeholder="optional"${ro()} /></label>
        <label>Role
          <select id="wiz-mem-role"${ro()}>
            <option value="member">member</option>
            <option value="admin">admin</option>
            <option value="owner">owner</option>
          </select>
        </label>
        <div class="full"><button class="btn pri" type="button" id="wiz-invite-btn"${ro()}>Invite teammate</button></div>
      </div>
      <table class="t cards" id="wiz-members-table" style="margin-top:12px"></table>`;
    if (activeTenant) {
      api("GET", `/api/v1/tenants/${encodeURIComponent(activeTenant)}/members`)
        .then((res) =>
          table(
            $("wiz-members-table"),
            ["Member", "Email", "Role"],
            (res.members || []).map(
              (m) =>
                `<tr><td>${esc(m.display_name || m.user_id)}</td><td>${esc(m.email)}</td><td><span class="pill">${esc(m.role)}</span></td></tr>`,
            ),
            "Only you so far.",
          ),
        )
        .catch(() => {});
    }
  } else if (s === 4) {
    const popTab = state.wizPopTab || "documents";
    const isInt = popTab === "interview";
    const isPlat = popTab === "platforms";
    const isDocs = !isInt && !isPlat;
    body.innerHTML = `<div class="toolbar review-tabs" role="tablist" aria-label="Populate methods">
        <button class="btn${isDocs ? " on" : ""}" type="button" role="tab" data-wiz-pop-tab="documents" aria-selected="${String(isDocs)}">Documents</button>
        <button class="btn${isInt ? " on" : ""}" type="button" role="tab" data-wiz-pop-tab="interview" aria-selected="${String(isInt)}">Interview</button>
        <button class="btn${isPlat ? " on" : ""}" type="button" role="tab" data-wiz-pop-tab="platforms" aria-selected="${String(isPlat)}">Platforms</button>
      </div>
      <div id="wiz-floor-box" class="floor-box hidden" aria-live="polite"></div>
      <div id="wiz-pop-platforms" class="${isPlat ? "" : "hidden"}"></div>
      <div id="wiz-pop-docs" class="${isDocs ? "" : "hidden"}">
        <p>Upload a handbook or SOP (<code>.md</code>, <code>.txt</code>, <code>.html</code>, <code>.docx</code>, <code>.pdf</code>) or paste text below. Sections are chunked by heading and extracted into the Review Queue. Approving proposals writes <code>human_verified</code> notes toward the 15% ground-truth floor.</p>
        <div class="drop" id="wiz-drop">Drop files here, or <label style="display:inline"><u>choose files</u><input type="file" id="wiz-files" accept=".txt,.md,.markdown,.html,.htm,.docx,.pdf,text/plain,text/markdown,text/html,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" multiple class="sr"${ro()} /></label></div>
        <div id="wiz-file-list" class="muted small" style="margin:6px 0"></div>
        <textarea id="wiz-text" rows="8" style="width:100%"${ro()} placeholder="# Refunds&#10;Refunds are accepted up to 30 days after delivery.&#10;&#10;# Shipping&#10;Orders ship within 2 business days."></textarea>
        <div class="toolbar" style="margin-top:8px">
          <label class="inline grow">Tags <input id="wiz-tags" placeholder="comma separated, optional" /></label>
          <label class="inline small"><input type="checkbox" id="wiz-use-claude"${ro()} /> Use Claude extractor (consent)</label>
          <span id="wiz-count" class="muted">0 notes</span>
          <button class="btn pri" type="button" id="wiz-extract"${ro()}>Extract to review queue</button>
          <button class="btn" type="button" id="wiz-add"${ro()}>Quick add directly</button>
        </div>${isReadOnly() ? `<p class="muted small">${RO_HINT}</p>` : ""}
        <div id="wiz-import-summary" style="margin-top:10px"></div>
        <table class="t" id="wiz-results"></table>
      </div>
      <div id="wiz-pop-interview" class="${isInt ? "" : "hidden"}">
        <p>Answer targeted questions from the onboarding interview agent. Each answer is distilled into proposals in the Review Queue where owners/admins can approve or explicitly <strong>lock as a Tier 1 rule</strong>.</p>
        <div class="toolbar" style="margin-bottom:8px">
          <label class="inline grow">Focus topic <input id="wiz-int-focus" placeholder="optional, e.g. refunds or sla"${ro()} /></label>
          <label class="inline small"><input type="checkbox" id="wiz-int-claude"${ro()} /> Use Claude (consent)</label>
          <button class="btn pri" type="button" id="wiz-int-start"${ro()}>Start interview</button>
          <a class="btn sm ghost" href="#interview">Full Interview view</a>
        </div>
        <div id="wiz-int-chat" class="int-chat hidden" aria-live="polite"></div>
        <div id="wiz-int-reply-wrap" class="hidden">
          <textarea id="wiz-int-answer" rows="3" style="width:100%" placeholder="State the policy, numbers, thresholds, or exceptions..."${ro()}></textarea>
          <div class="toolbar" style="margin-top:6px">
            <button class="btn pri" type="button" id="wiz-int-send"${ro()}>Send answer</button>
            <a class="btn sm ghost" href="#review">Open Review Queue</a>
          </div>
        </div>
        <table class="t cards" id="wiz-int-proposals" style="margin-top:10px"></table>
      </div>`;
    renderWizResults();
    if (!isReadOnly()) {
      api("GET", "/api/v1/review/floor")
        .then((r) => renderFloorMeter($("wiz-floor-box"), r.floor))
        .catch(() => {});
      if (isInt && state.interviewSession) {
        renderInterviewWidgets();
      }
    }
    if (isPlat) {
      renderPlatforms();
    }
  } else {
    body.innerHTML = `<table class="t" id="wiz-check"></table><p style="margin-top:12px"><a href="#ask">Ask it a question</a> or open <a href="#settings">Settings &amp; keys</a> any time.</p>`;
    goLiveChecks();
  }
  if (roNote) body.insertAdjacentHTML("afterbegin", roNote);
}

async function showSettings() {
  const body = $("settings-body");
  if (!body) return;
  await loadSettingsState();
  const shadow = await api(
    "GET",
    "/api/v1/settings/escalation/shadow-report?days=30&limit=10",
  ).catch(() => null);
  state.shadowReport = shadow;
  const prof = state.profile;
  const escPol = state.escalation?.policy;
  const usage = state.escalation?.usage || {
    escalations_last_hour: 0,
    tokens_this_month: 0,
    escalations_this_month: 0,
  };
  const tp = state.teacher?.policy;
  const tkStatus = state.teacher?.key_status || "missing";

  body.innerHTML = `
    <h2>Workspace profile</h2>
    <div class="form-grid narrow">
      <label>SME name <input id="set-name" value="${esc(prof?.name || "")}"${ro()} /></label>
      <label>Domain <input id="set-domain" value="${esc(prof?.domain || "")}" placeholder="e.g. SaaS support"${ro()} /></label>
      <label class="full">Description <textarea id="set-desc" rows="2"${ro()}>${esc(prof?.description || "")}</textarea></label>
      <div class="full"><button class="btn pri" type="button" id="set-save-profile"${ro()}>Save profile</button></div>
    </div>

    <h2>API keys &amp; secrets (write-only)</h2>
    <p class="muted small">Secrets are encrypted with AES-256-GCM envelope encryption (${state.secretsEncConfigured ? '<span class="ok">encryption key active</span>' : '<span class="warn">ZG_SECRETS_KEY not set — env_ref only</span>'}). Values are never shown after saving.</p>
    <table class="t cards" id="set-secrets-table"></table>
    <div class="form-grid narrow" style="margin-top:10px">
      <label>Secret name <input id="set-sec-name" placeholder="claude_api_key or escalation_api_key"${ro()} /></label>
      <label>Provider
        <select id="set-sec-provider"${ro()}>
          <option value="anthropic">anthropic</option>
          <option value="openai">openai</option>
          <option value="mistral">mistral</option>
          <option value="gemini">gemini</option>
          <option value="openrouter">openrouter</option>
          <option value="local">local</option>
          <option value="custom">custom</option>
        </select>
      </label>
      <label class="full">Secret value (paste key) <input id="set-sec-val" type="password" autocomplete="off" placeholder="sk-..."${ro()} /></label>
      <div class="full"><button class="btn pri" type="button" id="set-sec-save"${ro()}>Save / rotate secret</button></div>
    </div>

    <h2>Escalation model (two-tier cascade)</h2>
    <dl class="stats" id="set-esc-stats">
      <div><dt>Mode</dt><dd>${esc(escPol?.mode || "none")}</dd></div>
      <div><dt>Model</dt><dd>${esc(escPol?.model_id || "not set")}</dd></div>
      <div><dt>Family</dt><dd>${esc(escPol?.model_family || "–")}</dd></div>
      <div><dt>Key</dt><dd>${esc(state.escalation?.key_status || "not_required")}</dd></div>
      <div><dt>Last hour</dt><dd>${esc(usage.escalations_last_hour)} / ${esc(escPol?.max_escalations_per_hour ?? 60)}</dd></div>
      <div><dt>Month tokens</dt><dd>${esc(usage.tokens_this_month.toLocaleString())} / ${esc((escPol?.monthly_token_cap ?? 2000000).toLocaleString())}</dd></div>
    </dl>
    <div class="toolbar" style="margin:8px 0">
      <span class="muted small">Quick mode:</span>
      <button class="btn${escPol?.mode === "none" ? " on" : ""}" type="button" data-esc-mode="none"${ro()}>Off (none)</button>
      <button class="btn${escPol?.mode === "shadow" ? " on" : ""}" type="button" data-esc-mode="shadow"${ro()}>Shadow</button>
      <button class="btn${escPol?.mode === "live" ? " on" : ""}" type="button" data-esc-mode="live"${ro()}>Live</button>
    </div>
    ${escalationFormHtml("set-esc", state.escalation)}

    <h2>Escalation shadow report (30 days)</h2>
    <table class="t" id="set-shadow-table"></table>

    <h2>Teacher / nightly clean-up policy</h2>
    <div class="form-grid narrow">
      <label>Teacher mode
        <select id="set-teacher-mode"${ro()}>
          <option value="api"${(tp?.teacher_mode || "api") === "api" ? " selected" : ""}>api</option>
          <option value="agent"${tp?.teacher_mode === "agent" ? " selected" : ""}>agent</option>
          <option value="local"${tp?.teacher_mode === "local" ? " selected" : ""}>local</option>
          <option value="none"${tp?.teacher_mode === "none" ? " selected" : ""}>none</option>
        </select>
      </label>
      <label>Teacher family <input id="set-teacher-family" value="${esc(tp?.teacher_family || "claude")}"${ro()} /></label>
      <label>Stage
        <select id="set-teacher-stage"${ro()}>
          <option value="shadow"${(tp?.stage || "shadow") === "shadow" ? " selected" : ""}>shadow</option>
          <option value="supervised"${tp?.stage === "supervised" ? " selected" : ""}>supervised</option>
        </select>
      </label>
      <label class="inline"><input type="checkbox" id="set-teacher-consent"${tp?.external_teacher_consent ? " checked" : ""}${ro()} /> External teacher consent</label>
      <div class="full toolbar">
        <button class="btn pri" type="button" id="set-save-teacher"${ro()}>Save teacher policy</button>
        <span class="pill">Key: ${esc(tkStatus)}</span>
      </div>
    </div>

    <h2>Policy &amp; key audit history</h2>
    <table class="t" id="set-audit-table"></table>
  `;

  table(
    $("set-secrets-table"),
    ["Name", "Provider", "Storage", "Key", "Updated", ""],
    (state.secrets || []).map(
      (s) =>
        `<tr><td><code>${esc(s.name)}</code></td><td>${esc(s.provider)}</td><td>${esc(s.storage_kind)}${s.env_var_name ? ` (${esc(s.env_var_name)})` : ""}</td><td><code>••••${esc(s.last4)}</code></td><td class="muted">${esc(fmtDate(s.updated_at))}</td><td><button class="btn" type="button" data-del-secret="${esc(s.name)}"${ro()}>Delete</button></td></tr>`,
    ),
    "No secrets stored for this SME yet.",
  );

  table(
    $("set-shadow-table"),
    ["Metric", "Value"],
    shadow && shadow.total_runs > 0
      ? [
          `<tr><td>Total shadow runs</td><td>${esc(shadow.total_runs)} (${esc(shadow.ok_runs)} ok, ${esc(shadow.failed_runs)} failed)</td></tr>`,
          `<tr><td>Triggers</td><td>contradictions: ${esc(shadow.triggers.contradictions)}, max_hops: ${esc(shadow.triggers.max_hops)}, ambiguity: ${esc(shadow.triggers.ambiguity)}</td></tr>`,
          `<tr><td>Avg latency</td><td>fast ${esc(shadow.avg_fast_latency_ms ?? "–")} ms · escalation ${esc(shadow.avg_escalation_latency_ms ?? "–")} ms</td></tr>`,
          `<tr><td>Citation coverage</td><td>fast ${shadow.fast_citation_rate != null ? `${Math.round(shadow.fast_citation_rate * 100)}%` : "–"} · escalation ${shadow.escalation_citation_rate != null ? `${Math.round(shadow.escalation_citation_rate * 100)}%` : "–"}</td></tr>`,
          `<tr><td>Estimated tokens</td><td>${esc(shadow.total_estimated_tokens.toLocaleString())}</td></tr>`,
        ]
      : [],
    "No shadow runs recorded yet. Switch escalation mode to shadow to compare models without affecting answer latency.",
  );

  table(
    $("set-audit-table"),
    ["When", "Actor", "Action", "Target"],
    (state.escalation?.audit_history || []).map(
      (a) =>
        `<tr><td class="muted">${esc(fmtDate(a.created_at))}</td><td>${esc(a.actor)}</td><td><code>${esc(a.action)}</code></td><td class="muted">${esc(a.target_table)}</td></tr>`,
    ),
    "No policy or secret changes recorded yet.",
  );
}

function splitNotes(text) {
  return text
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((p) =>
      p
        .replace(/^#+\s+/gm, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((p) => p.length >= 12);
}

function renderWizResults() {
  const el = $("wiz-results");
  if (!el) return;
  table(
    el,
    ["Note", "Result", "Ring", { t: "Links", cls: "num" }],
    state.wizAdded.map(
      (r) =>
        `<tr><td>${r.note_id ? citeBtn(r.note_id, r.text.slice(0, 90)) : esc(r.text.slice(0, 90))}</td><td>${r.error ? `<span class="bad">${esc(r.error)}</span>` : esc(r.action.replace(/_/g, " "))}</td><td>${r.ring ? ringPill({ exterior: "perimeter", connective: "active" }[r.ring] || r.ring) : ""}</td><td class="num">${r.edges ?? ""}</td></tr>`,
    ),
    "Nothing added yet.",
  );
}

async function wizAdd() {
  if (!writable()) return;
  const notes = splitNotes($("wiz-text").value);
  if (!notes.length) {
    toast("Nothing to add.", "err");
    return;
  }
  const tags = $("wiz-tags")
    .value.split(",")
    .map((t) => t.trim().toLowerCase().replace(/\s+/g, "_"))
    .filter(Boolean)
    .slice(0, 32);
  const btn = $("wiz-add");
  btn.disabled = true;
  let ok = 0;
  for (const [i, text] of notes.entries()) {
    btn.textContent = `Adding ${i + 1} of ${notes.length}…`;
    try {
      const r = await api("POST", "/v1/memories/ingest", {
        content: text,
        ...(tags.length ? { initial_tags: tags } : {}),
      });
      state.wizAdded.unshift({
        text,
        note_id: r.note_id,
        action: r.action_taken,
        ring: r.assigned_ring,
        edges: r.edges_created?.length ?? 0,
      });
      ok++;
    } catch (err) {
      state.wizAdded.unshift({ text, error: err.message });
    }
    renderWizResults();
  }
  btn.disabled = false;
  btn.textContent = "Add to memory";
  $("wiz-text").value = "";
  $("wiz-count").textContent = "0 notes";
  toast(`Added ${ok} of ${notes.length} notes`, ok === notes.length ? "ok" : "err");
}

async function goLiveChecks() {
  const [h, g, pending] = await Promise.all([
    checkHealth(),
    loadGraph(50).catch(() => null),
    loadEscalations("pending").catch(() => null),
    loadSettingsState(),
  ]);
  const total = g ? g.rings.core + g.rings.active + g.rings.perimeter : 0;
  const escPol = state.escalation?.policy;
  const escTested = Boolean(escPol?.last_test_result?.ok);
  const row = (check, good, detail) =>
    `<tr><td>${esc(check)}</td><td>${good === null ? '<span class="muted">Unknown</span>' : good ? '<span class="ok">Done</span>' : '<span class="warn">Not yet</span>'}</td><td class="muted">${esc(detail)}</td></tr>`;
  table(
    $("wiz-check"),
    ["Check", "State", "Detail"],
    [
      row(
        "API reachable",
        !!h,
        h ? `embedder ${h.embedder}, chat ${h.chat}` : "check the connection",
      ),
      row(
        "Workspace profile",
        Boolean(state.profile?.name),
        state.profile
          ? `${state.profile.name}${state.profile.domain ? ` (${state.profile.domain})` : ""}`
          : "name your SME in step 1",
      ),
      row(
        "Escalation model",
        escPol && escPol.mode !== "none" ? escTested : null,
        escPol && escPol.mode !== "none"
          ? `${escPol.mode} · ${escPol.model_id || "unset"} (${escTested ? "tested" : "run connection test"})`
          : "off (fast model only)",
      ),
      row("Memory has notes", total > 0, `${total} active notes`),
      row(
        "Review queue clear",
        pending ? pending.length === 0 : null,
        pending ? `${pending.length} waiting` : "",
      ),
    ],
  );
}

// ---------------------------------------------------------------------------
// Routing and events
// ---------------------------------------------------------------------------

const LOADERS = {
  overview: showOverview,
  ask: async () => {
    if (!state.health) await checkHealth();
    await renderSuggestions();
    renderTour();
    // "#ask?q=..." (landing cards, UX-16) asks straight away.
    const q = hashParts()[1].get("q");
    if (q) {
      history.replaceState(null, "", `${location.pathname}#ask`);
      $("ask-q").value = q;
      ask(q, Number($("ask-hops").value));
    } else $("ask-q").focus();
  },
  radar: showMemory,
  escalations: () => showReview(),
  wiki: showWiki,
  compaction: showCleanup,
  metrics: showMetrics,
  morning: () => showMorning(),
  audit: () => {
    if (!state.graph) loadGraph(500).catch(() => null);
    return showAudit();
  },
  simulator: renderSimFeed,
  setup: () => {
    renderWizard();
  },
  interview: showInterview,
  settings: showSettings,
  account: showAccount,
};

function route() {
  const [key] = hashParts();
  // The public demo starts on Ask (UX-15); a connected server on Overview.
  const view = ROUTES[key] || (!key && isReadOnly() ? "ask" : "overview");
  for (const el of document.querySelectorAll(".view"))
    el.classList.toggle("hidden", el.id !== `view-${view}`);
  for (const a of document.querySelectorAll(".nav a")) {
    if (a.dataset.view === view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  $("tip").classList.add("hidden");
  // Mobile top bar (UX-22): show where we are, close the menu after navigating.
  $("cur-view").textContent =
    document.querySelector(`.nav a[data-view="${view}"]`)?.firstChild?.textContent.trim() || "";
  setMenu(false);
  Promise.resolve(LOADERS[view]?.()).catch((err) => toast(err.message, "err"));
}

function setMenu(open) {
  $("menu-btn").setAttribute("aria-expanded", String(open));
  document.querySelector(".side").classList.toggle("open", open);
}
$("menu-btn").onclick = () => setMenu($("menu-btn").getAttribute("aria-expanded") !== "true");

function saveConnection(base, token) {
  state.baseUrl = base.trim();
  state.token = token.trim();
  sessionStorage.setItem("zg_api_base", state.baseUrl);
  sessionStorage.setItem("zg_api_token", state.token);
}

document.addEventListener("click", (ev) => {
  const t = ev.target.closest(
    "[data-node],[data-goto],[data-wiki],[data-resolve],[data-step],[data-tf]",
  );
  if (!t) return;
  if (t.dataset.resolve) resolveEscalation(t.dataset.resolve, t.dataset.action, t.closest("table"));
  else if (t.dataset.node) selectNode(t.dataset.node);
  else if (t.dataset.goto) location.hash = t.dataset.goto;
  else if (t.dataset.wiki) openWiki(t.dataset.wiki);
  else if (t.dataset.step) {
    state.wizStep = Number(t.dataset.step);
    renderWizard();
  } else if (t.dataset.md) {
    state.morningHours = Number(t.dataset.md);
    showMorning();
  } else if (t.dataset.tf) {
    state.timeframe = t.dataset.tf;
    for (const b of document.querySelectorAll("#tf-buttons .btn"))
      b.classList.toggle("on", b === t);
    showMetrics();
  }
});

document.addEventListener("input", (ev) => {
  if (ev.target.id === "wiz-text")
    $("wiz-count").textContent = `${splitNotes(ev.target.value).length} notes`;
  if (ev.target.id === "wiz-name") localStorage.setItem("zg_expert_name", ev.target.value);
  if (ev.target.id === "mem-search") renderMemoryTable();
  if (ev.target.id === "audit-search") renderAudit();
});

document.addEventListener("change", (ev) => {
  if (ev.target.id === "plat-platform") {
    state.platForm = ev.target.value;
    const f = $("plat-fields");
    if (f) f.innerHTML = platformFieldsHtml(ev.target.value);
  }
  if (ev.target.id === "plat-bf-private" && state.platBackfill) {
    loadBackfillChannels(state.platBackfill.id, ev.target.checked);
  }
  if (ev.target.dataset?.platLive) {
    togglePlatformLive(ev.target.dataset.platLive, ev.target.checked);
  }
  if (ev.target.classList.contains("ring-f") || ev.target.id === "mem-limit") showMemory();
  if (ev.target.id === "esc-status") showReview();
  if (ev.target.id === "audit-status") showAudit();
  if (ev.target.id === "prop-status") loadReviewProposals(ev.target.value);
  if (ev.target.id === "prop-select-all") {
    for (const cb of document.querySelectorAll(".prop-sel")) cb.checked = ev.target.checked;
  }
  if (ev.target.id === "wiz-files") readFiles(ev.target.files);
  if (ev.target.id === "rev-pick") {
    state.reviewer = ev.target.value;
    sessionStorage.setItem("zg_reviewer", state.reviewer);
  }
  if (ev.target.id === "wiz-esc-preset") applyEscalationPreset("wiz-esc", ev.target.value);
  if (ev.target.id === "set-esc-preset") applyEscalationPreset("set-esc", ev.target.value);
});

async function readFiles(files) {
  state.wizFiles = state.wizFiles || [];
  const textParts = [];
  for (const f of [...files]) {
    const ext = f.name.toLowerCase().split(".").pop() || "";
    if (ext === "pdf" || ext === "docx") {
      const buf = await f.arrayBuffer();
      let bin = "";
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      state.wizFiles.push({
        filename: f.name,
        mime_type: f.type || undefined,
        content_base64: btoa(bin),
      });
    } else {
      const t = await f.text();
      state.wizFiles.push({
        filename: f.name,
        mime_type: f.type || undefined,
        content_text: t,
      });
      textParts.push(t);
    }
  }
  if (textParts.length) {
    const box = $("wiz-text");
    if (box) {
      box.value = [box.value, ...textParts].filter(Boolean).join("\n\n");
      $("wiz-count").textContent = `${splitNotes(box.value).length} notes`;
    }
  }
  const fl = $("wiz-file-list");
  if (fl && state.wizFiles.length) {
    fl.textContent = `Queued files: ${state.wizFiles.map((x) => x.filename).join(", ")}`;
  }
}

async function wizExtract() {
  if (!writable()) return;
  const tags = ($("wiz-tags")?.value || "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 16);
  const useClaude = Boolean($("wiz-use-claude")?.checked);
  const items = [];
  if (state.wizFiles?.length) {
    items.push(...state.wizFiles);
  } else {
    const raw = ($("wiz-text")?.value || "").trim();
    if (!raw) {
      toast("Paste text or select a document first.", "err");
      return;
    }
    items.push({ filename: "pasted-notes.md", mime_type: "text/markdown", content_text: raw });
  }

  const btn = $("wiz-extract");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Extracting…";
  }
  let totalProposals = 0;
  let totalUnchanged = 0;
  let lastFloor = null;
  const summaryEl = $("wiz-import-summary");
  try {
    for (const item of items) {
      const res = await api("POST", "/api/v1/imports/documents", {
        ...item,
        ...(tags.length ? { tags } : {}),
        ...(useClaude ? { use_claude: true, consent_confirmed: true } : {}),
      });
      totalProposals += (res.proposals || []).length;
      totalUnchanged += res.skipped_unchanged || 0;
      lastFloor = res.floor;
    }
    state.wizFiles = [];
    if ($("wiz-file-list")) $("wiz-file-list").textContent = "";
    if ($("wiz-text")) $("wiz-text").value = "";
    if ($("wiz-count")) $("wiz-count").textContent = "0 notes";
    if (lastFloor) renderFloorMeter($("wiz-floor-box"), lastFloor);
    if (summaryEl) {
      summaryEl.innerHTML = `<p class="banner info">Extracted <strong>${totalProposals}</strong> proposal(s) (${totalUnchanged} unchanged skipped). <a class="btn pri sm" href="#review?tab=proposals">Open review queue</a></p>`;
    }
    toast(`Extracted ${totalProposals} proposals to review queue`, "ok");
  } catch (err) {
    toast(`Import failed: ${err.message}`, "err");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Extract to review queue";
    }
  }
}

for (const type of ["dragover", "dragleave", "drop"]) {
  document.addEventListener(type, (ev) => {
    const drop = ev.target.closest?.("#wiz-drop");
    if (!drop) return;
    ev.preventDefault();
    drop.classList.toggle("over", type === "dragover");
    if (type === "drop") readFiles(ev.dataTransfer.files);
  });
}

$("wiz-back").onclick = () => {
  state.wizStep = Math.max(1, state.wizStep - 1);
  renderWizard();
};
$("wiz-next").onclick = async () => {
  if (state.wizStep === 1) {
    if ($("wiz-base")) saveConnection($("wiz-base").value, $("wiz-token").value);
    await checkHealth();
  }
  if (state.wizStep === WIZ.length) {
    if (!isReadOnly()) {
      await api("PATCH", "/api/v1/settings/profile", { mark_setup_complete: true }).catch(() => {});
    }
    location.hash = "#overview";
    return;
  }
  state.wizStep++;
  renderWizard();
};
document.addEventListener("click", async (ev) => {
  const sample = ev.target.closest("[data-sample]");
  if (sample) {
    const box = sample.closest("td").querySelector("textarea");
    const e = state.escalations.find((x) => x.id === sample.dataset.sample);
    box.value = SAMPLE_ANSWERS[norm(e?.question || e?.employee_question || "")] || "";
    box.focus();
  }
  if (ev.target.id === "sandbox-reset") {
    sandbox.reset();
    state.graph = null;
    toast("Demo reset");
    state.compaction = null;
    state.simFeed = state.simFeed.filter((x) => !x.res.sandbox);
    renderSimFeed();
    if (location.hash.startsWith("#review")) showReview();
    else if (location.hash.startsWith("#cleanup")) showCleanup();
    else $("ask-next").classList.add("hidden");
    loadEscalations("pending").catch(() => null);
  }
  if (ev.target.id === "tour-close") {
    localStorage.setItem("zg_tour_hidden", "1");
    renderTour();
  }
  if (ev.target.id === "wiz-add") wizAdd();
  if (ev.target.id === "wiz-extract") wizExtract();
  if (ev.target.id === "plat-connect") connectPlatformUi();
  if (ev.target.id === "plat-bf-start") startBackfillUi();
  if (ev.target.id === "plat-bf-close") {
    state.platBackfill = null;
    renderPlatforms();
  }
  const platBf = ev.target.closest?.("[data-plat-backfill]");
  if (platBf) openBackfill(platBf.dataset.platBackfill);
  const platDc = ev.target.closest?.("[data-plat-disconnect]");
  if (platDc) disconnectPlatformUi(platDc.dataset.platDisconnect);
  const platCopy = ev.target.closest?.("[data-plat-copy]");
  if (platCopy) {
    navigator.clipboard?.writeText(platCopy.dataset.platCopy).then(
      () => toast("Webhook URL copied"),
      () => toast("Copy failed; select the URL instead", "err"),
    );
  }
  const wizPopTab = ev.target.closest?.("[data-wiz-pop-tab]");
  if (wizPopTab) {
    state.wizPopTab = wizPopTab.dataset.wizPopTab;
    renderWizard();
  }
  if (ev.target.id === "int-start") {
    startInterview(
      $("int-focus")?.value?.trim() || undefined,
      Boolean($("int-use-claude")?.checked),
    );
  }
  if (ev.target.id === "wiz-int-start") {
    startInterview(
      $("wiz-int-focus")?.value?.trim() || undefined,
      Boolean($("wiz-int-claude")?.checked),
    );
  }
  if (ev.target.id === "wiz-int-send") {
    const box = $("wiz-int-answer");
    if (box?.value?.trim()) {
      replyInterview(box.value.trim(), Boolean($("wiz-int-claude")?.checked)).then((ok) => {
        if (ok) box.value = "";
      });
    }
  }
  if (ev.target.id === "int-refresh-gaps") showInterview();
  if (ev.target.id === "int-complete") completeActiveInterview();
  const intFocusBtn = ev.target.closest?.("[data-int-focus]");
  if (intFocusBtn) {
    startInterview(intFocusBtn.dataset.intFocus, Boolean($("int-use-claude")?.checked));
  }
  const intOpenBtn = ev.target.closest?.("[data-int-open]");
  if (intOpenBtn) {
    loadInterviewSession(intOpenBtn.dataset.intOpen);
  }
  const rtab = ev.target.closest?.("[data-review-tab]");
  if (rtab) {
    setReviewTab(rtab.dataset.reviewTab);
    if (rtab.dataset.reviewTab === "proposals" && !isReadOnly()) {
      loadReviewProposals($("prop-status")?.value || "pending");
    }
    if (rtab.dataset.reviewTab === "conflicts" && !isReadOnly()) loadConflicts();
    if (rtab.dataset.reviewTab === "projections") {
      if (isReadOnly()) renderProjections();
      else loadProjections();
    }
  }
  if (ev.target.id === "proj-refresh") loadProjections();
  const gotoStep = ev.target.closest?.("[data-goto-step]");
  if (gotoStep) {
    state.wizStep = Number(gotoStep.dataset.gotoStep) || 4;
  }
  const confBtn = ev.target.closest?.("[data-conf-act]");
  if (confBtn) {
    const card = confBtn.closest(".conf-card");
    if (confBtn.dataset.confAct === "open") {
      openConflictEditor(card, confBtn.dataset.confMode);
    } else {
      resolveConflictCard(card, confBtn.dataset.confAct);
    }
  }
  const propBtn = ev.target.closest?.("[data-prop-act]");
  if (propBtn) {
    decideOneProposal(
      propBtn.dataset.propId,
      propBtn.dataset.propAct,
      propBtn.closest("tr"),
      propBtn.dataset.mergeTarget,
    );
  }
  if (ev.target.id === "prop-bulk-approve") bulkDecideSelected("approve");
  if (ev.target.id === "prop-bulk-reject") bulkDecideSelected("reject");
  if (ev.target.id === "rev-add") addReviewer(ev.target.parentElement);
  if (ev.target.id === "wiz-save-profile") {
    if (!writable()) return;
    try {
      await api("PATCH", "/api/v1/settings/profile", {
        name: $("wiz-name").value.trim() || undefined,
        domain: $("wiz-domain").value.trim() || null,
        description: $("wiz-desc").value.trim() || null,
        ...($("wiz-owner-name").value.trim()
          ? { owner_display_name: $("wiz-owner-name").value.trim() }
          : {}),
      });
      await loadSettingsState();
      toast("Workspace profile saved", "ok");
    } catch (err) {
      toast(err.message, "err");
    }
  }
  if (ev.target.id === "wiz-save-teacher") {
    if (!writable()) return;
    try {
      const k = $("wiz-claude-key").value.trim();
      if (k) {
        await api("PUT", "/api/v1/secrets/claude_api_key", { provider: "anthropic", value: k });
        $("wiz-claude-key").value = "";
      }
      await api("PUT", "/api/v1/settings/teacher", {
        teacher_mode: $("wiz-teacher-mode").value,
        external_teacher_consent: Boolean($("wiz-teacher-consent").checked),
      });
      await loadSettingsState();
      toast("Teacher settings saved", "ok");
      renderWizard();
    } catch (err) {
      toast(err.message, "err");
    }
  }
  if (ev.target.id === "wiz-invite-btn") {
    if (!writable()) return;
    const tid = state.tenantId || state.me?.tenants?.[0]?.tenant_id;
    if (!tid) return toast("Select an SME workspace first", "err");
    try {
      await api("POST", `/api/v1/tenants/${encodeURIComponent(tid)}/members`, {
        user_id: $("wiz-mem-uid").value.trim(),
        email: $("wiz-mem-email").value.trim(),
        ...($("wiz-mem-name").value.trim() ? { display_name: $("wiz-mem-name").value.trim() } : {}),
        role: $("wiz-mem-role").value,
      });
      toast("Teammate invited", "ok");
      renderWizard();
    } catch (err) {
      toast(err.message, "err");
    }
  }
  if (ev.target.dataset?.escSave) {
    saveEscalationFromForm(ev.target.dataset.escSave)
      .then((ok) => {
        if (ok && location.hash === "#settings") showSettings();
      })
      .catch((err) => toast(err.message, "err"));
  }
  if (ev.target.dataset?.escTest) {
    testEscalationFromForm(ev.target.dataset.escTest).catch((err) => toast(err.message, "err"));
  }
  if (ev.target.dataset?.escMode) {
    if (!writable()) return;
    api("PUT", "/api/v1/settings/escalation", { mode: ev.target.dataset.escMode })
      .then(() => {
        toast(`Escalation mode set to ${ev.target.dataset.escMode}`, "ok");
        showSettings();
      })
      .catch((err) => toast(err.message, "err"));
  }
  if (ev.target.id === "set-save-profile") {
    if (!writable()) return;
    api("PATCH", "/api/v1/settings/profile", {
      name: $("set-name").value.trim() || undefined,
      domain: $("set-domain").value.trim() || null,
      description: $("set-desc").value.trim() || null,
    })
      .then(() => {
        toast("Profile saved", "ok");
        showSettings();
      })
      .catch((err) => toast(err.message, "err"));
  }
  if (ev.target.id === "set-sec-save") {
    if (!writable()) return;
    const name = $("set-sec-name").value.trim().toLowerCase();
    const val = $("set-sec-val").value;
    if (!name || !val) return toast("Secret name and value are required", "err");
    api("PUT", `/api/v1/secrets/${encodeURIComponent(name)}`, {
      provider: $("set-sec-provider").value,
      value: val,
    })
      .then(() => {
        $("set-sec-val").value = "";
        toast(`Secret ${name} saved`, "ok");
        showSettings();
      })
      .catch((err) => toast(err.message, "err"));
  }
  if (ev.target.dataset?.delSecret) {
    if (!writable()) return;
    const name = ev.target.dataset.delSecret;
    api("DELETE", `/api/v1/secrets/${encodeURIComponent(name)}`)
      .then(() => {
        toast(`Secret ${name} deleted`, "ok");
        showSettings();
      })
      .catch((err) => toast(err.message, "err"));
  }
  if (ev.target.id === "set-save-teacher") {
    if (!writable()) return;
    api("PUT", "/api/v1/settings/teacher", {
      teacher_mode: $("set-teacher-mode").value,
      teacher_family: $("set-teacher-family").value.trim().toLowerCase() || "claude",
      stage: $("set-teacher-stage").value,
      external_teacher_consent: Boolean($("set-teacher-consent").checked),
    })
      .then(() => {
        toast("Teacher policy saved", "ok");
        showSettings();
      })
      .catch((err) => toast(err.message, "err"));
  }
  if (ev.target.id === "wiz-test") {
    saveConnection($("wiz-base").value, $("wiz-token").value);
    const h = await checkHealth();
    $("wiz-test-out").textContent = !h
      ? "Could not reach the API. Check the URL, and that the server allows this site (ZG_CORS_ORIGINS)."
      : h.read_only
        ? "That is the read-only public demo. Enter your own server's URL and token."
        : `Connected: ${h.embedder}, ${h.chat}`;
  }
});

$("ask-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const q = $("ask-q").value.trim();
  if (q) ask(q, Number($("ask-hops").value));
});
// UX-10: one click asks a known question. The demo's chips are the recorded
// questions (UX-12); a connected server gets generic starters.
const STARTERS = [
  "What is our refund policy?",
  "Who approves large refunds?",
  "What are our support hours?",
];
async function renderSuggestions() {
  const list = isReadOnly()
    ? (await loadReplay()).questions.map((r) => ({ q: r.question, tip: r.beat }))
    : STARTERS.map((q) => ({ q, tip: "" }));
  $("ask-suggest").innerHTML = list
    .map(
      ({ q, tip }) =>
        `<button class="chip" type="button" data-q="${esc(q)}"${tip ? ` title="${esc(tip)}"` : ""}>${esc(q)}</button>`,
    )
    .join("");
}
$("ask-suggest").addEventListener("click", (ev) => {
  const q = ev.target.closest("[data-q]")?.dataset.q;
  if (!q) return;
  $("ask-q").value = q;
  ask(q, Number($("ask-hops").value));
});
$("mem-refresh").onclick = showMemory;
$("audit-refresh").onclick = () => showAudit();
$("audit-more").onclick = () => showAudit(true);
$("mem-pager").addEventListener("click", (ev) => {
  const step = Number(ev.target.closest("[data-mempage]")?.dataset.mempage);
  if (!step) return;
  memPager.page += step;
  renderMemoryTable();
  $("mem-table").scrollIntoView({ block: "nearest" });
});
$("comp-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (isReadOnly()) {
    await simulateCleanup();
    return;
  }
  try {
    const r = await api("POST", "/api/v1/compaction/run", {
      force_full: $("comp-force-full").checked,
      lookback_hours: Number($("comp-lookback").value) || 24,
    });
    toast(`Clean-up ${r.status}`);
    showCleanup();
  } catch (err) {
    toast(`Clean-up failed: ${err.message}`, "err");
  }
});
$("sim-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const req = {
    event_id: `sim-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    platform: $("sim-platform").value,
    channel_id: $("sim-channel").value.trim(),
    thread_id: $("sim-thread").value.trim() || null,
    platform_user_id: $("sim-user").value.trim(),
    resolved_role: $("sim-role").value,
    event_type: $("sim-event-type").value,
    text: $("sim-text").value.trim(),
    timestamp: new Date().toISOString(),
  };
  if (req.platform === "clickup") {
    req.artifact_context = {
      artifact_type: "ticket",
      external_id: "cu-task-101",
      list_or_folder: "Operations",
      status_to: "Needs Founder",
    };
  }
  try {
    const res = isReadOnly()
      ? await simulateIngest(req)
      : await api("POST", "/api/v1/events/ingest", req);
    state.simFeed.unshift({ req, res });
    renderSimFeed();
    $("sim-text").value = "";
  } catch (err) {
    toast(`Send failed: ${err.message}`, "err");
  }
});

// ---------------------------------------------------------------------------
// CC-1 Account, sign-in, SME workspace switcher, and team members
// ---------------------------------------------------------------------------

function captureSupabaseHashToken() {
  const hash = location.hash;
  if (!hash || !hash.includes("access_token=")) return;
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const accessToken = params.get("access_token");
  if (accessToken) {
    state.token = accessToken;
    sessionStorage.setItem("zg_api_token", accessToken);
    history.replaceState(null, "", `${location.pathname}#account`);
  }
}

function activeMembership() {
  const tenants = state.me?.tenants || [];
  if (!tenants.length) return null;
  return tenants.find((t) => t.tenant_id === state.tenantId) || tenants[0];
}

function setActiveTenant(tenantId, reload = true) {
  state.tenantId = tenantId || "";
  if (state.tenantId) sessionStorage.setItem("zg_tenant_id", state.tenantId);
  else sessionStorage.removeItem("zg_tenant_id");
  renderWorkspaceSidebar();
  if (reload) {
    state.graph = null;
    state.escalations = [];
    state.wiki = [];
    state.compaction = undefined;
    state.metrics = null;
    loadEscalations("pending").catch(() => {});
    route();
  }
}

function renderWorkspaceSidebar() {
  const box = $("workspace-box");
  if (!state.me) {
    box.classList.add("hidden");
    return;
  }
  const tenants = state.me.tenants || [];
  const active = activeMembership();
  if (active && state.tenantId !== active.tenant_id) {
    state.tenantId = active.tenant_id;
    sessionStorage.setItem("zg_tenant_id", active.tenant_id);
  }
  const sel = $("sme-switcher");
  if (tenants.length > 0) {
    sel.innerHTML = tenants
      .map(
        (t) =>
          `<option value="${esc(t.tenant_id)}"${t.tenant_id === active?.tenant_id ? " selected" : ""}>${esc(t.tenant_name)}</option>`,
      )
      .join("");
    sel.disabled = tenants.length <= 1;
  } else {
    sel.innerHTML = `<option value="">No SME yet</option>`;
    sel.disabled = true;
  }
  $("ws-user").textContent = state.me.user.email || state.me.user.display_name || state.me.user.id;
  $("ws-role").textContent = active ? active.role : state.me.auth_kind;
  box.classList.remove("hidden");
}

async function loadAuthState() {
  try {
    state.authConfig = await api("GET", "/api/v1/auth/config");
  } catch {
    state.authConfig = null;
  }
  if (!state.token) {
    state.me = null;
    renderWorkspaceSidebar();
    return;
  }
  try {
    state.me = await api("GET", "/api/v1/auth/me");
  } catch {
    state.me = null;
  }
  renderWorkspaceSidebar();
}

async function showAccount() {
  await loadAuthState();
  const cfg = state.authConfig;
  const supaReady = Boolean(
    cfg?.supabase_auth_enabled && cfg?.supabase_url && cfg?.supabase_anon_key,
  );
  $("supabase-signin-box").classList.toggle("hidden", !supaReady);
  $("supabase-unconfigured-note").classList.toggle("hidden", supaReady);

  const signedIn = Boolean(state.me);
  $("account-signed-out").classList.toggle("hidden", signedIn);
  $("account-signed-in").classList.toggle("hidden", !signedIn);
  if (!signedIn) return;

  $("acct-user-label").textContent =
    state.me.user.email || state.me.user.display_name || state.me.user.id;
  $("acct-auth-kind").textContent = state.me.auth_kind === "jwt" ? "Signed in" : "API key";
  $("acct-create-tenant-box").classList.toggle("hidden", state.me.auth_kind !== "jwt");

  const active = activeMembership();
  const tenants = state.me.tenants || [];
  table(
    $("acct-tenants-table"),
    ["SME workspace", "Role", "Status", "Action"],
    tenants.map((t) => {
      const isCur = t.tenant_id === active?.tenant_id;
      return `<tr>
        <td><b>${esc(t.tenant_name)}</b><br><span class="muted small">${esc(t.tenant_id)}</span></td>
        <td><span class="pill">${esc(t.role)}</span></td>
        <td>${isCur ? "Active" : "Available"}</td>
        <td class="actions">${
          isCur
            ? `<span class="muted small">Selected</span>`
            : `<button class="btn" type="button" data-switch-tenant="${esc(t.tenant_id)}">Switch</button>`
        }</td>
      </tr>`;
    }),
    "You do not belong to an SME yet. Create one below to get started.",
  );

  const memBox = $("acct-members-box");
  if (!active) {
    memBox.classList.add("hidden");
    return;
  }
  memBox.classList.remove("hidden");
  $("acct-members-sme").textContent = `(${active.tenant_name})`;

  const canManage =
    state.me.auth_kind === "api_key" || active.role === "owner" || active.role === "admin";
  $("add-member-form").classList.toggle("hidden", !canManage);
  $("acct-members-readonly").classList.toggle("hidden", canManage);

  try {
    const res = await api("GET", `/api/v1/tenants/${encodeURIComponent(active.tenant_id)}/members`);
    const members = res.members || [];
    table(
      $("acct-members-table"),
      ["Member", "Role", "Added", "Actions"],
      members.map((m) => {
        const actions = canManage
          ? `<select data-member-role="${esc(m.id)}" aria-label="Role for ${esc(m.email)}">
               <option value="member"${m.role === "member" ? " selected" : ""}>member</option>
               <option value="admin"${m.role === "admin" ? " selected" : ""}>admin</option>
               <option value="owner"${m.role === "owner" ? " selected" : ""}>owner</option>
             </select>
             <button class="btn" type="button" data-remove-member="${esc(m.id)}">Remove</button>`
          : `<span class="muted small">Read only</span>`;
        return `<tr>
          <td><b>${esc(m.email)}</b>${m.display_name ? `<br><span class="muted small">${esc(m.display_name)}</span>` : ""}</td>
          <td><span class="pill">${esc(m.role)}</span></td>
          <td class="muted small">${esc(fmtDate(m.created_at))}</td>
          <td class="actions">${actions}</td>
        </tr>`;
      }),
      "No human members recorded yet.",
    );
  } catch (err) {
    table($("acct-members-table"), ["Member", "Role", "Added", "Actions"], [], err.message);
  }
}

$("sme-switcher").addEventListener("change", (ev) => {
  const id = ev.target.value;
  if (id) setActiveTenant(id, true);
});

$("magic-link-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const cfg = state.authConfig;
  if (!cfg?.supabase_url || !cfg?.supabase_anon_key) return;
  const email = $("auth-email").value.trim();
  try {
    const res = await fetch(`${cfg.supabase_url}/auth/v1/otp`, {
      method: "POST",
      headers: {
        apikey: cfg.supabase_anon_key,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email,
        options: { emailRedirectTo: `${location.origin}/app#account` },
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    $("auth-magic-status").textContent = `Check ${email} for your sign-in link.`;
    toast("Magic link sent");
  } catch (err) {
    toast(`Magic link failed: ${err.message}`, "err");
  }
});

$("password-signin-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const cfg = state.authConfig;
  if (!cfg?.supabase_url || !cfg?.supabase_anon_key) return;
  const email = $("auth-pw-email").value.trim();
  const password = $("auth-pw-pass").value;
  try {
    const res = await fetch(`${cfg.supabase_url}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: {
        apikey: cfg.supabase_anon_key,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email, password }),
    });
    const body = await res.json();
    if (!res.ok || !body.access_token) {
      throw new Error(body.error_description || body.msg || `HTTP ${res.status}`);
    }
    state.token = body.access_token;
    sessionStorage.setItem("zg_api_token", state.token);
    toast("Signed in");
    await checkHealth();
    await showAccount();
  } catch (err) {
    toast(`Sign-in failed: ${err.message}`, "err");
  }
});

$("token-signin-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const tok = $("auth-token-input").value.trim();
  if (!tok) return;
  state.token = tok;
  sessionStorage.setItem("zg_api_token", tok);
  $("auth-token-input").value = "";
  await checkHealth();
  await showAccount();
  if (state.me) toast("Signed in");
  else toast("Token was rejected by the API", "err");
});

$("acct-signout").addEventListener("click", async () => {
  state.token = "";
  state.tenantId = "";
  state.me = null;
  sessionStorage.removeItem("zg_api_token");
  sessionStorage.removeItem("zg_tenant_id");
  renderWorkspaceSidebar();
  await checkHealth();
  await showAccount();
  toast("Signed out");
});

$("create-tenant-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const name = $("new-tenant-name").value.trim();
  const founder_preferred_channel = $("new-tenant-channel").value;
  if (!name) return;
  try {
    const created = await api("POST", "/api/v1/tenants", { name, founder_preferred_channel });
    $("new-tenant-name").value = "";
    toast(`Created SME "${created.tenant_name}"`);
    await loadAuthState();
    setActiveTenant(created.tenant_id, false);
    await showAccount();
  } catch (err) {
    toast(`Create SME failed: ${err.message}`, "err");
  }
});

$("add-member-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const active = activeMembership();
  if (!active) return;
  try {
    await api("POST", `/api/v1/tenants/${encodeURIComponent(active.tenant_id)}/members`, {
      user_id: $("mem-user-id").value.trim(),
      email: $("mem-email").value.trim(),
      display_name: $("mem-name").value.trim() || undefined,
      role: $("mem-role").value,
    });
    $("mem-user-id").value = "";
    $("mem-email").value = "";
    $("mem-name").value = "";
    toast("Member added");
    await showAccount();
  } catch (err) {
    toast(`Add member failed: ${err.message}`, "err");
  }
});

$("acct-tenants-table").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-switch-tenant]");
  if (!btn) return;
  setActiveTenant(btn.dataset.switchTenant, true);
  toast("Switched SME workspace");
});

$("acct-members-table").addEventListener("change", async (ev) => {
  const sel = ev.target.closest("[data-member-role]");
  const active = activeMembership();
  if (!sel || !active) return;
  try {
    await api(
      "PATCH",
      `/api/v1/tenants/${encodeURIComponent(active.tenant_id)}/members/${encodeURIComponent(sel.dataset.memberRole)}`,
      { role: sel.value },
    );
    toast("Role updated");
    await showAccount();
  } catch (err) {
    toast(`Role update failed: ${err.message}`, "err");
    await showAccount();
  }
});

$("acct-members-table").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("[data-remove-member]");
  const active = activeMembership();
  if (!btn || !active) return;
  try {
    await api(
      "DELETE",
      `/api/v1/tenants/${encodeURIComponent(active.tenant_id)}/members/${encodeURIComponent(btn.dataset.removeMember)}`,
    );
    toast("Member removed");
    await showAccount();
  } catch (err) {
    toast(`Remove failed: ${err.message}`, "err");
  }
});

// ---------------------------------------------------------------------------
// CC-4: Onboarding interview mode, gap scanner, and "lock as rule"
// ---------------------------------------------------------------------------

function renderInterviewGaps(el, gaps) {
  if (!el || !gaps) return;
  const s = gaps.summary_stats || {};
  const listOrEmpty = (items, emptyText) =>
    items.length
      ? `<ul class="int-gap-list">${items.join("")}</ul>`
      : `<p class="muted small" style="margin:0">${esc(emptyText)}</p>`;

  const contradictions = (gaps.open_contradictions || []).slice(0, 5).map(
    (c) =>
      `<li><span>${esc(c.source_title)} <em>vs</em> ${esc(c.target_title)}</span>
        <button class="btn sm" type="button" data-int-focus="${esc(c.source_title)}"${ro()}>Resolve</button></li>`,
  );
  const unverified = (gaps.unverified_areas || []).slice(0, 5).map(
    (u) =>
      `<li><span><strong>${esc(u.tag)}</strong> <span class="muted">(${esc(u.verified_notes)}/${esc(u.active_notes)} verified, +${esc(u.needed_to_clear)} needed)</span></span>
        <button class="btn sm" type="button" data-int-focus="${esc(u.tag)}"${ro()}>Interview</button></li>`,
  );
  const thin = (gaps.thin_clusters || []).slice(0, 5).map(
    (t) =>
      `<li><span><strong>${esc(t.tag)}</strong> <span class="muted">(${esc(t.active_notes)} note${t.active_notes === 1 ? "" : "s"})</span></span>
        <button class="btn sm" type="button" data-int-focus="${esc(t.tag)}"${ro()}>Interview</button></li>`,
  );
  const escs = (gaps.pending_escalations || []).slice(0, 4).map(
    (e) =>
      `<li><span>${esc(e.question.slice(0, 72))}</span>
        <button class="btn sm" type="button" data-int-focus="${esc(e.question.slice(0, 60))}"${ro()}>Answer</button></li>`,
  );

  el.innerHTML = `<div class="int-gap-grid">
      <div class="int-gap-card">
        <h3>Open contradictions (${esc(s.open_contradictions || 0)})</h3>
        ${listOrEmpty(contradictions, "No conflicting active notes.")}
      </div>
      <div class="int-gap-card">
        <h3>Unverified areas (${esc(s.unverified_area_count || 0)})</h3>
        ${listOrEmpty(unverified, "All clusters meet the ground-truth floor.")}
      </div>
      <div class="int-gap-card">
        <h3>Thin tag clusters (${esc(s.thin_cluster_count || 0)})</h3>
        ${listOrEmpty(thin, "No thin tag clusters detected.")}
      </div>
      <div class="int-gap-card">
        <h3>Unanswered questions (${esc(s.pending_escalations || 0)})</h3>
        ${listOrEmpty(escs, "No pending team escalations.")}
      </div>
    </div>`;
}

function renderChatHtml(messages) {
  if (!messages || !messages.length) {
    return '<p class="muted small" style="margin:0">No turns yet.</p>';
  }
  return messages
    .map((m) => {
      const who = m.role === "agent" ? "Interview agent" : "You";
      const gapBadge = m.gap_ref?.label
        ? `<span class="pill">${esc(m.gap_ref.kind.replace(/_/g, " "))}: ${esc(m.gap_ref.label)}</span>`
        : "";
      const propBadge = m.proposed_note_ids?.length
        ? `<span class="pill ok">${esc(m.proposed_note_ids.length)} proposal${m.proposed_note_ids.length === 1 ? "" : "s"} queued</span>`
        : "";
      return `<div class="int-msg ${esc(m.role)}">
        <div class="int-msg-head">
          <span><strong>${esc(who)}</strong> ${gapBadge} ${propBadge}</span>
          <span>${esc(ago(m.created_at))}</span>
        </div>
        <div>${esc(m.content)}</div>
      </div>`;
    })
    .join("");
}

function renderInterviewWidgets() {
  const sess = state.interviewSession;
  const msgs = state.interviewMessages || [];
  const props = state.interviewProposals || [];

  // Full Interview view
  const activeBox = $("int-active-box");
  if (activeBox) {
    activeBox.classList.toggle("hidden", !sess);
    if (sess) {
      $("int-session-title").textContent = sess.title;
      $("int-session-meta").textContent =
        `${sess.status} · ${sess.agent_model} · ${sess.turn_count} turn(s) · ${sess.proposal_count} proposal(s)`;
      const chatEl = $("int-chat");
      chatEl.innerHTML = renderChatHtml(msgs);
      chatEl.scrollTop = chatEl.scrollHeight;
      const done = sess.status !== "active";
      $("int-reply-form")?.classList.toggle("hidden", done);
      $("int-complete")?.classList.toggle("hidden", done);
      renderProposalRows(
        $("int-proposals-table"),
        props,
        "Answer a question above to generate proposals here and in the Review Queue.",
      );
    }
  }

  // Setup Wizard Step 4 embedded Interview tab
  const wizChat = $("wiz-int-chat");
  const wizReply = $("wiz-int-reply-wrap");
  const wizProps = $("wiz-int-proposals");
  if (wizChat && wizReply) {
    wizChat.classList.toggle("hidden", !sess);
    wizReply.classList.toggle("hidden", !sess || sess.status !== "active");
    if (sess) {
      wizChat.innerHTML = renderChatHtml(msgs);
      wizChat.scrollTop = wizChat.scrollHeight;
    }
    if (wizProps) {
      renderProposalRows(
        wizProps,
        props,
        sess
          ? "Answer the question above to generate proposals you can approve or lock as rules."
          : "Click Start interview to begin.",
      );
    }
  }
}

function renderInterviewSessionsTable() {
  const el = $("int-sessions-table");
  if (!el) return;
  table(
    el,
    ["Interview", "Status", "Model", { t: "Proposals", cls: "num" }, "Updated", ""],
    (state.interviewSessions || []).map(
      (s) => `<tr>
        <td><strong>${esc(s.title)}</strong>${s.focus_topic ? ` <span class="pill">${esc(s.focus_topic)}</span>` : ""}</td>
        <td><span class="pill">${esc(s.status)}</span></td>
        <td class="mono small">${esc(s.agent_model)}</td>
        <td class="num">${esc(s.proposal_count)}</td>
        <td>${esc(ago(s.updated_at))}</td>
        <td><button class="btn sm" type="button" data-int-open="${esc(s.id)}">Open</button></td>
      </tr>`,
    ),
    "No onboarding interviews yet. Click Start new interview above.",
  );
}

async function showInterview() {
  if (isReadOnly()) {
    const el = $("int-gaps-box");
    if (el) {
      el.innerHTML = `<p class="banner info">Connected to the read-only public demo: onboarding interviews require a writable SME workspace. <a href="#setup">Connect your server in Setup</a>.</p>`;
    }
    renderInterviewSessionsTable();
    return;
  }
  try {
    const [gapRes, listRes] = await Promise.all([
      api("GET", "/api/v1/interviews/gaps"),
      api("GET", "/api/v1/interviews/sessions?limit=25"),
    ]);
    state.interviewGaps = gapRes.gaps;
    state.floor = gapRes.floor;
    state.interviewSessions = listRes.sessions || [];
    renderFloorMeter($("int-floor-box"), state.floor);
    renderInterviewGaps($("int-gaps-box"), state.interviewGaps);
    renderInterviewSessionsTable();
    if (state.interviewSession?.id) {
      await loadInterviewSession(state.interviewSession.id);
    } else if (state.interviewSessions[0]?.status === "active") {
      await loadInterviewSession(state.interviewSessions[0].id);
    } else {
      renderInterviewWidgets();
    }
  } catch (err) {
    toast(`Interview: ${err.message}`, "err");
  }
}

async function startInterview(focusTopic, useClaude) {
  if (!writable()) return;
  try {
    const body = {
      ...(focusTopic ? { focus_topic: focusTopic } : {}),
      ...(useClaude ? { use_claude: true, consent_confirmed: true } : {}),
    };
    const res = await api("POST", "/api/v1/interviews/sessions", body);
    state.interviewSession = res.session;
    state.interviewMessages = res.messages || [];
    state.interviewProposals = [];
    state.interviewGaps = res.gaps;
    state.floor = res.floor;
    renderFloorMeter($("int-floor-box"), state.floor);
    renderFloorMeter($("wiz-floor-box"), state.floor);
    renderInterviewGaps($("int-gaps-box"), state.interviewGaps);
    renderInterviewWidgets();
    const listRes = await api("GET", "/api/v1/interviews/sessions?limit=25").catch(() => null);
    if (listRes?.sessions) {
      state.interviewSessions = listRes.sessions;
      renderInterviewSessionsTable();
    }
    toast("Interview started", "ok");
  } catch (err) {
    toast(err.message, "err");
  }
}

async function loadInterviewSession(sessionId) {
  try {
    const res = await api("GET", `/api/v1/interviews/sessions/${encodeURIComponent(sessionId)}`);
    state.interviewSession = res.session;
    state.interviewMessages = res.messages || [];
    state.interviewProposals = res.proposals || [];
    state.interviewGaps = res.gaps;
    state.floor = res.floor;
    renderFloorMeter($("int-floor-box"), state.floor);
    renderFloorMeter($("wiz-floor-box"), state.floor);
    renderInterviewGaps($("int-gaps-box"), state.interviewGaps);
    renderInterviewWidgets();
  } catch (err) {
    toast(err.message, "err");
  }
}

async function replyInterview(answer, useClaude) {
  if (!writable() || !state.interviewSession?.id) return false;
  try {
    const body = {
      answer,
      ...(useClaude ? { use_claude: true, consent_confirmed: true } : {}),
    };
    const res = await api(
      "POST",
      `/api/v1/interviews/sessions/${encodeURIComponent(state.interviewSession.id)}/reply`,
      body,
    );
    state.interviewSession = res.session;
    state.interviewMessages = [
      ...(state.interviewMessages || []),
      res.user_message,
      ...(res.agent_message ? [res.agent_message] : []),
    ];
    state.interviewProposals = [...(res.proposals || []), ...(state.interviewProposals || [])];
    state.interviewGaps = res.gaps;
    state.floor = res.floor;
    renderFloorMeter($("int-floor-box"), state.floor);
    renderFloorMeter($("wiz-floor-box"), state.floor);
    renderInterviewGaps($("int-gaps-box"), state.interviewGaps);
    renderInterviewWidgets();
    toast(
      res.proposals?.length
        ? `Queued ${res.proposals.length} proposal(s) for review`
        : "Answer recorded",
      "ok",
    );
    return true;
  } catch (err) {
    toast(err.message, "err");
    return false;
  }
}

async function completeActiveInterview() {
  if (!writable() || !state.interviewSession?.id) return;
  try {
    const res = await api(
      "POST",
      `/api/v1/interviews/sessions/${encodeURIComponent(state.interviewSession.id)}/complete`,
      {},
    );
    state.interviewSession = res.session;
    renderInterviewWidgets();
    const listRes = await api("GET", "/api/v1/interviews/sessions?limit=25").catch(() => null);
    if (listRes?.sessions) {
      state.interviewSessions = listRes.sessions;
      renderInterviewSessionsTable();
    }
    toast("Interview completed", "ok");
  } catch (err) {
    toast(err.message, "err");
  }
}

$("int-reply-form")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const box = $("int-answer");
  const text = box?.value?.trim();
  if (!text) return;
  const ok = await replyInterview(text, Boolean($("int-use-claude")?.checked));
  if (ok && box) box.value = "";
});

$("proj-sync-form")?.addEventListener("submit", submitProjectionSync);
$("proj-sync-file")?.addEventListener("change", async (ev) => {
  const file = ev.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    if ($("proj-sync-json")) $("proj-sync-json").value = text;
  } catch (err) {
    toast(`Could not read file: ${err.message}`, "err");
  }
});
$("proj-list")?.addEventListener("submit", (ev) => {
  const form = ev.target.closest?.(".proj-fed-form");
  if (!form) return;
  ev.preventDefault();
  saveProjectionFederation(form);
});

captureSupabaseHashToken();
window.addEventListener("hashchange", route);
Promise.all([checkHealth(), loadAuthState()])
  .then(() => loadEscalations("pending").catch(() => {}))
  .finally(() => route());

// ---------------------------------------------------------------------------
// CC-5: Platform connections and backfill (Setup step 4, Platforms tab)
// ---------------------------------------------------------------------------

const PLATFORM_LABEL = { slack: "Slack", discord: "Discord", clickup: "ClickUp" };

function platformFieldsHtml(platform) {
  const f = (id, label, hint, type = "password") =>
    `<label class="inline grow">${label} <input id="${id}" type="${type}" autocomplete="off" spellcheck="false" placeholder="${esc(hint)}"${ro()} /></label>`;
  if (platform === "discord") {
    return [
      f("plat-guild", "Server (guild) ID", "e.g. 1234567890123456", "text"),
      f("plat-bot", "Bot token", "from the Developer Portal, Bot tab"),
      f("plat-pubkey", "Public key", "64 hex chars, General Information tab", "text"),
    ].join("");
  }
  if (platform === "clickup") {
    return [
      f("plat-workspace", "Workspace ID", "numeric, from the ClickUp URL", "text"),
      f("plat-apitoken", "API token", "pk_..."),
      f("plat-whsecret", "Webhook secret", "returned when the webhook is created"),
    ].join("");
  }
  return [
    f("plat-bot", "Bot token", "xoxb-..."),
    f("plat-signing", "Signing secret", "Basic Information, App Credentials"),
  ].join("");
}

function jobProgressText(j) {
  const p = j.progress || {};
  if (j.status === "failed") return `Failed: ${j.error_message || "unknown error"}`;
  if (j.status === "ready") {
    return `${j.proposal_count} proposals from ${j.items_captured ?? 0} of ${j.items_scanned ?? 0} messages${j.unchanged_count ? `, ${j.unchanged_count} unchanged` : ""}`;
  }
  if (p.phase === "extracting")
    return `Extracting ${p.chunks_done ?? 0} of ${p.chunks_total ?? "?"} conversations`;
  if (p.phase === "fetching")
    return `Reading channels ${p.channels_done ?? 0} of ${p.channels_total ?? "?"}`;
  return "Queued";
}

function dropText(j) {
  const r = j.drop_reasons || {};
  const label = {
    non_leadership_role: "from members (map identities or include all members)",
    trivial_acknowledgment: "acknowledgements",
    too_short_non_substantive: "too short",
    empty_text: "empty",
  };
  const parts = Object.entries(r).map(([k, v]) => `${v} ${label[k] || k.replaceAll("_", " ")}`);
  return parts.length ? `Skipped: ${parts.join(", ")}` : "";
}

async function renderPlatforms() {
  const box = $("wiz-pop-platforms");
  if (!box) return;
  let data;
  try {
    data = await api("GET", "/api/v1/connections");
  } catch (err) {
    box.innerHTML = `<p class="muted">Platform connections are unavailable: ${esc(err.message)}</p>`;
    return;
  }
  state.platNotice = data.privacy_notice;
  const platform = state.platForm || "slack";
  const rows = (data.connections || []).map((c) => {
    const url = apiUrl(c.webhook_path);
    return `<tr>
      <td><strong>${esc(c.display_name)}</strong><br><span class="muted small">${esc(PLATFORM_LABEL[c.platform] || c.platform)} · ${esc(c.external_workspace_id)}</span></td>
      <td><label class="inline small"><input type="checkbox" data-plat-live="${esc(c.id)}"${c.live_capture ? " checked" : ""}${ro()} /> Live capture</label></td>
      <td class="small">${c.last_backfill_at ? `Backfilled ${esc(ago(c.last_backfill_at))}` : '<span class="muted">Not backfilled yet</span>'}</td>
      <td class="small"><code class="wrap">${esc(url)}</code> <button class="btn sm ghost" type="button" data-plat-copy="${esc(url)}">Copy</button></td>
      <td class="nowrap"><button class="btn sm pri" type="button" data-plat-backfill="${esc(c.id)}"${ro()}>Backfill</button>
        <button class="btn sm" type="button" data-plat-disconnect="${esc(c.id)}"${ro()}>Disconnect</button></td>
    </tr>`;
  });

  box.innerHTML = `
    <p>Connect Slack, Discord or ClickUp, pick channels and a date range, and backfill history into the Review Queue. The same connection then captures new leadership messages live through its webhook URL.</p>
    <table class="t cards" id="plat-table"></table>
    <div id="plat-backfill" class="${state.platBackfill ? "" : "hidden"}"></div>
    <fieldset class="plat-connect" style="margin-top:14px">
      <legend>Connect a workspace</legend>
      ${data.secrets_configured ? "" : '<p class="muted small">This server has no <code>ZG_SECRETS_KEY</code>, so tokens cannot be stored yet. Ask your operator to set it.</p>'}
      <div class="toolbar">
        <label class="inline">Platform <select id="plat-platform"${ro()}>
          ${["slack", "discord", "clickup"].map((p) => `<option value="${p}"${p === platform ? " selected" : ""}>${PLATFORM_LABEL[p]}</option>`).join("")}
        </select></label>
        <label class="inline grow">Name <input id="plat-name" placeholder="optional, defaults to the workspace name"${ro()} /></label>
      </div>
      <div class="toolbar" id="plat-fields">${platformFieldsHtml(platform)}</div>
      <div class="notice small" role="note" style="margin:8px 0">${esc(data.privacy_notice?.text || "")}</div>
      <div class="toolbar">
        <label class="inline small"><input type="checkbox" id="plat-privacy"${ro()} /> I confirm the notice above and that members have been told their messages will be read.</label>
        <label class="inline small"><input type="checkbox" id="plat-live" checked${ro()} /> Turn on live capture</label>
        <button class="btn pri" type="button" id="plat-connect"${ro()}>Test and connect</button>
      </div>
      ${isReadOnly() ? `<p class="muted small">${RO_HINT}</p>` : ""}
    </fieldset>`;

  table(
    $("plat-table"),
    ["Workspace", "Live", "History", "Webhook URL", ""],
    rows,
    "No platforms connected yet.",
  );
  if (state.platBackfill) renderBackfillPanel();
}

async function connectPlatformUi() {
  if (!writable()) return;
  const platform = $("plat-platform").value;
  if (!$("plat-privacy").checked) {
    toast("Confirm the privacy notice to connect", "err");
    return;
  }
  const v = (id) => $(id)?.value?.trim() || "";
  const body = {
    platform,
    privacy_notice_confirmed: true,
    live_capture: $("plat-live").checked,
    ...(v("plat-name") ? { display_name: v("plat-name") } : {}),
  };
  if (platform === "slack")
    Object.assign(body, { bot_token: v("plat-bot"), signing_secret: v("plat-signing") });
  if (platform === "discord")
    Object.assign(body, {
      guild_id: v("plat-guild"),
      bot_token: v("plat-bot"),
      public_key: v("plat-pubkey"),
    });
  if (platform === "clickup")
    Object.assign(body, {
      workspace_id: v("plat-workspace"),
      api_token: v("plat-apitoken"),
      webhook_secret: v("plat-whsecret"),
    });
  const btn = $("plat-connect");
  btn.disabled = true;
  btn.textContent = "Testing...";
  try {
    const { connection } = await api("POST", "/api/v1/connections", body);
    toast(`Connected ${connection.display_name}`);
    state.platBackfill = { id: connection.id, name: connection.display_name, channels: null };
    await renderPlatforms();
    loadBackfillChannels(connection.id, false);
  } catch (err) {
    toast(err.message, "err");
    btn.disabled = false;
    btn.textContent = "Test and connect";
  }
}

function isoDay(d) {
  return d.toISOString().slice(0, 10);
}

function openBackfill(id) {
  const name = $("plat-table")
    ?.querySelector(`[data-plat-backfill="${CSS.escape(id)}"]`)
    ?.closest("tr")
    ?.querySelector("strong")?.textContent;
  state.platBackfill = { id, name: name || "workspace", channels: null };
  renderBackfillPanel();
  loadBackfillChannels(id, false);
  loadBackfillJobs(id);
}

function renderBackfillPanel() {
  const el = $("plat-backfill");
  const bf = state.platBackfill;
  if (!el || !bf) return;
  el.classList.remove("hidden");
  const today = new Date();
  const monthAgo = new Date(today.getTime() - 30 * 86400000);
  const channels = bf.channels;
  const chHtml =
    channels === null
      ? '<p class="muted small">Loading channels...</p>'
      : channels.length === 0
        ? '<p class="muted small">No channels the bot can read. Invite the bot to a channel first.</p>'
        : `<div class="plat-channels">${channels
            .map(
              (c) =>
                `<label class="inline small"><input type="checkbox" name="plat-ch" value="${esc(c.id)}" /> ${c.kind === "private" ? "🔒 " : c.kind === "doc" ? "📄 " : c.kind === "list" ? "☰ " : "#"}${esc(c.name)}${c.parent ? ` <span class="muted">(${esc(c.parent)})</span>` : ""}</label>`,
            )
            .join("")}</div>`;
  el.innerHTML = `<fieldset style="margin-top:12px">
      <legend>Backfill ${esc(bf.name)}</legend>
      <div class="toolbar">
        <label class="inline small"><input type="checkbox" id="plat-bf-private"${bf.includePrivate ? " checked" : ""} /> Show private channels</label>
        <span class="muted small">Direct messages are never read.</span>
      </div>
      ${chHtml}
      <div class="toolbar" style="margin-top:8px">
        <label class="inline">From <input type="date" id="plat-bf-from" value="${isoDay(monthAgo)}" /></label>
        <label class="inline">To <input type="date" id="plat-bf-to" value="${isoDay(today)}" /></label>
        <label class="inline small" title="Off: only messages from identities mapped as founder or admin pass, like live capture. On: member messages pass too; they still only reach the Review Queue."><input type="checkbox" id="plat-bf-all" /> Include all members</label>
        <label class="inline small"><input type="checkbox" id="plat-bf-claude" /> Use Claude extractor (consent)</label>
        <button class="btn pri" type="button" id="plat-bf-start"${ro()}>Start backfill</button>
        <button class="btn ghost" type="button" id="plat-bf-close">Close</button>
      </div>
      <table class="t" id="plat-jobs" style="margin-top:8px" aria-live="polite"></table>
    </fieldset>`;
  renderBackfillJobs();
}

async function loadBackfillChannels(id, includePrivate) {
  if (!state.platBackfill || state.platBackfill.id !== id)
    state.platBackfill = { id, name: "workspace", channels: null };
  state.platBackfill.includePrivate = includePrivate;
  state.platBackfill.channels = null;
  renderBackfillPanel();
  try {
    const r = await api(
      "GET",
      `/api/v1/connections/${encodeURIComponent(id)}/channels?include_private=${includePrivate}`,
    );
    if (state.platBackfill?.id !== id) return;
    state.platBackfill.channels = r.channels || [];
  } catch (err) {
    if (state.platBackfill?.id !== id) return;
    state.platBackfill.channels = [];
    toast(err.message, "err");
  }
  renderBackfillPanel();
}

function renderBackfillJobs() {
  const el = $("plat-jobs");
  const jobs = state.platBackfill?.jobs || [];
  if (!el) return;
  table(
    el,
    ["Started", "Channels", "Progress", ""],
    jobs.map((j) => {
      const chans = (j.scope?.channels || []).map((c) => c.name).join(", ");
      const done = j.status === "ready" && j.proposal_count > 0;
      return `<tr><td class="small">${esc(ago(j.created_at))}</td><td class="small">${esc(chans)}</td>
        <td class="small"><span class="pill${j.status === "failed" ? " bad" : j.status === "ready" ? " ok" : ""}">${esc(j.status)}</span> ${esc(jobProgressText(j))}<br><span class="muted">${esc(dropText(j))}</span></td>
        <td>${done ? '<a class="btn sm" href="#review?tab=proposals">Review</a>' : ""}</td></tr>`;
    }),
    "No backfills yet.",
  );
}

async function loadBackfillJobs(id) {
  clearTimeout(state.platPoll);
  try {
    const r = await api("GET", `/api/v1/connections/${encodeURIComponent(id)}/jobs`);
    if (state.platBackfill?.id !== id) return;
    state.platBackfill.jobs = r.jobs || [];
    renderBackfillJobs();
    const running = state.platBackfill.jobs.some(
      (j) => j.status === "pending" || j.status === "extracting",
    );
    const wasRunning = state.platBackfill.running;
    state.platBackfill.running = running;
    if (running) {
      state.platPoll = setTimeout(() => loadBackfillJobs(id), 2000);
    } else if (wasRunning) {
      renderPlatforms(); // refresh "Backfilled ..." on the connection row
    }
    if (!running && state.platBackfill.jobs.length) {
      api("GET", "/api/v1/review/floor")
        .then((f) => renderFloorMeter($("wiz-floor-box"), f.floor))
        .catch(() => {});
    }
  } catch {
    /* polling is best effort */
  }
}

async function startBackfillUi() {
  if (!writable()) return;
  const bf = state.platBackfill;
  if (!bf) return;
  const ids = [...document.querySelectorAll('input[name="plat-ch"]:checked')].map((i) => i.value);
  if (ids.length === 0) {
    toast("Pick at least one channel", "err");
    return;
  }
  const from = $("plat-bf-from").value;
  const to = $("plat-bf-to").value;
  if (!from || !to || from > to) {
    toast("Pick a valid date range", "err");
    return;
  }
  const useClaude = $("plat-bf-claude").checked;
  try {
    await api("POST", `/api/v1/connections/${encodeURIComponent(bf.id)}/backfill`, {
      channel_ids: ids,
      oldest: `${from}T00:00:00Z`,
      latest: new Date(Date.parse(`${to}T00:00:00Z`) + 86400000).toISOString(),
      include_all_members: $("plat-bf-all").checked,
      include_private: Boolean(bf.includePrivate),
      ...(useClaude ? { use_claude: true, consent_confirmed: true } : {}),
    });
    toast("Backfill started");
    loadBackfillJobs(bf.id);
  } catch (err) {
    toast(err.message, "err");
  }
}

async function togglePlatformLive(id, on) {
  if (!writable()) return;
  try {
    await api("PATCH", `/api/v1/connections/${encodeURIComponent(id)}`, { live_capture: on });
    toast(on ? "Live capture on" : "Live capture off");
  } catch (err) {
    toast(err.message, "err");
    renderPlatforms();
  }
}

async function disconnectPlatformUi(id) {
  if (!writable()) return;
  if (
    !confirm(
      "Disconnect this workspace? Its stored tokens are deleted and pending proposals from it are rejected.",
    )
  )
    return;
  const remove = confirm(
    "Also remove the notes its backfills added to memory?\n\nOK = remove them (quarantined, then pruned after the grace period; locked rules are always kept).\nCancel = keep them.",
  );
  try {
    const r = await api("DELETE", `/api/v1/connections/${encodeURIComponent(id)}`, {
      remove_notes: remove,
    });
    toast(
      `Disconnected. ${r.proposals_rejected} pending rejected${remove ? `, ${r.notes_quarantined} notes removed` : ", notes kept"}${r.notes_kept_locked ? `, ${r.notes_kept_locked} locked rules kept` : ""}.`,
    );
    if (state.platBackfill?.id === id) state.platBackfill = null;
    renderPlatforms();
  } catch (err) {
    toast(err.message, "err");
  }
}
