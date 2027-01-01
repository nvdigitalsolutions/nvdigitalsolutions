// SPDX-License-Identifier: MIT
/**
 * @fileoverview Layout tests for Proposal 236: d3-force positions are
 * deterministic, finite and spread out — never the fcose headless line.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { layoutGraph } from '../lib/layout.mjs';

test('layoutGraph positions every node deterministically', () => {
  const nodes = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id }));
  const edges = [
    { source: 'a', target: 'b', type: 'contains' },
    { source: 'b', target: 'c', type: 'depends_on' },
    { source: 'd', target: 'e', type: 'related_to' },
    { source: 'f', target: 'ghost', type: 'contains' },
    { source: 'f', target: 'f', type: 'contains' },
  ];

  const first = layoutGraph(nodes, edges);
  const second = layoutGraph(nodes, edges);
  assert.equal(first.size, nodes.length);
  assert.deepEqual([...first.entries()], [...second.entries()]);

  for (const [id, position] of first) {
    assert.equal(typeof id, 'string');
    assert.ok(Number.isFinite(position.x), `${id} x is finite`);
    assert.ok(Number.isFinite(position.y), `${id} y is finite`);
  }

  const positions = [...first.values()];
  for (let i = 0; i < positions.length; i++) {
    for (let j = i + 1; j < positions.length; j++) {
      const distance = Math.hypot(positions[i].x - positions[j].x, positions[i].y - positions[j].y);
      assert.ok(distance > 2, 'collision force keeps nodes apart');
    }
  }
});

test('layoutGraph handles an empty graph and nodes without edges', () => {
  assert.equal(layoutGraph([], []).size, 0);
  const isolated = layoutGraph([{ id: 'a' }, { id: 'b' }], []);
  assert.equal(isolated.size, 2);
  assert.ok(isolated.get('a').x !== isolated.get('b').x || isolated.get('a').y !== isolated.get('b').y);
});
