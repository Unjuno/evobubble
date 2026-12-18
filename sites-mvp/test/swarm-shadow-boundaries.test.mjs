import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSwarmReplyCounts } from '../worker/swarm-shadow.mjs';

// These named synthetic graphs quantify the existing offline comparison's
// blind spots. Recorded output is not a routing decision or a ground-truth label.
const actor = i => `a${String(i).padStart(2, '0')}`;
function compare(n, edge) {
  const rows = [];
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
    if (edge(a, b)) rows.push([actor(a), actor(b), 1, 1, 0, 1, 1]);
  }
  const {current, shadow} = compareSwarmReplyCounts(rows);
  return {
    edges: rows.length,
    current: current.candidates.map(group => group.agent_ids.length),
    shadow: shadow.groups.map(group => group.length),
    supported: shadow.supportedEdges
  };
}
const same = (a, b, size) => Math.floor(a / size) === Math.floor(b / size);

test('offline diagnostic: a small K2,2 boundary still merges two six-member cliques', () => {
  assert.deepEqual(compare(12, (a, b) => same(a, b, 6) || (a < 2 && b >= 6 && b < 8)),
    {edges: 34, current: [12], shadow: [12], supported: 34});
});

test('offline diagnostic: regular thin and concentrated dense boundaries can still merge', () => {
  assert.deepEqual(compare(60, (a, b) => same(a, b, 30) || [0, 1, 2].includes((b - a) % 30)),
    {edges: 960, current: [60], shadow: [60], supported: 960});
  assert.deepEqual(compare(60, (a, b) => same(a, b, 30) || (a < 4 && b >= 30 && b < 34)),
    {edges: 886, current: [60], shadow: [60], supported: 886});
});

test('offline diagnostic: a hub with an external ring is retained, but a two-hub graph is missed', () => {
  assert.deepEqual(compare(60, (a, b) => a === 0 || b - a === 1 || (a === 1 && b === 59)),
    {edges: 118, current: [], shadow: [60], supported: 118});
  assert.deepEqual(compare(60, (a, b) => a < 2 && b >= 2),
    {edges: 116, current: [], shadow: [], supported: 0});
});

test('offline diagnostic: one shared hub can merge 29 otherwise separate triads', () => {
  assert.deepEqual(compare(60, (a, b) => a === 0 || (a % 2 === 1 && b === a + 1)),
    {edges: 88, current: Array(29).fill(3), shadow: [59], supported: 87});
});
