/**
 * Zettel-Gres SME Control Center SPA.
 * Strictly communicates with the doc 06 Section 6 REST API surface.
 */

const VIEW_META = {
  radar: {
    title: "Memory Radar",
    subtitle: "Concentric memory topology across Core, Active, and Perimeter rings.",
  },
  escalations: {
    title: "Escalation Triage Inbox",
    subtitle: "Review policy gaps and contradictions, and lock founder rulings to Core Memory.",
  },
  wiki: {
    title: "Living SOP Wiki",
    subtitle: "Versioned operational handbooks compiled overnight by Beauty Sleep compaction.",
  },
  compaction: {
    title: "Morning Diff & Operations Feed",
    subtitle: "Latest Beauty Sleep compaction audit, SOP drift alerts, and workflow friction.",
  },
  metrics: {
    title: "Executive Deflection KPIs",
    subtitle: "Automated SME resolution rate versus founder escalations.",
  },
  simulator: {
    title: "Multi-Channel Simulator",
    subtitle: "Dispatch synthetic ChannelEvent payloads to POST /api/v1/events/ingest.",
  },
};

const state = {
  baseUrl: sessionStorage.getItem("zg_api_base") || "",
  token: sessionStorage.getItem("zg_api_token") || "",
  activeView: "radar",
  graph: null,
  selectedNodeId: null,
  escStatus: "pending",
  escalations: [],
  wikiDocs: [],
  activeWikiSlug: null,
  wikiDetail: null,
  compaction: null,
  timeframe: "7d",
  metrics: null,
  simFeed: [],
};

// ---------------------------------------------------------------------------
// Safe DOM & Markdown helpers
// ---------------------------------------------------------------------------

function esc(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isSafeUrl(url) {
  const t = url.trim().toLowerCase();
  return t.startsWith("https://") || t.startsWith("http://") || t.startsWith("#");
}

function formatInline(escaped) {
  let out = escaped.replace(
    /\[node:`([0-9a-f-]{36})`\]/gi,
    (_m, id) =>
      `<button type="button" class="node-citation-pill" data-node-id="${id}">node:${id.slice(0, 8)}</button>`,
  );
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label, url) =>
    isSafeUrl(url)
      ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label,
  );
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  return out;
}

function renderMarkdown(markdown) {
  const lines = String(markdown || "")
    .replace(/\r\n/g, "\n")
    .split("\n");
  const html = [];
  let inCode = false;
  let codeLines = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) {
      html.push("</ul>");
      inUl = false;
    }
    if (inOl) {
      html.push("</ol>");
      inOl = false;
    }
  };

  for (const rawLine of lines) {
    if (rawLine.trimStart().startsWith("```")) {
      closeLists();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        html.push(`<pre><code>${esc(codeLines.join("\n"))}</code></pre>`);
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed) {
      closeLists();
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      closeLists();
      html.push("<hr />");
      continue;
    }
    const h = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (h) {
      closeLists();
      html.push(`<h${h[1].length}>${formatInline(esc(h[2]))}</h${h[1].length}>`);
      continue;
    }
    if (trimmed.startsWith("> ")) {
      closeLists();
      html.push(`<blockquote>${formatInline(esc(trimmed.slice(2)))}</blockquote>`);
      continue;
    }
    const ul = /^[-*]\s+(.+)$/.exec(trimmed);
    if (ul) {
      if (inOl) {
        html.push("</ol>");
        inOl = false;
      }
      if (!inUl) {
        html.push("<ul>");
        inUl = true;
      }
      html.push(`<li>${formatInline(esc(ul[1]))}</li>`);
      continue;
    }
    const ol = /^\d+\.\s+(.+)$/.exec(trimmed);
    if (ol) {
      if (inUl) {
        html.push("</ul>");
        inUl = false;
      }
      if (!inOl) {
        html.push("<ol>");
        inOl = true;
      }
      html.push(`<li>${formatInline(esc(ol[1]))}</li>`);
      continue;
    }
    closeLists();
    html.push(`<p>${formatInline(esc(trimmed))}</p>`);
  }
  if (inCode) html.push(`<pre><code>${esc(codeLines.join("\n"))}</code></pre>`);
  closeLists();
  return html.join("\n");
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

let toastTimer = null;
function showToast(msg, kind = "ok") {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = "toast hidden";
  }, 4000);
}

// ---------------------------------------------------------------------------
// Section 6 REST API Client
// ---------------------------------------------------------------------------

async function apiFetch(method, path, body) {
  const base = state.baseUrl.replace(/\/+$/, "");
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (state.token) headers.authorization = `Bearer ${state.token}`;

  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (res.status === 401) {
    document.getElementById("auth-banner").classList.remove("hidden");
  }

  if (!res.ok) {
    const err = new Error(parsed?.message || parsed?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = parsed;
    throw err;
  }

  document.getElementById("auth-banner").classList.add("hidden");
  return parsed;
}

async function checkHealth() {
  const led = document.getElementById("conn-led");
  const text = document.getElementById("conn-text");
  try {
    const h = await apiFetch("GET", "/healthz");
    led.className = "status-led ok";
    text.textContent = h?.ok ? `API online (${h.embedder || "zgres"})` : "API online";
  } catch {
    led.className = "status-led err";
    text.textContent = "API unreachable";
  }
}

// ---------------------------------------------------------------------------
// 1. Memory Radar Visualizer
// ---------------------------------------------------------------------------

function computeRadarLayout(nodes, edges, width = 760, height = 560) {
  const cx = width / 2;
  const cy = height / 2;
  const maxR = Math.min(width, height) * 0.44;
  const orbits = {
    core: Math.round(maxR * 0.24),
    active: Math.round(maxR * 0.56),
    perimeter: Math.round(maxR * 0.86),
  };
  const phase = { core: -Math.PI / 2, active: -Math.PI / 2 + 0.35, perimeter: -Math.PI / 2 + 0.18 };
  const buckets = { core: [], active: [], perimeter: [] };
  for (const n of nodes) (buckets[n.ring_tier] || buckets.perimeter).push(n);

  const positioned = [];
  const byId = new Map();
  for (const tier of ["core", "active", "perimeter"]) {
    const list = buckets[tier];
    const count = list.length;
    for (let i = 0; i < count; i++) {
      const node = list[i];
      const solo = tier === "core" && count === 1;
      const stagger = count > 10 ? (i % 2 === 0 ? -12 : 12) : 0;
      const r = solo ? 0 : Math.max(18, orbits[tier] + stagger);
      const a = phase[tier] + (2 * Math.PI * i) / count;
      const x = Math.round((cx + r * Math.cos(a)) * 10) / 10;
      const y = Math.round((cy + r * Math.sin(a)) * 10) / 10;
      const baseR = tier === "core" ? 11 : tier === "active" ? 8.5 : 6.5;
      const sig = Math.min(
        6,
        Math.log2(1 + (node.mention_count || 0) + (node.touch_count || 0)) * 1.4,
      );
      const prio = node.explicit_priority ? (node.explicit_priority - 1) * 0.8 : 0;
      const item = { node, x, y, radius: Math.round((baseR + sig + prio) * 10) / 10 };
      positioned.push(item);
      byId.set(node.id, item);
    }
  }
  const posEdges = [];
  for (const e of edges) {
    const s = byId.get(e.source_node_id);
    const t = byId.get(e.target_node_id);
    if (s && t) posEdges.push({ edge: e, x1: s.x, y1: s.y, x2: t.x, y2: t.y });
  }
  return { cx, cy, orbits, nodes: positioned, edges: posEdges };
}

function edgeColor(rel) {
  if (rel === "contradicts") return "#ef4444";
  if (rel === "supports") return "#22c55e";
  if (rel === "refines") return "#38bdf8";
  if (rel === "supersedes" || rel === "superseded_by") return "#a855f7";
  return "#64748b";
}

function ringColor(tier) {
  if (tier === "core") return "#f59e0b";
  if (tier === "active") return "#38bdf8";
  return "#94a3b8";
}

async function loadRadar() {
  const tiers = [...document.querySelectorAll(".radar-tier:checked")].map((el) => el.value);
  const limit = document.getElementById("radar-limit").value;
  const params = new URLSearchParams();
  if (tiers.length > 0 && tiers.length < 3) params.set("tier", tiers.join(","));
  params.set("limit", limit);

  try {
    const data = await apiFetch("GET", `/api/v1/memory/graph?${params.toString()}`);
    state.graph = data;
    document.getElementById("count-core").textContent = String(data.rings?.core ?? 0);
    document.getElementById("count-active").textContent = String(data.rings?.active ?? 0);
    document.getElementById("count-perimeter").textContent = String(data.rings?.perimeter ?? 0);
    renderRadarSvg();
    renderInspector();
  } catch (err) {
    showToast(`Memory Radar error: ${err.message}`, "err");
  }
}

function renderRadarSvg() {
  const svg = document.getElementById("radar-svg");
  const g = state.graph;
  if (!g) {
    svg.innerHTML = "";
    return;
  }
  const layout = computeRadarLayout(g.nodes || [], g.edges || []);

  const ringCircles = ["perimeter", "active", "core"]
    .map((tier) => {
      const r = layout.orbits[tier];
      return `
        <circle cx="${layout.cx}" cy="${layout.cy}" r="${r}"
          fill="none" stroke="${ringColor(tier)}" stroke-opacity="0.22"
          stroke-dasharray="${tier === "perimeter" ? "4 5" : "none"}" stroke-width="1.2" />
        <text x="${layout.cx}" y="${layout.cy - r + 14}" text-anchor="middle"
          fill="${ringColor(tier)}" fill-opacity="0.6" font-size="11" font-weight="600">
          ${tier.toUpperCase()}
        </text>`;
    })
    .join("");

  const edgeLines = layout.edges
    .map(({ edge, x1, y1, x2, y2 }) => {
      const isSelected =
        state.selectedNodeId &&
        (edge.source_node_id === state.selectedNodeId ||
          edge.target_node_id === state.selectedNodeId);
      const dash = edge.relation_type === "contradicts" ? 'stroke-dasharray="5 3"' : "";
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"
        stroke="${edgeColor(edge.relation_type)}"
        stroke-opacity="${isSelected ? 0.95 : 0.45}"
        stroke-width="${isSelected ? 2.4 : 1.4}" ${dash} />`;
    })
    .join("");

  const nodeEls = layout.nodes
    .map(({ node, x, y, radius }) => {
      const sel = node.id === state.selectedNodeId ? "selected" : "";
      const fill = ringColor(node.ring_tier);
      const label = node.title.length > 22 ? `${node.title.slice(0, 20)}…` : node.title;
      return `
        <g class="radar-node ${sel}" data-node-id="${esc(node.id)}">
          <circle cx="${x}" cy="${y}" r="${radius}" fill="${fill}" fill-opacity="0.88"
            stroke="${node.mutability === "immutable" ? "#fef3c7" : "#0b0f17"}"
            stroke-width="${node.mutability === "immutable" ? 2 : 1.2}" />
          <text x="${x}" y="${y + radius + 13}" text-anchor="middle" fill="#cbd5e1" font-size="10.5">
            ${esc(label)}
          </text>
        </g>`;
    })
    .join("");

  svg.innerHTML = `${ringCircles}${edgeLines}${nodeEls}`;
  for (const el of svg.querySelectorAll(".radar-node")) {
    el.addEventListener("click", () => {
      state.selectedNodeId = el.getAttribute("data-node-id");
      renderRadarSvg();
      renderInspector();
    });
  }
}

function renderInspector() {
  const body = document.getElementById("radar-inspector-body");
  const g = state.graph;
  if (!g || !state.selectedNodeId) {
    body.className = "empty-state";
    body.innerHTML =
      "Select any node on the radar to inspect its ring tier, mutability, signal weight, content, and graph edges.";
    return;
  }
  const node = (g.nodes || []).find((n) => n.id === state.selectedNodeId);
  if (!node) {
    body.className = "empty-state";
    body.textContent = "Node not in current filter view.";
    return;
  }

  const connected = (g.edges || []).filter(
    (e) => e.source_node_id === node.id || e.target_node_id === node.id,
  );
  const byId = new Map((g.nodes || []).map((n) => [n.id, n]));

  body.className = "";
  body.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
      <strong>${esc(node.title)}</strong>
      <span class="tag tag-${esc(node.ring_tier)}">${esc(node.ring_tier)}</span>
    </div>
    <div class="mono muted" style="margin-top:4px;">${esc(node.id)}</div>
    <div class="inspector-meta">
      <div><span class="muted">Mutability:</span> ${esc(node.mutability)}</div>
      <div><span class="muted">Tier:</span> T${esc(node.effective_tier)}</div>
      <div><span class="muted">Mentions:</span> ${esc(node.mention_count)}</div>
      <div><span class="muted">Touches:</span> ${esc(node.touch_count)}</div>
      <div><span class="muted">Priority:</span> ${node.explicit_priority ?? "—"}</div>
      <div><span class="muted">Role:</span> ${esc(node.created_by_role || "—")}</div>
    </div>
    <div class="inspector-content">${esc(node.content)}</div>
    <div class="muted" style="font-size:12px;margin-bottom:6px;">Connected Edges (${connected.length})</div>
    <div class="stack">
      ${
        connected.length === 0
          ? '<div class="muted" style="font-size:12px;">No edges within current graph slice.</div>'
          : connected
              .map((e) => {
                const otherId = e.source_node_id === node.id ? e.target_node_id : e.source_node_id;
                const other = byId.get(otherId);
                return `<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:12px;">
                  <span class="tag tag-${esc(e.relation_type)}">${esc(e.relation_type)}</span>
                  <button type="button" class="node-citation-pill" data-node-id="${esc(otherId)}">
                    ${esc(other ? other.title : otherId.slice(0, 8))}
                  </button>
                </div>`;
              })
              .join("")
      }
    </div>
  `;
}

// ---------------------------------------------------------------------------
// 2. Escalation Triage Inbox & Resolution Modal
// ---------------------------------------------------------------------------

async function loadEscalations() {
  const params = new URLSearchParams({ limit: "50" });
  if (state.escStatus) params.set("status", state.escStatus);
  try {
    const data = await apiFetch("GET", `/api/v1/escalations?${params.toString()}`);
    state.escalations = data.escalations || [];
    if (state.escStatus === "pending") {
      updatePendingBadge(state.escalations.length);
    }
    renderEscalations();
  } catch (err) {
    showToast(`Escalations error: ${err.message}`, "err");
  }
}

function updatePendingBadge(count) {
  const badge = document.getElementById("nav-escalation-badge");
  if (count > 0) {
    badge.textContent = String(count);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

function renderEscalations() {
  const list = document.getElementById("escalations-list");
  if (!state.escalations.length) {
    list.innerHTML = `<div class="card empty-state">No escalations matching filter "${esc(state.escStatus || "all")}".</div>`;
    return;
  }

  list.innerHTML = state.escalations
    .map(
      (e) => `
      <div class="card esc-card">
        <div class="esc-head">
          <div>
            <div class="esc-question">${esc(e.question || e.employee_question)}</div>
            <div class="muted" style="font-size:13px;margin-top:4px;">Gap: ${esc(e.detected_gap)}</div>
          </div>
          <span class="tag tag-${esc(e.status)}">${esc(e.status)}</span>
        </div>
        <div class="esc-meta">
          <span>Platform: <strong>${esc(e.routed_platform)}</strong></span>
          <span>Created: ${esc(fmtDate(e.created_at))}</span>
          <span class="mono">${esc(e.id)}</span>
          ${e.locked_note_id ? `<button type="button" class="node-citation-pill" data-node-id="${esc(e.locked_note_id)}">locked:${esc(e.locked_note_id.slice(0, 8))}</button>` : ""}
        </div>
        ${e.founder_response ? `<div class="inspector-content" style="margin:0;">${esc(e.founder_response)}</div>` : ""}
        ${
          e.status === "pending"
            ? `<div class="form-actions" style="margin-top:4px;">
                <button type="button" class="btn btn-primary btn-sm" data-resolve-id="${esc(e.id)}" data-resolve-mode="approve">Approve &amp; Lock</button>
                <button type="button" class="btn btn-secondary btn-sm" data-resolve-id="${esc(e.id)}" data-resolve-mode="edit">Edit Ruling</button>
                <button type="button" class="btn btn-danger btn-sm" data-resolve-id="${esc(e.id)}" data-resolve-mode="reject">Reject</button>
              </div>`
            : ""
        }
      </div>`,
    )
    .join("");

  for (const btn of list.querySelectorAll("[data-resolve-id]")) {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-resolve-id");
      const mode = btn.getAttribute("data-resolve-mode");
      const item = state.escalations.find((x) => x.id === id);
      if (item) openResolveModal(item, mode);
    });
  }
}

function openResolveModal(item, mode) {
  document.getElementById("resolve-id").value = item.id;
  document.getElementById("resolve-action").value = mode || "approve";
  document.getElementById("resolve-title").value = "";
  document.getElementById("resolve-content").value = "";
  document.getElementById("resolve-modal-context").innerHTML = `
    <div><strong>Question:</strong> ${esc(item.question || item.employee_question)}</div>
    <div class="muted" style="margin-top:4px;"><strong>Detected Gap:</strong> ${esc(item.detected_gap)}</div>
  `;
  syncResolveActionVisibility();
  document.getElementById("resolve-modal").classList.remove("hidden");
}

function syncResolveActionVisibility() {
  const action = document.getElementById("resolve-action").value;
  const hideContent = action === "reject";
  document.getElementById("resolve-title-wrap").classList.toggle("hidden", hideContent);
  document.getElementById("resolve-content-wrap").classList.toggle("hidden", hideContent);
}

// ---------------------------------------------------------------------------
// 3. Living SOP Wiki
// ---------------------------------------------------------------------------

async function loadWikiList() {
  try {
    const data = await apiFetch("GET", "/api/v1/wiki");
    state.wikiDocs = data.documents || [];
    renderWikiList();
    if (!state.activeWikiSlug && state.wikiDocs.length > 0) {
      await loadWikiDocument(state.wikiDocs[0].slug);
    } else if (state.activeWikiSlug) {
      await loadWikiDocument(state.activeWikiSlug);
    }
  } catch (err) {
    showToast(`Wiki error: ${err.message}`, "err");
  }
}

function renderWikiList() {
  const q = document.getElementById("wiki-search").value.trim().toLowerCase();
  const list = document.getElementById("wiki-list");
  const filtered = state.wikiDocs.filter(
    (d) => !q || d.title.toLowerCase().includes(q) || d.slug.toLowerCase().includes(q),
  );
  if (!filtered.length) {
    list.innerHTML =
      '<div class="muted" style="font-size:12.5px;padding:8px;">No wiki documents found.</div>';
    return;
  }
  list.innerHTML = filtered
    .map(
      (d) => `
      <button type="button" class="wiki-item ${d.slug === state.activeWikiSlug ? "active" : ""}" data-slug="${esc(d.slug)}">
        <div class="wiki-item-title">${esc(d.title)}</div>
        <div class="wiki-item-meta">/${esc(d.slug)} · v${esc(d.version)} · ${esc(fmtDate(d.updated_at))}</div>
      </button>`,
    )
    .join("");

  for (const btn of list.querySelectorAll(".wiki-item")) {
    btn.addEventListener("click", () => void loadWikiDocument(btn.getAttribute("data-slug")));
  }
}

async function loadWikiDocument(slug) {
  state.activeWikiSlug = slug;
  renderWikiList();
  try {
    const doc = await apiFetch("GET", `/api/v1/wiki/${encodeURIComponent(slug)}`);
    state.wikiDetail = doc;
    const article = document.getElementById("wiki-article");
    article.className = "markdown-body";
    const sourcesHtml = (doc.sources || [])
      .map(
        (s) => `
        <button type="button" class="node-citation-pill" data-node-id="${esc(s.node_id)}" style="margin:2px;">
          ${esc(s.title)} (${esc(s.ring_tier)})
        </button>`,
      )
      .join("");
    article.innerHTML = `
      <div class="esc-meta" style="margin-bottom:10px;">
        <span class="tag tag-active">v${esc(doc.version)}</span>
        <span class="mono">/${esc(doc.slug)}</span>
        <span>Updated ${esc(fmtDate(doc.updated_at))}</span>
      </div>
      ${renderMarkdown(doc.markdown_body)}
      <hr />
      <div>
        <div class="muted" style="font-size:12px;margin-bottom:6px;">Verified Source Nodes (${(doc.sources || []).length})</div>
        <div>${sourcesHtml || '<span class="muted">None</span>'}</div>
      </div>
    `;
  } catch (err) {
    showToast(`Failed to load SOP "${slug}": ${err.message}`, "err");
  }
}

// ---------------------------------------------------------------------------
// 4. Morning Diff / Operations Feed
// ---------------------------------------------------------------------------

async function loadCompaction() {
  try {
    const data = await apiFetch("GET", "/api/v1/compaction/latest");
    state.compaction = data;
    renderCompaction();
  } catch (err) {
    if (err.status === 404) {
      state.compaction = null;
      renderCompaction();
      return;
    }
    showToast(`Compaction feed error: ${err.message}`, "err");
  }
}

function renderCompaction() {
  const el = document.getElementById("compaction-body");
  const r = state.compaction;
  if (!r) {
    el.innerHTML =
      '<div class="card empty-state">No Beauty Sleep compaction runs recorded yet. Click "Run Compaction Now" above to execute Flow D.</div>';
    return;
  }
  const d = r.diff_summary || {};
  const stale = d.stale_doc_sections || [];
  const friction = d.workflow_friction_bottlenecks || [];
  const candidates = d.tier1_promotion_candidates || [];
  const wikis = d.wiki_slugs_updated || [];

  el.innerHTML = `
    <div class="kpi-strip">
      <div class="kpi-card"><div class="kpi-label">Nodes Merged</div><div class="kpi-value">${esc(r.nodes_merged)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Conflicts Flagged</div><div class="kpi-value" style="color:var(--danger);">${esc(r.conflicts_flagged)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Nodes Promoted</div><div class="kpi-value" style="color:var(--ok);">${esc(r.nodes_promoted)}</div></div>
      <div class="kpi-card"><div class="kpi-label">Nodes Decayed</div><div class="kpi-value" style="color:var(--muted);">${esc(r.nodes_decayed)}</div></div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3>Run Summary</h3>
        <span class="mono muted">${esc(r.run_id)} · ${esc(fmtDate(r.completed_at || r.started_at))}</span>
      </div>
      <div class="esc-meta">
        <span>Clusters processed: <strong>${esc(d.clusters_processed ?? 0)}</strong></span>
        <span>Tags normalized: <strong>${esc(d.tags_normalized ?? 0)}</strong></span>
        <span>Wiki SOPs updated: <strong>${wikis.length ? wikis.map(esc).join(", ") : "none"}</strong></span>
      </div>
    </div>

    ${
      stale.length
        ? `<div class="card">
            <div class="card-header"><h3>Stale ClickUp Doc Sections (SOP Drift)</h3><span class="tag tag-contradicts">${stale.length}</span></div>
            <div class="stack">
              ${stale
                .map(
                  (s) => `<div style="font-size:13px;">
                    <strong>${esc(s.doc_title)}</strong> drifted against ticket <strong>${esc(s.ticket_title)}</strong>
                    ${s.inline_comment_posted ? '<span class="tag tag-approved">Inline comment posted</span>' : ""}
                  </div>`,
                )
                .join("")}
            </div>
          </div>`
        : ""
    }

    ${
      friction.length
        ? `<div class="card">
            <div class="card-header"><h3>Workflow Friction Bottlenecks</h3><span class="tag tag-pending">${friction.length}</span></div>
            <div class="stack">
              ${friction
                .map(
                  (f) => `<div style="font-size:13px;">
                    <span class="tag">${esc(f.platform)}</span>
                    <strong>${esc(f.external_ref_id)}</strong> — ${esc(f.friction_type)} (${esc(f.occurrences)}×)
                  </div>`,
                )
                .join("")}
            </div>
          </div>`
        : ""
    }

    ${
      candidates.length
        ? `<div class="card">
            <div class="card-header"><h3>Tier 1 Promotion Candidates</h3></div>
            <div class="stack">
              ${candidates
                .map(
                  (
                    c,
                  ) => `<div style="display:flex;justify-content:space-between;align-items:center;">
                    <span>${esc(c.title)} <span class="muted">(prevalence ${esc(c.prevalence)})</span></span>
                    <button type="button" class="node-citation-pill" data-node-id="${esc(c.note_id)}">inspect</button>
                  </div>`,
                )
                .join("")}
            </div>
          </div>`
        : ""
    }

    <details class="card">
      <summary style="cursor:pointer;font-weight:600;">Raw diff_summary JSON</summary>
      <pre class="json-pre">${esc(JSON.stringify(d, null, 2))}</pre>
    </details>
  `;
}

// ---------------------------------------------------------------------------
// 5. Executive KPI Deflection Dashboard
// ---------------------------------------------------------------------------

async function loadMetrics() {
  try {
    const data = await apiFetch(
      "GET",
      `/api/v1/metrics/deflection?timeframe=${encodeURIComponent(state.timeframe)}`,
    );
    state.metrics = data;
    renderMetrics();
  } catch (err) {
    showToast(`Metrics error: ${err.message}`, "err");
  }
}

function renderMetrics() {
  const el = document.getElementById("metrics-body");
  const m = state.metrics;
  if (!m) {
    el.innerHTML = '<div class="card empty-state">No metrics loaded.</div>';
    return;
  }
  const pct = Math.round((m.deflection_rate || 0) * 1000) / 10;
  const circ = 2 * Math.PI * 56;
  const offset = circ * (1 - Math.max(0, Math.min(1, m.deflection_rate || 0)));
  const autoPct = m.total_queries > 0 ? (m.automated_resolutions / m.total_queries) * 100 : 0;
  const escPct = m.total_queries > 0 ? (m.escalations / m.total_queries) * 100 : 0;

  el.innerHTML = `
    <div class="card gauge-card">
      <svg width="150" height="150" viewBox="0 0 150 150" role="img" aria-label="Deflection Rate ${pct}%">
        <circle cx="75" cy="75" r="56" fill="none" stroke="#253048" stroke-width="14" />
        <circle cx="75" cy="75" r="56" fill="none" stroke="#22c55e" stroke-width="14"
          stroke-linecap="round"
          stroke-dasharray="${circ.toFixed(1)}"
          stroke-dashoffset="${offset.toFixed(1)}"
          transform="rotate(-90 75 75)" />
        <text x="75" y="72" text-anchor="middle" fill="#e6edf7" font-size="24" font-weight="700">${pct}%</text>
        <text x="75" y="92" text-anchor="middle" fill="#92a3bd" font-size="11">DEFLECTION</text>
      </svg>
      <div class="muted" style="font-size:12px;">Window: ${esc(m.timeframe)}</div>
    </div>

    <div class="stack">
      <div class="kpi-strip">
        <div class="kpi-card">
          <div class="kpi-label">Total Queries</div>
          <div class="kpi-value">${esc(m.total_queries)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Automated Resolutions</div>
          <div class="kpi-value" style="color:var(--ok);">${esc(m.automated_resolutions)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Founder Escalations</div>
          <div class="kpi-value" style="color:var(--warn);">${esc(m.escalations)}</div>
        </div>
      </div>

      <div class="card">
        <div class="card-header"><h3>Resolution Mix</h3></div>
        <div class="esc-meta">
          <span>Automated: <strong>${autoPct.toFixed(1)}%</strong></span>
          <span>Escalated: <strong>${escPct.toFixed(1)}%</strong></span>
        </div>
        <div class="ratio-bar">
          <div class="ratio-auto" style="width:${autoPct}%;"></div>
          <div class="ratio-esc" style="width:${escPct}%;"></div>
        </div>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// 6. Multi-Channel Simulator Test Console
// ---------------------------------------------------------------------------

function renderSimFeed() {
  const el = document.getElementById("sim-feed");
  if (!state.simFeed.length) {
    el.className = "stack empty-state";
    el.textContent =
      "Events sent via POST /api/v1/events/ingest will appear here with rendered replies, citations, and escalation details.";
    return;
  }
  el.className = "stack";
  el.innerHTML = state.simFeed
    .map((entry) => {
      const r = entry.response;
      const action = r?.response_action;
      const citations = action?.citations || [];
      return `
        <div class="sim-entry">
          <div class="esc-head">
            <div class="esc-meta">
              <span class="tag">${esc(entry.request.platform)}</span>
              <span class="tag">${esc(entry.request.event_type)}</span>
              <span>${esc(entry.request.resolved_role)}</span>
            </div>
            <span class="tag tag-${esc(r.status)}">${esc(r.status)}</span>
          </div>
          <div><strong>Input:</strong> ${esc(entry.request.text)}</div>
          ${
            action
              ? `<div class="markdown-body" style="background:var(--surface);padding:10px;border-radius:8px;border:1px solid var(--border);">
                  ${renderMarkdown(action.body_markdown)}
                </div>`
              : ""
          }
          ${
            citations.length
              ? `<div class="esc-meta">Citations: ${citations
                  .map(
                    (c) =>
                      `<button type="button" class="node-citation-pill" data-node-id="${esc(c.node_id)}">${esc(c.title)} (${esc(c.ring_tier)})</button>`,
                  )
                  .join(" ")}</div>`
              : ""
          }
          <details>
            <summary class="muted" style="cursor:pointer;font-size:12px;">Raw JSON (${esc(r.event_id)})</summary>
            <pre class="json-pre">${esc(JSON.stringify(r, null, 2))}</pre>
          </details>
        </div>`;
    })
    .join("");
}

// ---------------------------------------------------------------------------
// Navigation & Event Wiring
// ---------------------------------------------------------------------------

async function switchView(view) {
  state.activeView = view;
  for (const btn of document.querySelectorAll(".nav-btn")) {
    btn.classList.toggle("active", btn.getAttribute("data-view") === view);
  }
  for (const sec of document.querySelectorAll(".view")) {
    sec.classList.toggle("active", sec.id === `view-${view}`);
  }
  const meta = VIEW_META[view];
  if (meta) {
    document.getElementById("view-title").textContent = meta.title;
    document.getElementById("view-subtitle").textContent = meta.subtitle;
  }
  await refreshActiveView();
}

async function refreshActiveView() {
  if (state.activeView === "radar") await loadRadar();
  else if (state.activeView === "escalations") await loadEscalations();
  else if (state.activeView === "wiki") await loadWikiList();
  else if (state.activeView === "compaction") await loadCompaction();
  else if (state.activeView === "metrics") await loadMetrics();
}

function wireEvents() {
  for (const btn of document.querySelectorAll(".nav-btn")) {
    btn.addEventListener("click", () => void switchView(btn.getAttribute("data-view")));
  }

  document.getElementById("btn-refresh").addEventListener("click", () => {
    void checkHealth();
    void refreshActiveView();
  });

  // Global click handler for [node:UUID] citation pills -> jump to Memory Radar
  document.addEventListener("click", (ev) => {
    const pill = ev.target.closest?.(".node-citation-pill");
    if (!pill) return;
    const nodeId = pill.getAttribute("data-node-id");
    if (!nodeId) return;
    state.selectedNodeId = nodeId;
    void switchView("radar");
  });

  // Radar filters
  for (const cb of document.querySelectorAll(".radar-tier")) {
    cb.addEventListener("change", () => void loadRadar());
  }
  document.getElementById("radar-limit").addEventListener("change", () => void loadRadar());

  // Escalation filters
  for (const btn of document.querySelectorAll("[data-esc-status]")) {
    btn.addEventListener("click", () => {
      for (const b of document.querySelectorAll("[data-esc-status]")) b.classList.remove("active");
      btn.classList.add("active");
      state.escStatus = btn.getAttribute("data-esc-status") || "";
      void loadEscalations();
    });
  }

  // Resolve modal
  const closeResolve = () => document.getElementById("resolve-modal").classList.add("hidden");
  document.getElementById("btn-close-resolve").addEventListener("click", closeResolve);
  document.getElementById("btn-cancel-resolve").addEventListener("click", closeResolve);
  document.getElementById("resolve-action").addEventListener("change", syncResolveActionVisibility);
  document.getElementById("resolve-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const id = document.getElementById("resolve-id").value;
    const action = document.getElementById("resolve-action").value;
    const title = document.getElementById("resolve-title").value.trim();
    const content = document.getElementById("resolve-content").value.trim();
    const resolverId = document.getElementById("resolve-identity-id").value.trim();

    const payload = { action };
    if (action !== "reject") {
      if (!content) {
        showToast("Please provide the founder ruling content.", "err");
        return;
      }
      payload.content = content;
      if (title) payload.title = title;
    }
    if (resolverId) payload.resolver_identity_id = resolverId;

    try {
      const res = await apiFetch(
        "POST",
        `/api/v1/escalations/${encodeURIComponent(id)}/resolve`,
        payload,
      );
      closeResolve();
      showToast(
        res.locked_node_id
          ? `Resolved & locked node ${res.locked_node_id.slice(0, 8)}`
          : `Escalation ${res.resolution_status}`,
      );
      await loadEscalations();
    } catch (err) {
      showToast(`Resolution failed: ${err.message}`, "err");
    }
  });

  // Wiki search
  document.getElementById("wiki-search").addEventListener("input", renderWikiList);

  // Compaction trigger
  document.getElementById("btn-run-compaction").addEventListener("click", async () => {
    const btn = document.getElementById("btn-run-compaction");
    btn.disabled = true;
    try {
      const res = await apiFetch("POST", "/api/v1/compaction/run", {
        force_full: document.getElementById("comp-force-full").checked,
        lookback_hours: Number(document.getElementById("comp-lookback").value) || 24,
        decay_days: Number(document.getElementById("comp-decay").value) || 30,
        post_drift_comments: document.getElementById("comp-drift-comments").checked,
      });
      if (res.run) {
        state.compaction = res.run;
        renderCompaction();
      } else {
        await loadCompaction();
      }
      showToast(`Compaction completed (${res.job_id.slice(0, 8)})`);
    } catch (err) {
      showToast(`Compaction failed: ${err.message}`, "err");
    } finally {
      btn.disabled = false;
    }
  });

  // Metrics timeframe
  for (const btn of document.querySelectorAll("[data-tf]")) {
    btn.addEventListener("click", () => {
      for (const b of document.querySelectorAll("[data-tf]")) b.classList.remove("active");
      btn.classList.add("active");
      state.timeframe = btn.getAttribute("data-tf") || "7d";
      void loadMetrics();
    });
  }

  // Simulator
  const simPlatform = document.getElementById("sim-platform");
  const toggleArtifact = () => {
    document
      .getElementById("sim-artifact-fields")
      .classList.toggle("hidden", simPlatform.value !== "clickup");
  };
  simPlatform.addEventListener("change", toggleArtifact);

  for (const btn of document.querySelectorAll("[data-preset]")) {
    btn.addEventListener("click", () => {
      const p = btn.getAttribute("data-preset");
      if (p === "query") {
        simPlatform.value = "simulator";
        document.getElementById("sim-event-type").value = "direct_query";
        document.getElementById("sim-role").value = "employee";
        document.getElementById("sim-user").value = "sim-emp-1";
        document.getElementById("sim-channel").value = "sim-ops";
        document.getElementById("sim-text").value =
          "What is our refund approval policy for enterprise orders over $500?";
      } else if (p === "passive") {
        simPlatform.value = "simulator";
        document.getElementById("sim-event-type").value = "passive_message";
        document.getElementById("sim-role").value = "founder";
        document.getElementById("sim-user").value = "sim-founder-1";
        document.getElementById("sim-channel").value = "sim-leadership";
        document.getElementById("sim-text").value =
          "Policy update: all refunds above $500 require written founder approval before processing. #refund-policy";
      } else if (p === "clickup") {
        simPlatform.value = "clickup";
        document.getElementById("sim-event-type").value = "direct_query";
        document.getElementById("sim-role").value = "employee";
        document.getElementById("sim-user").value = "cu-user-42";
        document.getElementById("sim-channel").value = "cu-task-101";
        document.getElementById("sim-text").value =
          "Ticket moved to Needs Founder: can we grant a 60-day payment extension for Acme Corp?";
      }
      toggleArtifact();
    });
  }

  document.getElementById("btn-sim-clear").addEventListener("click", () => {
    state.simFeed = [];
    renderSimFeed();
  });

  document.getElementById("sim-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const platform = simPlatform.value;
    const payload = {
      event_id: `sim-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      platform,
      channel_id: document.getElementById("sim-channel").value.trim(),
      thread_id: document.getElementById("sim-thread").value.trim() || null,
      platform_user_id: document.getElementById("sim-user").value.trim(),
      resolved_role: document.getElementById("sim-role").value,
      event_type: document.getElementById("sim-event-type").value,
      text: document.getElementById("sim-text").value.trim(),
      timestamp: new Date().toISOString(),
    };
    if (platform === "clickup") {
      payload.artifact_context = {
        artifact_type: "ticket",
        external_id: document.getElementById("sim-art-id").value.trim() || "cu-task-101",
        list_or_folder: document.getElementById("sim-art-list").value.trim() || "Operations",
        status_to: "Needs Founder",
      };
    }

    try {
      const res = await apiFetch("POST", "/api/v1/events/ingest", payload);
      state.simFeed.unshift({ request: payload, response: res });
      renderSimFeed();
      showToast(`Event ${res.status}`);
    } catch (err) {
      showToast(`Ingest failed: ${err.message}`, "err");
    }
  });

  // Settings modal
  const openSettings = () => {
    document.getElementById("settings-base-url").value = state.baseUrl;
    document.getElementById("settings-token").value = state.token;
    document.getElementById("settings-modal").classList.remove("hidden");
  };
  const closeSettings = () => document.getElementById("settings-modal").classList.add("hidden");
  document.getElementById("btn-open-settings").addEventListener("click", openSettings);
  document.getElementById("btn-banner-settings").addEventListener("click", openSettings);
  document.getElementById("btn-close-settings").addEventListener("click", closeSettings);
  document.getElementById("btn-cancel-settings").addEventListener("click", closeSettings);
  document.getElementById("settings-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    state.baseUrl = document.getElementById("settings-base-url").value.trim();
    state.token = document.getElementById("settings-token").value.trim();
    sessionStorage.setItem("zg_api_base", state.baseUrl);
    sessionStorage.setItem("zg_api_token", state.token);
    closeSettings();
    await checkHealth();
    await refreshActiveView();
    showToast("Connection settings updated");
  });
}

// Bootstrap
wireEvents();
void checkHealth();
void loadRadar();
