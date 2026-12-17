/* Memory orb: an animated canvas view of the tenant's notes, adapted from the INman threat-flow orb.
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
  const INTRO_MS = 1500;
  const TRAIL_LEAD_MS = 700; // anchors alone before the walk starts
  const TRAIL_STEP_MS = 380;
  const TRAIL_DRAW_MS = 340;
  const ZOOM_MS = 950;
  const FOCUS_SPAN = Math.PI * 2 * 0.84;
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const hash = (s) => {
    let x = 2166136261;
    for (let i = 0; i < s.length; i++) {
      x ^= s.charCodeAt(i);
      x = Math.imul(x, 16777619);
    }
    return ((x >>> 0) % 100000) / 100000;
  };

  /** Tags that say where a note came from (platform, artifact kind), not what it is about. */
  const SYSTEM_TAG = /^(platform|artifact|sme|axiom|anchor):/;
  const tailOf = (tag) => tag.slice(tag.lastIndexOf(":") + 1) || tag;
  /** "folder:refund-policy" -> "Refund policy": no namespace, spaces, sentence case. */
  const humanize = (text) => {
    const words = text.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
  };
  /** Shared with app.js, which loads after this script. */
  window.ZgTags = {
    isSystem: (tag) => SYSTEM_TAG.test(tag),
    label: (tag) => humanize(tailOf(tag)) || tag,
  };

  /** Top tags by note count become sectors; everything else shares "other". */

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
      const rest = humanize(t.slice(common.length) || t);
      return rest.length > 22 ? `${rest.slice(0, 21)}…` : rest;
    });
  }

  function buildSectors(nodes) {
    const counts = new Map();
    for (const n of nodes)
      for (const t of n.tags || [])
        if (!SYSTEM_TAG.test(t)) counts.set(t, (counts.get(t) || 0) + 1);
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
      full: window.ZgTags.label(id),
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

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const easeInOut = (v) => (v < 0.5 ? 4 * v * v * v : 1 - (-2 * v + 2) ** 3 / 2);
  const easeOutBack = (v) => {
    const c = 1.4;
    return 1 + (c + 1) * (v - 1) ** 3 + c * (v - 1) ** 2;
  };
  const lerp = (a, b, v) => a + (b - a) * v;

  /*
   * Motion model. Every dot has a home position (its sector wedge and ring band) and, while
   * its sector is zoomed, a focus position: the wedge fanned out to most of the circle and
   * relaxed so dots do not overlap. `z` (0 overview, 1 zoomed) is animated over ZOOM_MS.
   * Dots outside the zoomed sector fly out past the rim and fade, each with its own delay,
   * so zooming back out reads as the surface repopulating in a wave. The same staggered
   * fly-in plays when data first loads. A slow idle drift and turning meridians keep the
   * sphere alive; prefers-reduced-motion turns all of it off.
   */
  class MemoryOrb {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.tip = opts.tip || null;
      this.labels = opts.labels !== false;
      this.onSelect = opts.onSelect || (() => {});
      this.onFocus = opts.onFocus || (() => {});
      this.nodes = [];
      this.edges = [];
      this.sectors = [];
      this.pts = [];
      this.byId = new Map();
      this.focus = null; // sector id the caller asked for (drives tables and buttons)
      this.zs = null; // sector id currently drawn zoomed (lags focus while animating)
      this.z0 = 0;
      this.z1 = 0;
      this.zt = 0;
      this.pending = undefined;
      this.selected = null;
      this.hoverId = null;
      this.hoverSector = null;
      this.closeBox = null;
      this.introStart = 0;
      this.running = false;
      this.trail = null; // recall walk drawn on top (Ask, UX-17)
      canvas.addEventListener("pointermove", (e) => this.hover(e));
      canvas.addEventListener("pointerleave", () => {
        this.hoverId = null;
        this.hoverSector = null;
        this.hideTip();
        this.kick();
      });
      canvas.addEventListener("click", (e) => this.click(e));
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && this.focus && this.visible()) this.userFocus(null);
      });
      document.addEventListener("visibilitychange", () => this.start());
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
          band,
          u: 0.06 + hash(n.id) * 0.88,
          f: band[0] + hash(`${n.id}r`) * (band[1] - band[0]),
          d: hash(`${n.id}d`) * 0.5, // stagger for fly-in and fly-out
          w: hash(`${n.id}w`) * 100, // idle drift phase
          s: Math.min(7.5, 2 + Math.log2(1 + sig) * 1.3),
          locked: n.mutability === "immutable",
          recent: touched && now - touched < PULSE_MS,
          fa: 0,
          ff: 0,
          x: 0,
          y: 0,
          al: 1,
          r: 0,
        };
      });
      this.byId = new Map(this.pts.map((p) => [p.n.id, p]));
      if (this.selected && !this.byId.has(this.selected)) this.selected = null;
      if (this.focus && !this.sectors.some((s) => s.id === this.focus)) {
        this.focus = null;
        this.zs = null;
        this.z0 = this.z1 = 0;
      }
      this.introStart = reduce ? 0 : performance.now();
      this.layout();
      this.start();
    }

    /** Programmatic focus (sector buttons). Animates; does not call onFocus. */
    setFocus(sectorId) {
      if (sectorId === this.focus) return;
      this.focus = sectorId;
      const now = performance.now();
      if (reduce) {
        this.zs = sectorId;
        this.z0 = this.z1 = sectorId ? 1 : 0;
        if (sectorId) this.focusLayout();
        this.draw();
        return;
      }
      const cur = this.zoomRaw(now);
      if (this.zs && this.zs !== sectorId) {
        // Zoom out of the current sector first; zoom into the next one after.
        this.animZoom(cur, 0, now);
        this.pending = sectorId;
      } else if (sectorId) {
        this.zs = sectorId;
        this.pending = undefined;
        this.focusLayout();
        this.animZoom(cur, 1, now);
      } else {
        this.pending = undefined;
        this.animZoom(cur, 0, now);
      }
      this.start();
    }

    /** Focus change that came from the canvas itself (click, Escape). */
    userFocus(sectorId) {
      this.setFocus(sectorId);
      this.onFocus(sectorId);
    }

    select(id) {
      this.selected = id;
      this.kick();
    }

    /**
     * Show one recall on the orb (UX-17): the starting notes pulse, then each link the
     * walk followed draws out from its parent, one after another; everything else dims.
     * `walk` is [fromId, toId] pairs in the order to draw them. null clears the trail.
     */
    setTrail(trail) {
      if (!trail) {
        this.trail = null;
        this.kick();
        return;
      }
      const has = (id) => this.byId.has(id);
      const walk = (trail.walk || []).filter(([a, b]) => has(a) && has(b));
      const ids = new Set([...(trail.anchors || []), ...walk.flat()].filter(has));
      this.trail = {
        ids,
        anchors: new Set((trail.anchors || []).filter(has)),
        walk,
        cited: new Set(),
        t0: reduce ? -1e9 : performance.now(),
        searching: !!trail.searching,
      };
      this.kick();
    }

    /** Mark the notes the answer cited, once it is complete. */
    setCited(ids) {
      if (!this.trail) return;
      this.trail.cited = new Set((ids || []).filter((id) => this.byId.has(id)));
      this.trail.searching = false;
      this.kick();
    }

    animZoom(from, to, now) {
      // Keep the speed constant when an animation is reversed part way.
      this.z0 = 1 - to;
      this.z1 = to;
      this.zt = now - (1 - Math.abs(to - from)) * ZOOM_MS;
    }

    zoomRaw(now) {
      if (this.z0 === this.z1) return this.z1;
      const v = clamp01((now - this.zt) / ZOOM_MS);
      return lerp(this.z0, this.z1, v);
    }

    /** Advance the zoom state machine; returns raw z for this frame. */
    zoomTick(now) {
      const z = this.zoomRaw(now);
      if (this.z0 !== this.z1 && now - this.zt >= ZOOM_MS) {
        this.z0 = this.z1;
        if (this.z1 === 0) {
          this.zs = null;
          if (this.pending) {
            this.zs = this.pending;
            this.pending = undefined;
            this.focusLayout();
            this.animZoom(0, 1, now);
          }
        }
      }
      return z;
    }

    visible() {
      return this.canvas.isConnected && this.canvas.clientWidth > 0 && !document.hidden;
    }

    /** Draw one frame now, and make sure the loop is running if motion is on. */
    kick() {
      if (reduce) this.draw();
      else this.start();
    }

    start() {
      if (reduce) {
        this.draw();
        return;
      }
      if (this.running || !this.visible()) return;
      this.running = true;
      const tick = () => {
        if (!this.visible()) {
          this.running = false;
          return;
        }
        this.draw();
        requestAnimationFrame(tick);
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
      const wide = this.labels && W >= 520;
      const room = wide ? 104 : 22;
      const R = Math.max(40, Math.min(W / 2 - room - 20, H / 2 - 30));
      // Zoomed in, the rim labels go away, so the sphere can grow into their space.
      const Rz = wide ? Math.min(W / 2 - 30, H / 2 - 22, R * 1.18) : R;
      this.geo = { W, H, cx: W / 2, cy: H / 2, R, Rz, wide };
      if (this.zs) this.focusLayout();
      this.start();
      this.draw();
    }

    sectorIndex(id) {
      return id ? this.sectors.findIndex((s) => s.id === id) : -1;
    }

    sectorArc(i) {
      const n = Math.max(1, this.sectors.length);
      const gap = n > 1 ? 0.05 : 0;
      return [
        -Math.PI / 2 + (i * 2 * Math.PI) / n + gap,
        -Math.PI / 2 + ((i + 1) * 2 * Math.PI) / n - gap,
      ];
    }

    /** Fan the zoomed sector's dots out over FOCUS_SPAN and push overlapping dots apart. */
    focusLayout() {
      const si = this.sectorIndex(this.zs);
      if (si < 0 || !this.geo) return;
      const [a0, a1] = this.sectorArc(si);
      const am = (a0 + a1) / 2;
      const R = this.geo.Rz;
      const mine = this.pts.filter((p) => p.si === si);
      for (const p of mine) {
        p.fa = am + ((p.u - 0.06) / 0.88 - 0.5) * FOCUS_SPAN;
        p.ff = p.f;
      }
      const n = mine.length;
      const iters = n > 400 ? 12 : n > 150 ? 24 : 40;
      for (let it = 0; it < iters; it++) {
        const xy = mine.map((p) => [Math.cos(p.fa) * p.ff * R, Math.sin(p.fa) * p.ff * R]);
        for (let i = 0; i < n; i++) {
          for (let j = i + 1; j < n; j++) {
            const dx = xy[j][0] - xy[i][0];
            const dy = xy[j][1] - xy[i][1];
            const min = (mine[i].s + mine[j].s) * 1.6 + 9;
            const d2 = dx * dx + dy * dy;
            if (d2 >= min * min) continue;
            const d = Math.sqrt(d2) || 0.01;
            const push = (min - d) / 2;
            const ux = d2 ? dx / d : Math.cos(i + j);
            const uy = d2 ? dy / d : Math.sin(i + j);
            xy[i][0] -= ux * push;
            xy[i][1] -= uy * push;
            xy[j][0] += ux * push;
            xy[j][1] += uy * push;
          }
        }
        mine.forEach((p, k) => {
          const [x, y] = xy[k];
          let a = Math.atan2(y, x);
          // Keep the angle on the same turn as the sector centre.
          while (a - am > Math.PI) a -= 2 * Math.PI;
          while (am - a > Math.PI) a += 2 * Math.PI;
          p.fa = Math.max(am - FOCUS_SPAN / 2, Math.min(am + FOCUS_SPAN / 2, a));
          p.ff = Math.max(p.band[0], Math.min(p.band[1], Math.hypot(x, y) / R));
        });
      }
    }

    draw() {
      if (!this.geo) return;
      const c = this.ctx;
      const { W, H, cx, cy } = this.geo;
      const t = performance.now();
      const zr = this.zoomTick(t);
      const ez = easeInOut(zr);
      const R = lerp(this.geo.R, this.geo.Rz, ez);
      const k = this.introStart ? clamp01((t - this.introStart) / INTRO_MS) : 1;
      const zsi = this.sectorIndex(this.zs);
      const motion = reduce ? 0 : 1;
      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      c.clearRect(0, 0, W, H);
      const font = (w, s) => `${w} ${s}px system-ui, -apple-system, Segoe UI, Roboto, sans-serif`;

      // Sphere body, latitude lines, turning meridians and ring guides.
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
      const spin = motion ? t / 9000 : 0.35;
      for (let j = 0; j < 3; j++) {
        const rx = Math.abs(Math.cos(spin + (j * Math.PI) / 3)) * R;
        c.beginPath();
        c.ellipse(cx, cy, Math.max(0.5, rx), R, 0, 0, Math.PI * 2);
        c.stroke();
      }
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
      c.fillStyle = `rgba(223,231,245,${0.45 - 0.3 * ez})`;
      for (const [tier, [, hi]] of Object.entries(BANDS))
        c.fillText(RING_LABEL[tier], cx, cy - R * hi + (tier === "core" ? 0 : 9));

      // Sector arcs on the rim. The zoomed sector's arc opens up with its dots.
      c.font = font(600, 11.5);
      this.sectors.forEach((s, i) => {
        let [a0, a1] = this.sectorArc(i);
        let alpha = 0.85;
        let labelAlpha = 1;
        if (i === zsi) {
          const am = (a0 + a1) / 2;
          a0 = lerp(a0, am - FOCUS_SPAN / 2, ez);
          a1 = lerp(a1, am + FOCUS_SPAN / 2, ez);
          labelAlpha = 1 - ez;
        } else if (zsi >= 0) {
          alpha *= 1 - ez;
          labelAlpha = 1 - ez;
        } else if (this.hoverSector !== null && this.hoverSector !== i) {
          alpha = 0.3;
          labelAlpha = 0.5;
        }
        if (alpha < 0.02) return;
        c.strokeStyle = s.color;
        c.globalAlpha = alpha;
        c.lineWidth = this.hoverSector === i && zsi < 0 ? 6 : 4;
        c.beginPath();
        c.arc(cx, cy, R * 1.04, a0, a1);
        c.stroke();
        if (this.labels && W >= 520 && labelAlpha > 0.02) {
          const am = (a0 + a1) / 2;
          const lx = cx + Math.cos(am) * (R * 1.04 + 14);
          const ly = cy + Math.sin(am) * (R * 1.04 + 14);
          c.globalAlpha = labelAlpha;
          c.fillStyle = "#dfe7f5";
          c.textAlign = Math.cos(am) > 0.25 ? "left" : Math.cos(am) < -0.25 ? "right" : "center";
          c.fillText(s.label, lx, ly);
        }
        c.globalAlpha = 1;
      });

      // Positions for this frame.
      for (const p of this.pts) {
        const [s0, s1] = this.sectorArc(p.si);
        let a = s0 + p.u * (s1 - s0);
        let f = p.f;
        let al = 1;
        let r = p.s;
        if (p.si === zsi) {
          a = lerp(a, p.fa, ez);
          f = lerp(f, p.ff, ez);
          r *= 1 + 0.6 * ez;
        } else if (zsi >= 0) {
          const o = easeInOut(clamp01((zr - p.d) / (1 - p.d)));
          f += o * 0.85;
          al = 1 - o;
        }
        if (k < 1) {
          const e = clamp01((k - p.d * 0.8) / (1 - p.d * 0.8));
          f = lerp(1.7, f, easeOutBack(e));
          al *= clamp01(e * 1.6);
        }
        if (motion) {
          a += 0.012 * Math.sin(t / 1900 + p.w);
          f += 0.01 * Math.sin(t / 2600 + p.w * 1.7);
        }
        if (p.n.id === this.hoverId) r *= 1.5;
        p.a = a;
        p.al = al;
        p.r = r;
        p.x = cx + Math.cos(a) * R * f;
        p.y = cy + Math.sin(a) * R * f;
      }

      // Edges: faint chords, brighter when they touch the selected or hovered note.
      for (const e of this.edges) {
        const s = this.byId.get(e.source_node_id);
        const d = this.byId.get(e.target_node_id);
        if (!s || !d) continue;
        const vis = Math.min(s.al, d.al);
        if (vis < 0.05) continue;
        const ids = [s.n.id, d.n.id];
        const hot =
          (this.selected && ids.includes(this.selected)) ||
          (this.hoverId && ids.includes(this.hoverId));
        const dim =
          zsi < 0 &&
          this.hoverSector !== null &&
          s.si !== this.hoverSector &&
          d.si !== this.hoverSector;
        c.strokeStyle = EDGE[e.relation_type] || "#9db4d6";
        c.globalAlpha =
          vis *
          (this.trail ? 0.05 : 1) *
          (hot ? 0.9 : dim ? 0.04 : 0.12 + 0.3 * (e.hebbian_weight || 0) + 0.15 * ez);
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

      // Dots.
      c.globalCompositeOperation = "lighter";
      for (const p of this.pts) {
        if (p.al < 0.02) continue;
        const s = this.sectors[p.si];
        const dimHover = zsi < 0 && this.hoverSector !== null && this.hoverSector !== p.si;
        const offTrail = this.trail && !this.trail.ids.has(p.n.id);
        const a = p.al * (offTrail ? 0.16 : dimHover ? 0.25 : 0.9);
        c.globalAlpha = a;
        c.fillStyle = s.color;
        c.strokeStyle = s.color;
        c.lineWidth = 1;
        const nl = 2 + p.r * 0.9;
        c.beginPath();
        c.moveTo(p.x, p.y);
        c.lineTo(p.x + Math.cos(p.a) * nl, p.y + Math.sin(p.a) * nl);
        c.stroke();
        c.beginPath();
        c.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        c.fill();
        if (p.recent && motion) {
          const pulse = (Math.sin(t / 600 + p.u * 40) + 1) / 2;
          c.globalAlpha = a * (0.16 + 0.22 * pulse);
          c.beginPath();
          c.arc(p.x, p.y, p.r + 3 + 3 * pulse, 0, Math.PI * 2);
          c.fill();
        }
      }
      c.globalCompositeOperation = "source-over";
      for (const p of this.pts) {
        if (p.al < 0.3) continue;
        if (p.locked) {
          c.globalAlpha = 0.9 * p.al;
          c.strokeStyle = "#ffffff";
          c.lineWidth = 1.2;
          c.beginPath();
          c.arc(p.x, p.y, p.r + 2.2, 0, Math.PI * 2);
          c.stroke();
        }
        if (p.n.id === this.selected) {
          const ping = motion ? (t / 1200) % 1 : 0;
          c.globalAlpha = 1;
          c.strokeStyle = "#ffffff";
          c.lineWidth = 2;
          c.beginPath();
          c.arc(p.x, p.y, p.r + 6, 0, Math.PI * 2);
          c.stroke();
          if (motion) {
            c.globalAlpha = 0.6 * (1 - ping);
            c.lineWidth = 1;
            c.beginPath();
            c.arc(p.x, p.y, p.r + 6 + ping * 14, 0, Math.PI * 2);
            c.stroke();
          }
        }
      }
      c.globalAlpha = 1;

      // Zoomed in: name the notes when there is room, so single dots are easy to tell apart.
      if (zsi >= 0 && ez > 0.6) {
        const mine = this.pts.filter((p) => p.si === zsi);
        const named = mine.length <= 60 ? mine : mine.filter((p) => p.n.id === this.selected);
        // Hovered and selected first, then the biggest dots; skip any label that would collide.
        const rank = (p) =>
          (p.n.id === this.hoverId ? 2e3 : 0) + (p.n.id === this.selected ? 1e3 : 0) + p.r;
        named.sort((a, b) => rank(b) - rank(a));
        c.font = font(500, 11);
        c.textBaseline = "middle";
        c.fillStyle = "#dfe7f5";
        const boxes = [];
        for (const p of named) {
          const title = p.n.title || "";
          const txt = title.length > 26 ? `${title.slice(0, 25)}…` : title;
          const right = Math.cos(p.a) >= 0;
          const w = c.measureText(txt).width;
          const x0 = right ? p.x + p.r + 5 : p.x - p.r - 5 - w;
          const box = [x0 - 2, p.y - 8, x0 + w + 2, p.y + 8];
          const hit = boxes.some(
            (b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1],
          );
          const always = p.n.id === this.hoverId || p.n.id === this.selected;
          if (hit && !always) continue;
          boxes.push(box);
          c.globalAlpha = (ez - 0.6) * 2.5 * (always ? 1 : 0.75);
          c.textAlign = "left";
          c.fillText(txt, x0, p.y);
        }
        c.globalAlpha = 1;
      }

      if (this.trail) this.drawTrail(c, t, font);

      const core = c.createRadialGradient(cx, cy, 0, cx, cy, R * 0.16);
      core.addColorStop(0, "rgba(223,231,245,0.28)");
      core.addColorStop(1, "rgba(223,231,245,0)");
      c.fillStyle = core;
      c.beginPath();
      c.arc(cx, cy, R * 0.16, 0, Math.PI * 2);
      c.fill();

      // Zoomed header: which tag this is, and a close control.
      this.closeBox = null;
      if (zsi >= 0 && ez > 0.05) {
        const s = this.sectors[zsi];
        const label = `${s.label} · ${s.n} note${s.n === 1 ? "" : "s"}`;
        c.globalAlpha = ez;
        c.font = font(600, 12);
        c.textAlign = "left";
        c.textBaseline = "middle";
        const tw = c.measureText(label).width;
        const bx = 10;
        const by = 10;
        const bw = tw + 52;
        const bh = 26;
        c.fillStyle = "rgba(20,35,64,0.9)";
        c.strokeStyle = s.color;
        c.lineWidth = 1;
        c.beginPath();
        c.roundRect(bx, by, bw, bh, 4);
        c.fill();
        c.stroke();
        c.fillStyle = s.color;
        c.beginPath();
        c.arc(bx + 13, by + bh / 2, 4, 0, Math.PI * 2);
        c.fill();
        c.fillStyle = "#dfe7f5";
        c.fillText(label, bx + 23, by + bh / 2);
        c.fillStyle = "#8fa1bf";
        c.font = font(600, 14);
        c.fillText("×", bx + bw - 18, by + bh / 2);
        c.font = font(400, 11);
        c.fillStyle = "rgba(223,231,245,0.55)";
        c.fillText("Esc or click outside the orb to zoom out", bx, by + bh + 14);
        c.globalAlpha = 1;
        this.closeBox = [bx, by, bw, bh];
      }

      if (!this.pts.length) {
        c.fillStyle = "rgba(223,231,245,0.7)";
        c.font = font(400, 13);
        c.textAlign = "center";
        c.fillText("No notes yet", cx, cy);
      }
    }

    /** Timing of the trail: anchors first, then one link every STEP_MS. */
    trailStep(i) {
      return TRAIL_LEAD_MS + i * TRAIL_STEP_MS;
    }

    drawTrail(c, t, font) {
      const tr = this.trail;
      const el = t - tr.t0;
      const glow = "#ffd27a";
      const reached = new Set(tr.anchors);
      // Links grow from parent to child.
      tr.walk.forEach(([from, to], i) => {
        const a = this.byId.get(from);
        const b = this.byId.get(to);
        const v = clamp01((el - this.trailStep(i)) / TRAIL_DRAW_MS);
        if (!a || !b || v <= 0) return;
        if (v >= 1) reached.add(to);
        c.globalAlpha = 0.95;
        c.strokeStyle = glow;
        c.lineWidth = 2;
        c.beginPath();
        c.moveTo(a.x, a.y);
        c.lineTo(lerp(a.x, b.x, v), lerp(a.y, b.y, v));
        c.stroke();
      });
      // Starting notes pulse; reached notes glow; cited notes get a white ring and a name.
      const pulse = reduce ? 0.5 : (Math.sin(t / 260) + 1) / 2;
      for (const p of this.pts) {
        const id = p.n.id;
        if (!reached.has(id) || p.al < 0.3) continue;
        const anchor = tr.anchors.has(id);
        c.globalAlpha = anchor && tr.searching ? 0.5 + 0.5 * pulse : 0.9;
        c.strokeStyle = glow;
        c.lineWidth = anchor ? 2.2 : 1.6;
        c.beginPath();
        c.arc(
          p.x,
          p.y,
          p.r + (anchor ? 4 + 2 * pulse * (tr.searching ? 1 : 0) : 3),
          0,
          Math.PI * 2,
        );
        c.stroke();
      }
      if (tr.cited.size) {
        c.font = font(600, 11);
        c.textBaseline = "middle";
        for (const id of tr.cited) {
          const p = this.byId.get(id);
          if (!p) continue;
          c.globalAlpha = 1;
          c.fillStyle = "#ffffff";
          c.beginPath();
          c.arc(p.x, p.y, p.r + 1.5, 0, Math.PI * 2);
          c.fill();
          const title = p.n.title || "";
          const txt = title.length > 24 ? `${title.slice(0, 23)}…` : title;
          const w = c.measureText(txt).width;
          const right = p.x < this.geo.cx;
          const x0 = right ? p.x + p.r + 7 : p.x - p.r - 7 - w;
          c.fillStyle = "rgba(11,18,32,0.82)";
          c.fillRect(x0 - 3, p.y - 8, w + 6, 16);
          c.fillStyle = "#ffffff";
          c.textAlign = "left";
          c.fillText(txt, x0, p.y);
        }
      }
      c.globalAlpha = 1;
    }

    point(ev) {
      const r = this.canvas.getBoundingClientRect();
      return [ev.clientX - r.left, ev.clientY - r.top];
    }

    nearest(ev) {
      const [x, y] = this.point(ev);
      let best = null;
      let bd = 144;
      for (const p of this.pts) {
        if (p.al < 0.5) continue;
        const d = (p.x - x) ** 2 + (p.y - y) ** 2;
        if (d < bd) {
          bd = d;
          best = p;
        }
      }
      return best;
    }

    /** Sector under a point on the rim or its label, in the overview only. */
    sectorAt(ev) {
      if (!this.geo || this.zs || !this.sectors.length) return null;
      const [x, y] = this.point(ev);
      const { cx, cy, R } = this.geo;
      const d = Math.hypot(x - cx, y - cy);
      if (d < R * 0.92 || d > R * 1.04 + (this.geo.wide ? 110 : 18)) return null;
      let a = Math.atan2(y - cy, x - cx);
      if (a < -Math.PI / 2) a += 2 * Math.PI;
      const n = this.sectors.length;
      const i = Math.floor(((a + Math.PI / 2) / (2 * Math.PI)) * n);
      return i >= 0 && i < n ? i : null;
    }

    inClose(ev) {
      if (!this.closeBox) return false;
      const [x, y] = this.point(ev);
      const [bx, by, bw, bh] = this.closeBox;
      return x >= bx && x <= bx + bw && y >= by && y <= by + bh;
    }

    click(ev) {
      this.hideTip();
      if (this.inClose(ev)) return this.userFocus(null);
      const p = this.nearest(ev);
      if (p) return this.onSelect(p.n.id);
      const si = this.sectorAt(ev);
      if (si !== null) return this.userFocus(this.sectors[si].id);
      if (this.zs && this.geo) {
        const [x, y] = this.point(ev);
        const { cx, cy, Rz } = this.geo;
        if (Math.hypot(x - cx, y - cy) > Rz * 1.06) this.userFocus(null);
      }
    }

    hover(ev) {
      const p = this.nearest(ev);
      const si = p ? null : this.sectorAt(ev);
      const id = p ? p.n.id : null;
      if (id !== this.hoverId || si !== this.hoverSector) {
        this.hoverId = id;
        this.hoverSector = si;
        this.kick();
      }
      this.canvas.style.cursor = p || si !== null || this.inClose(ev) ? "pointer" : "default";
      if (si !== null && this.tip) {
        const s = this.sectors[si];
        const b = document.createElement("b");
        b.textContent = s.full || s.label;
        b.style.display = "block";
        const m = document.createElement("div");
        m.className = "m";
        m.textContent = `${s.n} note${s.n === 1 ? "" : "s"} · click to zoom in`;
        this.showTip(ev, b, m);
        return;
      }
      if (!p || !this.tip) return this.hideTip();
      const n = p.n;
      const b = document.createElement("b");
      b.textContent = n.title;
      b.style.display = "block";
      const m = document.createElement("div");
      m.className = "m";
      const ring =
        { core: "core", active: "connective", perimeter: "exterior" }[n.ring_tier] || n.ring_tier;
      const topics = (n.tags || []).filter((t) => !SYSTEM_TAG.test(t)).map(window.ZgTags.label);
      m.textContent = `${ring} · ${topics.join(", ") || "no tags"} · ${n.touch_count || 0} touches${p.locked ? " · locked" : ""}`;
      this.showTip(ev, b, m);
    }

    showTip(ev, ...els) {
      this.tip.replaceChildren(...els);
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
