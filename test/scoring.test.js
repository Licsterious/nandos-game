'use strict';
// Run: npm test   — checks the zone boundaries from the scoring spec.
const test = require('node:test');
const assert = require('node:assert');
const { scoreTap } = require('../server.js');

const C = 5000; // Perfect_Center = 5.00s (all values in ms)
const cases = [
  [0, 'raw', 5],
  [3999, 'raw', 5],          // T < C - 1.00
  [4000, 'under', 1],        // C - 1.00 <= T
  [4499, 'under', 0.5],      // T < C - 0.50  (0.501 rounds to 0.50)
  [4500, 'perfect', 0],      // C - 0.50 <= T
  [5000, 'perfect', 0],
  [5500, 'perfect', 0],      // T <= C + 0.50
  [5501, 'over', 0.5],       // C + 0.50 < T
  [6000, 'over', 1],         // T <= C + 1.00
  [6001, 'burnt', 5],        // T > C + 1.00
  [10000, 'burnt', 5],
  [null, 'burnt', 5],        // no tap
];

for (const [tap, stage, score] of cases) {
  test(`tap ${tap}ms with C=5.00s -> ${stage} ${score}`, () => {
    const r = scoreTap(tap, C);
    assert.strictEqual(r.stage, stage);
    assert.strictEqual(r.score, score);
  });
}

test('raw deviation stored for tie-breakers', () => {
  assert.strictEqual(scoreTap(4250, C).dev, 0.75);
  assert.strictEqual(scoreTap(null, C).dev, 5);
});
