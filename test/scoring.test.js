'use strict';
// Run: npm test   — checks the zone boundaries of bell-reaction scoring.
const test = require('node:test');
const assert = require('node:assert');
const { scoreTap } = require('../server.js');
 
const C = 5000; // bell rings at 5.00s (all values in ms)
const cases = [
  [0, 'raw', 5],
  [4499, 'raw', 5],          // more than 0.50s before the bell
  [4500, 'under', 3],        // up to 0.50s before the bell = a guess
  [4999, 'under', 3],        // even 1ms early is not Perfect
  [5000, 'perfect', 0],      // on the bell
  [5250, 'perfect', 0],      // within 0.25s after the bell
  [5251, 'over', 0.25],      // 0.251 rounds to 0.25
  [5600, 'over', 0.6],       // scored as reaction time
  [6000, 'over', 1],         // up to 1.00s after
  [6001, 'burnt', 5],        // too slow
  [10000, 'burnt', 5],
  [null, 'burnt', 5],        // no tap
];
 
for (const [tap, stage, score] of cases) {
  test(`tap ${tap}ms with bell at 5.00s -> ${stage} ${score}`, () => {
    const r = scoreTap(tap, C);
    assert.strictEqual(r.stage, stage);
    assert.strictEqual(r.score, score);
  });
}
 
test('early guess always costs more than a slow reaction', () => {
  assert.ok(scoreTap(4999, C).score > scoreTap(6000, C).score);
});
 
test('raw deviation stored for tie-breakers', () => {
  assert.strictEqual(scoreTap(5180, C).dev, 0.18);
  assert.strictEqual(scoreTap(4250, C).dev, 0.75);
  assert.strictEqual(scoreTap(null, C).dev, 5);
});
 