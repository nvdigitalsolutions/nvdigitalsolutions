// SPDX-License-Identifier: MIT
/**
 * @fileoverview Deterministic force layout (d3-force) for build-time positions.
 *
 * Invariant: d3-force seeds nodes by index (phyllotaxis) and has no randomness,
 * so the same graph always yields the same x/y — no fcose `randomize:false`
 * collapse to a line. Runs in Node only; the browser consumes the result.
 */

import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';

const LINK_DISTANCE = {
  depends_on: 34,
  related_to: 42,
  belongs_to: 46,
  contains: 70,
  uses: 42,
  published_as: 44,
  owns: 88,
  documents: 46,
  implements: 46,
};

function degreeMap(nodes, edges) {
  const degree = new Map(nodes.map((node) => [node.id, 0]));
  for (const edge of edges) {
    degree.set(edge.source, (degree.get(edge.source) || 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) || 0) + 1);
  }
  return degree;
}

/**
 * Lay out `nodes`/`edges`; returns Map<nodeId, {x, y}> centred on the origin.
 *
 * @param {Array<{id:string}>} nodes
 * @param {Array<{source:string,target:string,type?:string}>} edges
 * @param {{iterations?:number,gravity?:number,linkScale?:number,chargeScale?:number}} options
 */
export function layoutGraph(nodes, edges, options = {}) {
  if (!nodes.length) return new Map();
  const ids = new Set(nodes.map((node) => node.id));
  const degree = degreeMap(nodes, edges);
  const simNodes = nodes.map((node) => ({ id: node.id, degree: degree.get(node.id) || 0 }));
  const simLinks = edges
    .filter((edge) => ids.has(edge.source) && ids.has(edge.target) && edge.source !== edge.target)
    .map((edge) => ({ source: edge.source, target: edge.target, type: edge.type || 'related_to' }));

  const linkScale = options.linkScale ?? 1;
  const chargeScale = options.chargeScale ?? 1;

  const sim = forceSimulation(simNodes)
    .force(
      'link',
      forceLink(simLinks)
        .id((node) => node.id)
        .distance((link) => (LINK_DISTANCE[link.type] || 46) * linkScale)
        .strength(0.32)
    )
    .force('charge', forceManyBody().strength((node) => -(42 + Math.min(140, node.degree * 7)) * chargeScale))
    .force('collide', forceCollide().radius((node) => 9 + Math.sqrt(node.degree + 1) * 3.4).strength(0.9))
    .force('x', forceX(0).strength(options.gravity ?? 0.07))
    .force('y', forceY(0).strength(options.gravity ?? 0.07))
    .stop();

  const iterations = options.iterations ?? 420;
  for (let i = 0; i < iterations; i++) sim.tick();

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of simNodes) {
    if (node.x < minX) minX = node.x;
    if (node.x > maxX) maxX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.y > maxY) maxY = node.y;
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const positions = new Map();
  for (const node of simNodes) {
    positions.set(node.id, {
      x: Number.isFinite(node.x) ? node.x - cx : 0,
      y: Number.isFinite(node.y) ? node.y - cy : 0,
    });
  }
  return positions;
}
