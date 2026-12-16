/**
 * Deterministic concentric-ring Memory Radar layout engine.
 * Places core, active, and perimeter nodes on distinct orbital radii and
 * computes edge geometry for SVG rendering.
 */
import type { MemoryGraphEdge, MemoryGraphNode, SmeRingTier } from "./types.ts";

export interface PositionedRadarNode {
  node: MemoryGraphNode;
  x: number;
  y: number;
  radius: number;
  angleRad: number;
  orbitRadius: number;
}

export interface PositionedRadarEdge {
  edge: MemoryGraphEdge;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  kind: "supports" | "refines" | "contradicts" | "supersedes" | "other";
}

export interface RadarLayout {
  width: number;
  height: number;
  cx: number;
  cy: number;
  orbits: Record<SmeRingTier, number>;
  nodes: PositionedRadarNode[];
  edges: PositionedRadarEdge[];
}

const RING_ORBIT_RATIO: Record<SmeRingTier, number> = {
  core: 0.24,
  active: 0.56,
  perimeter: 0.86,
};

const RING_PHASE_OFFSET: Record<SmeRingTier, number> = {
  core: -Math.PI / 2,
  active: -Math.PI / 2 + 0.35,
  perimeter: -Math.PI / 2 + 0.18,
};

function classifyRelation(relationType: string): PositionedRadarEdge["kind"] {
  if (relationType === "supports") return "supports";
  if (relationType === "refines") return "refines";
  if (relationType === "contradicts") return "contradicts";
  if (relationType === "supersedes" || relationType === "superseded_by") return "supersedes";
  return "other";
}

function nodeRadius(node: MemoryGraphNode): number {
  const base = node.ring_tier === "core" ? 11 : node.ring_tier === "active" ? 8.5 : 6.5;
  const signal = Math.min(6, Math.log2(1 + node.mention_count + node.touch_count) * 1.4);
  const priorityBoost = node.explicit_priority ? (node.explicit_priority - 1) * 0.8 : 0;
  return Math.round((base + signal + priorityBoost) * 10) / 10;
}

export function computeRadarLayout(
  nodes: readonly MemoryGraphNode[],
  edges: readonly MemoryGraphEdge[],
  opts: { width?: number; height?: number } = {},
): RadarLayout {
  const width = opts.width ?? 760;
  const height = opts.height ?? 560;
  const cx = width / 2;
  const cy = height / 2;
  const maxR = Math.min(width, height) * 0.44;

  const orbits: Record<SmeRingTier, number> = {
    core: Math.round(maxR * RING_ORBIT_RATIO.core),
    active: Math.round(maxR * RING_ORBIT_RATIO.active),
    perimeter: Math.round(maxR * RING_ORBIT_RATIO.perimeter),
  };

  const buckets: Record<SmeRingTier, MemoryGraphNode[]> = {
    core: [],
    active: [],
    perimeter: [],
  };
  for (const n of nodes) {
    buckets[n.ring_tier].push(n);
  }

  const positionedNodes: PositionedRadarNode[] = [];
  const byId = new Map<string, PositionedRadarNode>();

  for (const tier of ["core", "active", "perimeter"] as const) {
    const list = buckets[tier];
    const orbit = orbits[tier];
    const count = list.length;
    const phase = RING_PHASE_OFFSET[tier];

    for (let i = 0; i < count; i++) {
      const node = list[i];
      if (!node) continue;
      // Single core node sits near center; multiple nodes orbit evenly with slight radial stagger when dense.
      const isSoloCore = tier === "core" && count === 1;
      const stagger = count > 10 ? (i % 2 === 0 ? -12 : 12) : 0;
      const r = isSoloCore ? 0 : Math.max(18, orbit + stagger);
      const angle = count === 0 ? 0 : phase + (2 * Math.PI * i) / count;
      const x = Math.round((cx + r * Math.cos(angle)) * 10) / 10;
      const y = Math.round((cy + r * Math.sin(angle)) * 10) / 10;

      const positioned: PositionedRadarNode = {
        node,
        x,
        y,
        radius: nodeRadius(node),
        angleRad: angle,
        orbitRadius: r,
      };
      positionedNodes.push(positioned);
      byId.set(node.id, positioned);
    }
  }

  const positionedEdges: PositionedRadarEdge[] = [];
  for (const edge of edges) {
    const src = byId.get(edge.source_node_id);
    const dst = byId.get(edge.target_node_id);
    if (!src || !dst) continue;
    positionedEdges.push({
      edge,
      x1: src.x,
      y1: src.y,
      x2: dst.x,
      y2: dst.y,
      kind: classifyRelation(edge.relation_type),
    });
  }

  return {
    width,
    height,
    cx,
    cy,
    orbits,
    nodes: positionedNodes,
    edges: positionedEdges,
  };
}
