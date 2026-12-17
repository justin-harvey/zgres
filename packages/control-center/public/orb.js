/* Memory orb: a canvas view of the tenant's notes, adapted from the INman threat-flow orb.
   Distance from the centre = ring (core, connective, exterior). Sector = the note's most
   common tag. Dot size = how often it is cited or mentioned. White halo = locked
   (Tier 0/1 or human-verified). Notes touched in the last 7 days pulse.
   Note text is untrusted: it only reaches the DOM through textContent. */
(() => {
  const PALETTE = [
    "#60a5fa",
    "#f59e0b",
    "#34d399",
    "#f472b6",
    "#a78bfa",
    "#22d3ee",
    "#fb923c",
    "#a3e635",
  ];
  const OTHER = "#94a3b8";
  const MAX_SECTORS = 8;
  const BANDS = { core: [0.1, 0.34], active: [0.42, 0.66], perimeter: [0.74, 0.95] };
  const RING_LABEL = { core: "CORE", active: "CONNECTIVE", perimeter: "EXTERIOR" };
  const EDGE = {
    contradicts: "#f87171",
    supports: "#4ade80",
    refines: "#38bdf8",
    supersedes: "#c084fc",
    superseded_by: "#c084fc",
  };
  const PULSE_MS = 7 * 864e5;
  const INTRO_MS = 1100;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const hash = (s) => {
    let x = 2166136261;
    for (let i = 0; i < s.length; i++) {
      x ^= s.charCodeAt(i);
      x = Math.imul(x, 16777619);
    }
    return ((x >>> 0) % 100000) / 100000;
  };

  /** Top tags by note count become sectors; everything else shares "other". */
  const tailOf = (tag) => tag.slice(tag.lastIndexOf(":") + 1) || tag;

  /** Labels without the namespace and without a prefix every label shares, then cut to 22. */
  function shortLabels(tags) {
    const tails = tags.map(tailOf);
    let common = "";
    if (tails.length > 1) {
      common = tails.reduce((a, b) => {
        let i = 0;
        while (i < a.length && a[i] === b[i]) i++;
        return a.slice(0, i);
      });
      common = common.slice(0, common.search(/[-_ ][^-_ ]*$/) + 1);
    }
    return tails.map((t) => {
      const rest = t.slice(common.length) || t;
      return rest.length > 22 ? `${rest.slice(0, 21)}…` : rest;
    });
  }

  function buildSectors(nodes) {
    const counts = new Map();
    for (const n of nodes) for (const t of n.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
    // A tag on more than half the notes (e.g. "artifact:doc") says nothing about where a
    // note belongs, so it is not a sector unless nothing else is left.
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const specific = ranked.filter(([, c]) => c <= nodes.length / 2);
    const candidates = (specific.length ? specific : ranked).slice(0, MAX_SECTORS);
    const total = new Map(candidates);
    // Each note goes to its most specific candidate tag (fewest notes).
    const assigned = nodes.map((n) => {
      let best = null;
      for (const t of n.tags || []) {
        if (!total.has(t)) continue;
        if (best === null || total.get(t) < total.get(best)) best = t;
      }
      return best;
    });
    const used = candidates.filter(([id]) => assigned.includes(id));
    const labels = shortLabels(used.map(([id]) => id));
    const sectors = used.map(([id], i) => ({
      id,
      label: labels[i],
      full: id,
      color: PALETTE[i],
      n: 0,
    }));
    const idx = new Map(sectors.map((s, i) => [s.id, i]));
    if (assigned.some((t) => t === null)) {
      sectors.push({
        id: "__other",
        label: sectors.length ? "other" : "untagged",
        full: "",
        color: OTHER,
        n: 0,
      });
    }
    const sectorOf = new Map();
    nodes.forEach((n, k) => {
      const i = assigned[k] === null ? sectors.length - 1 : idx.get(assigned[k]);
      sectors[i].n++;
      sectorOf.set(n.id, i);
    });
    return { sectors, sectorOf };
  }

  class MemoryOrb {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.tip = opts.tip || null;
      this.labels = opts.labels !== false;
      this.onSelect = opts.onSelect || (() => {});
      this.nodes = [];
      this.edges = [];
      this.sectors = [];
      this.pts = [];
      this.byId = new Map();
      this.focus = null;
      this.selected = null;
      this.introStart = 0;
      this.running = false;
      canvas.addEventListener("pointermove", (e) => this.hover(e));
      canvas.addEventListener("pointerleave", () => this.hideTip());
      canvas.addEventListener("click", (e) => {
        const p = this.nearest(e);
        if (p) this.onSelect(p.n.id);
      });
      new ResizeObserver(() => this.layout()).observe(canvas);
    }

    setData(nodes, edges) {
      this.nodes = nodes || [];
      this.edges = edges || [];
      const { sectors, sectorOf } = buildSectors(this.nodes);
      this.sectors = sectors;
      const now = Date.now();
      this.pts = this.nodes.map((n) => {
        const si = sectorOf.get(n.id);
        const band = BANDS[n.ring_tier] || BANDS.perimeter;
        const sig = (n.touch_count || 0) + (n.mention_count || 0);
        const touched = n.last_touched_at ? Date.parse(n.last_touched_at) : 0;
        return {
          n,
          si,
          u: 0.06 + hash(n.id) * 0.88,
          f: band[0] + hash(`${n.id}r`) * (band[1] - band[0]),
          s: Math.min(7.5, 2 + Math.log2(1 + sig) * 1.3),
          locked: n.mutability === "immutable",
          recent: touched && now - touched < PULSE_MS,
          x: 0,
          y: 0,
        };
      });
      this.byId = new Map(this.pts.map((p) => [p.n.id, p]));
      if (this.selected && !this.byId.has(this.selected)) this.selected = null;
      this.introStart = reduce ? 0 : performance.now();
      this.layout();
      this.start();
    }

    setFocus(sectorId) {
      this.focus = sectorId;
      this.draw();
    }

    select(id) {
      this.selected = id;
      this.draw();
    }

    start() {
      if (reduce || this.running) return;
      this.running = true;
      const tick = () => {
        this.draw();
        const animating =
          performance.now() - this.introStart < INTRO_MS || this.pts.some((p) => p.recent);
        if (animating && this.canvas.isConnected) requestAnimationFrame(tick);
        else this.running = false;
      };
      requestAnimationFrame(tick);
    }

    layout() {
      const W = this.canvas.clientWidth;
      const H = this.canvas.clientHeight;
      if (!W || !H) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      this.dpr = dpr;
      this.canvas.width = W * dpr;
      this.canvas.height = H * dpr;
      const room = this.labels && W >= 520 ? 104 : 22;
      this.geo = {
        W,
        H,
        cx: W / 2,
        cy: H / 2,
        R: Math.max(40, Math.min(W / 2 - room - 20, H / 2 - 30)),
      };
      this.draw();
    }

    sectorArc(i) {
      const n = Math.max(1, this.sectors.length);
      const gap = n > 1 ? 0.05 : 0;
      return [
        -Math.PI / 2 + (i * 2 * Math.PI) / n + gap,
        -Math.PI / 2 + ((i + 1) * 2 * Math.PI) / n - gap,
      ];
    }

    place(p, k) {
      const { cx, cy, R } = this.geo;
      const [a0, a1] = this.sectorArc(p.si);
      const a = a0 + p.u * (a1 - a0);
      const e = 1 - (1 - k) ** 3;
      const r = R * (0.98 + (p.f - 0.98) * e);
      p.a = a;
      p.x = cx + Math.cos(a) * r;
      p.y = cy + Math.sin(a) * r;
    }

    draw() {
      if (!this.geo) return;
      const c = this.ctx;
      const { W, H, cx, cy, R } = this.geo;
      const t = performance.now();
      const k = this.introStart ? Math.min(1, (t - this.introStart) / INTRO_MS) : 1;
      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      c.clearRect(0, 0, W, H);
      const font = (w, s) => `${w} ${s}px system-ui, -apple-system, Segoe UI, Roboto, sans-serif`;

      // Sphere body, latitude lines and ring guides.
      const g = c.createRadialGradient(cx - R * 0.3, cy - R * 0.35, R * 0.05, cx, cy, R * 1.05);
      g.addColorStop(0, "rgba(64,96,150,0.55)");
      g.addColorStop(0.55, "rgba(20,35,64,0.55)");
      g.addColorStop(1, "rgba(8,14,28,0.2)");
      c.fillStyle = g;
      c.beginPath();
      c.arc(cx, cy, R * 1.02, 0, Math.PI * 2);
      c.fill();
      c.strokeStyle = "rgba(157,180,214,0.10)";
      c.lineWidth = 1;
      for (let i = 1; i <= 3; i++) {
        c.beginPath();
        c.ellipse(cx, cy, R, R * 0.25 * i, 0, 0, Math.PI * 2);
        c.stroke();
      }
      c.beginPath();
      c.ellipse(cx, cy, R * 0.45, R, 0, 0, Math.PI * 2);
      c.stroke();
      c.setLineDash([2, 5]);
      c.strokeStyle = "rgba(157,180,214,0.2)";
      for (const f of [0.38, 0.7, 0.98]) {
        c.beginPath();
        c.arc(cx, cy, R * f, 0, Math.PI * 2);
        c.stroke();
      }
      c.setLineDash([]);
      c.font = font(600, 10);
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillStyle = "rgba(223,231,245,0.45)";
      for (const [tier, [, hi]] of Object.entries(BANDS))
        c.fillText(RING_LABEL[tier], cx, cy - R * hi + (tier === "core" ? 0 : 9));

      // Sector arcs on the rim, with straight labels outside.
      c.font = font(600, 11.5);
      this.sectors.forEach((s, i) => {
        const [a0, a1] = this.sectorArc(i);
        const dim = this.focus && this.focus !== s.id;
        c.strokeStyle = s.color;
        c.globalAlpha = dim ? 0.15 : 0.85;
        c.lineWidth = 4;
        c.beginPath();
        c.arc(cx, cy, R * 1.04, a0, a1);
        c.stroke();
        if (this.labels && W >= 520) {
          const am = (a0 + a1) / 2;
          const lx = cx + Math.cos(am) * (R * 1.04 + 14);
          const ly = cy + Math.sin(am) * (R * 1.04 + 14);
          c.globalAlpha = dim ? 0.35 : 1;
          c.fillStyle = "#dfe7f5";
          c.textAlign = Math.cos(am) > 0.25 ? "left" : Math.cos(am) < -0.25 ? "right" : "center";
          c.fillText(s.label, lx, ly);
        }
        c.globalAlpha = 1;
      });

      for (const p of this.pts) this.place(p, k);

      // Edges: faint chords, brighter when they touch the selected note.
      if (k >= 1) {
        for (const e of this.edges) {
          const s = this.byId.get(e.source_node_id);
          const d = this.byId.get(e.target_node_id);
          if (!s || !d) continue;
          const hot = this.selected && (s.n.id === this.selected || d.n.id === this.selected);
          const dim =
            this.focus &&
            this.sectors[s.si].id !== this.focus &&
            this.sectors[d.si].id !== this.focus;
          c.strokeStyle = EDGE[e.relation_type] || "#9db4d6";
          c.globalAlpha = hot ? 0.9 : dim ? 0.04 : 0.12 + 0.3 * (e.hebbian_weight || 0);
          c.lineWidth = hot ? 1.8 : 1;
          if (e.relation_type === "contradicts") c.setLineDash([4, 3]);
          c.beginPath();
          c.moveTo(s.x, s.y);
          c.quadraticCurveTo(
            ((s.x + d.x) / 2) * 0.7 + cx * 0.3,
            ((s.y + d.y) / 2) * 0.7 + cy * 0.3,
            d.x,
            d.y,
          );
          c.stroke();
          c.setLineDash([]);
        }
      }

      // Dots.
      c.globalCompositeOperation = "lighter";
      for (const p of this.pts) {
        const s = this.sectors[p.si];
        const dim = this.focus && this.focus !== s.id;
        c.globalAlpha = dim ? 0.08 : 0.9;
        c.fillStyle = s.color;
        c.strokeStyle = s.color;
        c.lineWidth = 1;
        const nl = 2 + p.s * 0.9;
        c.beginPath();
        c.moveTo(p.x, p.y);
        c.lineTo(p.x + Math.cos(p.a) * nl, p.y + Math.sin(p.a) * nl);
        c.stroke();
        c.beginPath();
        c.arc(p.x, p.y, p.s, 0, Math.PI * 2);
        c.fill();
        if (p.recent && !dim && !reduce) {
          const pulse = (Math.sin(t / 600 + p.u * 40) + 1) / 2;
          c.globalAlpha = 0.14 + 0.2 * pulse;
          c.beginPath();
          c.arc(p.x, p.y, p.s + 3 + 3 * pulse, 0, Math.PI * 2);
          c.fill();
        }
      }
      c.globalCompositeOperation = "source-over";
      for (const p of this.pts) {
        const dim = this.focus && this.focus !== this.sectors[p.si].id;
        if (p.locked && !dim) {
          c.globalAlpha = 0.9;
          c.strokeStyle = "#ffffff";
          c.lineWidth = 1.2;
          c.beginPath();
          c.arc(p.x, p.y, p.s + 2.2, 0, Math.PI * 2);
          c.stroke();
        }
        if (p.n.id === this.selected) {
          c.globalAlpha = 1;
          c.strokeStyle = "#ffffff";
          c.lineWidth = 2;
          c.beginPath();
          c.arc(p.x, p.y, p.s + 6, 0, Math.PI * 2);
          c.stroke();
        }
      }
      c.globalAlpha = 1;

      const core = c.createRadialGradient(cx, cy, 0, cx, cy, R * 0.16);
      core.addColorStop(0, "rgba(223,231,245,0.28)");
      core.addColorStop(1, "rgba(223,231,245,0)");
      c.fillStyle = core;
      c.beginPath();
      c.arc(cx, cy, R * 0.16, 0, Math.PI * 2);
      c.fill();
      if (!this.pts.length) {
        c.fillStyle = "rgba(223,231,245,0.7)";
        c.font = font(400, 13);
        c.textAlign = "center";
        c.fillText("No notes yet", cx, cy);
      }
    }

    nearest(ev) {
      const r = this.canvas.getBoundingClientRect();
      const x = ev.clientX - r.left;
      const y = ev.clientY - r.top;
      let best = null;
      let bd = 144;
      for (const p of this.pts) {
        if (this.focus && this.sectors[p.si].id !== this.focus) continue;
        const d = (p.x - x) ** 2 + (p.y - y) ** 2;
        if (d < bd) {
          bd = d;
          best = p;
        }
      }
      return best;
    }

    hover(ev) {
      const p = this.nearest(ev);
      this.canvas.style.cursor = p ? "pointer" : "default";
      if (!p || !this.tip) return this.hideTip();
      const n = p.n;
      const b = document.createElement("b");
      b.textContent = n.title;
      b.style.display = "block";
      const m = document.createElement("div");
      m.className = "m";
      const ring =
        { core: "core", active: "connective", perimeter: "exterior" }[n.ring_tier] || n.ring_tier;
      m.textContent = `${ring} · ${(n.tags || []).join(", ") || "no tags"} · ${n.touch_count || 0} touches${p.locked ? " · locked" : ""}`;
      this.tip.replaceChildren(b, m);
      this.tip.classList.remove("hidden");
      const tw = this.tip.offsetWidth;
      this.tip.style.left = `${Math.min(window.innerWidth - tw - 8, ev.clientX + 14)}px`;
      this.tip.style.top = `${ev.clientY + 14}px`;
    }

    hideTip() {
      if (this.tip) this.tip.classList.add("hidden");
    }
  }

  window.MemoryOrb = MemoryOrb;
})();
